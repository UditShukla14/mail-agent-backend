import { getToken } from '../utils/tokenManager.js';
import { getMessageById } from './outlook/outlookService.js';
import Email from '../models/email.js';
import User from '../models/User.js';
import focusAssignmentService from './ai/focusAssignmentService.js';
import { buildSearchTerms } from '../utils/searchTerms.js';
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
    if (!fields.folder) return; // without its real folder the copy would be misfiled: the next sync stores it properly
    await Email.create({
      ...fields,
      _id,
      folder: fields.folder,
      timestamp: fields.timestamp ? new Date(fields.timestamp) : new Date(),
      userId,
      email,
      focusFolder,
      searchTerms: buildSearchTerms({ ...fields, preview: fields.preview ?? String(fields.content || '').replace(/<[^>]+>/g, ' ') }),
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
}

export default new EmailService(); 