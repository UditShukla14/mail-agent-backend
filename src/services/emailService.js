import { getToken } from '../utils/tokenManager.js';
import { getMessagesByFolder, getMessageById } from './outlook/outlookService.js';
import Email from '../models/email.js';
import User from '../models/User.js';
import focusAssignmentService from './ai/focusAssignmentService.js';
import mongoose from 'mongoose';

// ---- recently opened messages (in memory, per process) ----
const MESSAGE_CACHE_TTL_MS = 5 * 60 * 1000;
const MESSAGE_CACHE_MAX = 50; // inline images are kept with the message, so keep this modest
const messageCache = new Map();

function readCache(key) {
  const hit = messageCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > MESSAGE_CACHE_TTL_MS) {
    messageCache.delete(key);
    return null;
  }
  return hit.value;
}

function writeCache(key, value) {
  messageCache.delete(key);
  messageCache.set(key, { at: Date.now(), value });
  if (messageCache.size > MESSAGE_CACHE_MAX) messageCache.delete(messageCache.keys().next().value);
}

class EmailService {
  async getFolderMessages(worxstreamUserId, email, folderId, page = 1, pageSize = 20, filters = {}) {
    try {
      // Validate input parameters
      if (!worxstreamUserId || !email || !folderId) {
        console.error('❌ Invalid parameters for getFolderMessages');
        throw new Error('Missing required parameters');
      }


      // Get user from database
      const user = await User.findOne({ worxstreamUserId });
      if (!user) {
        console.error(`❌ User not found for worxstreamUserId: ${worxstreamUserId}`);
        throw new Error('User not found');
      }

      // Build database query with filters
      const query = {
        userId: user._id,
        email: email,
        folder: folderId
      };

      // Add AI metadata filters if provided
      if (filters.category && filters.category !== 'All') {
        query['aiMeta.category'] = filters.category;
      }
      if (filters.priority && filters.priority !== 'All') {
        query['aiMeta.priority'] = filters.priority;
      }
      if (filters.sentiment && filters.sentiment !== 'All') {
        query['aiMeta.sentiment'] = filters.sentiment;
      }


      // Calculate pagination
      const skip = (page - 1) * pageSize;

      // Query emails directly from database with filters
      const messages = await Email.find(query)
        .sort({ timestamp: -1 })
        .skip(skip)
        .limit(pageSize)
        .select('-content'); // Exclude content for performance


      // If no messages found in database, try to fetch from Outlook and save them
      if (messages.length === 0 && page === 1) {
        
        const token = await getToken(worxstreamUserId, email, 'outlook');
        if (!token) {
          console.error(`❌ Token not found for ${email}`);
          throw new Error('Token not found');
        }

        const { messages: outlookMessages } = await getMessagesByFolder(token, folderId, null, pageSize);

        if (outlookMessages && outlookMessages.length > 0) {

          // Store messages in database with user reference
          const savedMessages = await Promise.all(outlookMessages.map(async msg => {
            try {
              // Ensure all required fields are present
              const emailData = {
                id: msg.id,
                userId: user._id,
                email: email,
                from: msg.from || '',
                to: msg.to || '',
                cc: msg.cc || '',
                bcc: msg.bcc || '',
                subject: msg.subject || '(No Subject)',
                content: msg.content || '',
                preview: msg.preview || '',
                timestamp: (() => {
                  if (msg.timestamp && msg.timestamp !== '') {
                    const receivedTime = new Date(msg.timestamp);
                    return receivedTime;
                  } else {
                    return new Date();
                  }
                })(),
                read: msg.read || false,
                folder: folderId,
                important: msg.important || false,
                flagged: msg.flagged || false,
                isProcessed: false,
                updatedAt: new Date()
              };

              // Validate required fields before saving
              if (!emailData.id || !emailData.userId || !emailData.email) {
                console.error('❌ Message missing required fields:', {
                  id: emailData.id,
                  hasUserId: !!emailData.userId,
                  email: emailData.email
                });
                return null;
              }

              // Check if this email should be assigned to a focus folder
              let focusFolder = null;
              try {
                focusFolder = await focusAssignmentService.assignFocusFolder(
                  emailData, 
                  user._id, 
                  email
                );
              } catch (error) {
                console.error('⚠️ Error assigning focus folder:', error);
                // Continue without focus folder assignment
              }
              
              // Add focus folder to email data if assigned
              if (focusFolder) {
                emailData.focusFolder = focusFolder;
              }
              
              const savedMsg = await Email.findOneAndUpdate(
                { id: msg.id, userId: user._id, email: email },
                { $set: emailData },
                { 
                  upsert: true, 
                  new: true,
                  setDefaultsOnInsert: true
                }
              );

              return savedMsg;
            } catch (error) {
              console.error(`❌ Failed to save message ${msg.id}:`, error);
              return null;
            }
          }));

          const validMessages = savedMessages.filter(Boolean);

          // Apply filters to the saved messages if any filters are provided
          if (Object.keys(filters).length > 0) {
            const filteredMessages = this.applyFilters(validMessages, filters);
            return filteredMessages;
          }

          return validMessages;
        }
      }

      return messages;
    } catch (error) {
      console.error('❌ Error getting folder messages:', error);
      throw error;
    }
  }

  async getFolderMessageCount(worxstreamUserId, email, folderId, filters = {}) {
    try {
      // Get user from database
      const user = await User.findOne({ worxstreamUserId });
      if (!user) {
        console.error(`❌ User not found for worxstreamUserId: ${worxstreamUserId}`);
        throw new Error('User not found');
      }

      // Build database query with filters
      const query = {
        userId: user._id,
        email: email,
        folder: folderId
      };

      // Add AI metadata filters if provided
      if (filters.category && filters.category !== 'All') {
        query['aiMeta.category'] = filters.category;
      }
      if (filters.priority && filters.priority !== 'All') {
        query['aiMeta.priority'] = filters.priority;
      }
      if (filters.sentiment && filters.sentiment !== 'All') {
        query['aiMeta.sentiment'] = filters.sentiment;
      }

      // Get total count from database with filters
      const count = await Email.countDocuments(query);
      return count;
    } catch (error) {
      console.error('Error getting folder message count:', error);
      throw error;
    }
  }

  async getMessage(worxstreamUserId, email, messageId) {
    try {
      if (!worxstreamUserId || !email || !messageId) {
        console.error('❌ Invalid parameters for getMessage');
        throw new Error('Missing required parameters');
      }

      // Independent lookups run together instead of one after another.
      const [token, user] = await Promise.all([
        getToken(worxstreamUserId, email, 'outlook'),
        User.findOne({ worxstreamUserId }),
      ]);
      const dbMessage = user ? await Email.findOne({ id: messageId, userId: user._id, email }) : null;
      if (!token) {
        console.error(`❌ Token not found for ${email}`);
        throw new Error('Token not found');
      }
      if (!user) {
        console.error(`❌ User not found for worxstreamUserId: ${worxstreamUserId}`);
        throw new Error('User not found');
      }

      // Recently opened messages come from memory (their body does not change); read/starred state is always the live one.
      const cacheKey = `${worxstreamUserId}:${email}:${messageId}`;
      let outlookMessage = readCache(cacheKey);
      let processedContent;
      if (outlookMessage) {
        processedContent = outlookMessage.content;
      } else {
        // The message comes back at once; its inline images are streamed afterwards (see fetchInlineImages).
        outlookMessage = await getMessageById(token, messageId, { attachments: 'meta' });
        if (!outlookMessage) {
          console.error(`❌ Message ${messageId} not found in Outlook`);
          throw new Error('Message not found');
        }
        processedContent = outlookMessage.content;
        writeCache(cacheKey, outlookMessage);
      }

      const live = dbMessage
        ? { read: dbMessage.read, important: dbMessage.important, flagged: dbMessage.flagged }
        : {};
      const combinedMessage = {
        ...outlookMessage,
        ...live,
        content: processedContent,
        aiMeta: dbMessage?.aiMeta || null,
        dbId: dbMessage?._id?.toString(),
      };

      // A message opened from another folder or a conversation is not saved yet. Answer first, save afterwards.
      if (!dbMessage) {
        const _id = new mongoose.Types.ObjectId();
        combinedMessage.dbId = _id.toString();
        this.saveOpenedMessage(_id, outlookMessage, user._id, email).catch((error) => {
          console.error('⚠️ Could not save opened message:', error?.message || error);
        });
      }

      return combinedMessage;
    } catch (error) {
      console.error('❌ Error getting message:', error);
      throw error;
    }
  }

  /** Save a message the user opened that was not in the database yet (and give it its focus folder, if any). */
  async saveOpenedMessage(_id, outlookMessage, userId, email) {
    let focusFolder = null;
    try {
      focusFolder = await focusAssignmentService.assignFocusFolder(outlookMessage, userId, email);
    } catch (error) {
      console.error('⚠️ Error assigning focus folder:', error);
    }
    const { attachments, ...fields } = outlookMessage;
    await Email.create({
      ...fields,
      _id,
      folder: fields.folder || 'unknown',
      timestamp: fields.timestamp ? new Date(fields.timestamp) : new Date(),
      userId,
      email,
      focusFolder,
      isProcessed: false,
    });
  }

  async deleteMessage(worxstreamUserId, email, messageId) {
    try {
      // Everything below is limited to THIS user's copy of THIS mailbox: folder names like "inbox" are shared by all users.
      const user = await User.findOne({ worxstreamUserId });
      if (!user) throw new Error('User not found');
      const scope = { userId: user._id, email };

      const message = await Email.findOne({ ...scope, id: messageId });
      if (!message) {
        throw new Error('Message not found');
      }

      await Email.deleteOne({ ...scope, id: messageId });

      // Update folder counts
      if (message.folder) {
        const folderScope = { ...scope, folder: message.folder };
        const [totalCount, unreadCount] = await Promise.all([
          Email.countDocuments(folderScope),
          Email.countDocuments({ ...folderScope, read: false }),
        ]);
        if (totalCount > 0) {
          await Email.updateMany(folderScope, { $set: { folderTotalCount: totalCount, folderUnreadCount: unreadCount } });
        }
      }

      return true;
    } catch (error) {
      console.error('Error deleting message:', error);
      throw error;
    }
  }

  // Apply filters to messages
  applyFilters(messages, filters) {
    return messages.filter(message => {
      // Category filter
      if (filters.category && filters.category !== 'All') {
        const messageCategory = message.aiMeta?.category;
        if (!messageCategory || messageCategory !== filters.category) {
          return false;
        }
      }

      // Priority filter
      if (filters.priority && filters.priority !== 'All') {
        const messagePriority = message.aiMeta?.priority;
        if (!messagePriority || messagePriority !== filters.priority) {
          return false;
        }
      }

      // Sentiment filter
      if (filters.sentiment && filters.sentiment !== 'All') {
        const messageSentiment = message.aiMeta?.sentiment;
        if (!messageSentiment || messageSentiment !== filters.sentiment) {
          return false;
        }
      }

      return true;
    });
  }
}

export default new EmailService(); 