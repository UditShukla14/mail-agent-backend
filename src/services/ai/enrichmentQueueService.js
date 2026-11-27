import { processEnrichmentBatch } from './enrichmentProcessor.js';
import Email from '../../models/email.js';
import emailEnrichmentService from './emailEnrichment.js';
import User from '../../models/User.js';
import EmailAccount from '../../models/EmailAccount.js';
import { debug } from '../../utils/logger.js';

class EnrichmentQueueService {
  constructor() {
    this.queue = [];
    this.processing = false;
    this.processingEmails = new Set(); // Track emails currently being processed
  }

  async addToQueue(emails, socket = null) {
    try {
      debug(`📧 Adding ${emails.length} emails to enrichment queue`);
      debug(`📧 Socket provided: ${!!socket}`);
      
      // Validate emails before adding to queue
      const validEmails = emails.filter(email => {
        if (!email || typeof email !== 'object') {
          console.error('❌ Invalid email object in the queue');
          return false;
        }
        
        if (!email.id || !email.email || !email.userId) {
          console.error('❌ Email missing required fields:', {
            id: email.id,
            email: email.email,
            userId: email.userId
          });
          return false;
        }
        
        return true;
      });
      
      debug(`📧 Valid emails: ${validEmails.length}`);
      
      if (validEmails.length === 0) {
        debug('❌ No valid emails to add to queue');
        return;
      }

      // Filter out already enriched emails and currently processing emails
      const unenrichedEmails = await this.filterUnenrichedEmails(validEmails);
      const notProcessingEmails = unenrichedEmails.filter(email => !this.processingEmails.has(email.id));
      
      debug(`📧 Unenriched emails: ${unenrichedEmails.length}, Not processing: ${notProcessingEmails.length}`);
      
      if (notProcessingEmails.length === 0) {
        debug('✅ All emails are already enriched or being processed');
        return;
      }

      // Add emails to processing set to prevent duplicates
      notProcessingEmails.forEach(email => this.processingEmails.add(email.id));
      
      // Store the socket with the emails for processing
      const queueItem = {
        emails: notProcessingEmails,
        socket: socket
      };
      
      this.queue.push(queueItem);
      debug(`📧 Added ${notProcessingEmails.length} emails to queue. Queue length: ${this.queue.length}`);
      
      // Start processing if not already running
      if (!this.processing) {
        debug('🚀 Starting queue processing');
        this.processQueue();
      } else {
        debug('⏳ Queue is already processing');
      }
    } catch (error) {
      console.error('❌ Error adding emails to queue:', error);
      throw error;
    }
  }

  async filterUnenrichedEmails(emails) {
    const emailIds = emails.map(email => email.id);
    
    // Find already enriched emails
    const enrichedEmails = await Email.find({
      id: { $in: emailIds },
      userId: { $in: [...new Set(emails.map((e) => String(e.userId)))] },
      $or: [
        { 'aiMeta.enrichedAt': { $exists: true }, 'aiMeta.error': { $exists: false } },
        { isProcessed: true }
      ]
    }).select('id');

    const enrichedIds = new Set(enrichedEmails.map(e => e.id));
    
    // Return only unenriched emails
    return emails.filter(email => !enrichedIds.has(email.id));
  }

  async processQueue() {
    if (this.processing) {
      debug('⏳ Queue is already processing, skipping');
      return;
    }

    debug('🚀 Starting queue processing');
    this.processing = true;

    try {
      while (this.queue.length > 0) {
        const queueItem = this.queue.splice(0, 1)[0]; // Take one item at a time
        debug(`📧 Processing queue item with ${queueItem.emails.length} emails`);
        
        await this.processBatch(queueItem.emails, queueItem.socket);
        
        // Clear processing state for this batch
        queueItem.emails.forEach(email => this.processingEmails.delete(email.id));
        
      }
      debug('✅ Queue processing completed');
    } catch (error) {
      console.error('❌ Error in queue processing:', error);
    } finally {
      this.processing = false;
      debug('🏁 Queue processing finished');
    }
  }

  async processBatch(batch, socket = null) {
    debug(`📧 Processing batch of ${batch.length} emails`);
    debug(`📧 Socket provided for batch: ${!!socket}`);
    
    // Filter out already enriched emails and validate required fields
    const unprocessedEmails = batch.filter(email => {
      // Check if email has required fields
      if (!email.email || !email.userId) {
        console.error('❌ Invalid email object in batch:', {
          id: email.id,
          hasEmail: !!email.email,
          hasUserId: !!email.userId
        });
        return false;
      }

      // Check if already processed
      const isProcessed = email.aiMeta && 
                         email.aiMeta.version === '1.0' && 
                         email.aiMeta.enrichedAt &&
                         email.isProcessed;
      if (isProcessed) {
        return false;
      }

      return true;
    });

    debug(`📧 Unprocessed emails: ${unprocessedEmails.length}`);

    if (unprocessedEmails.length === 0) {
      debug('✅ No emails need processing in this batch');
      return false; // Return false to indicate no processing was needed
    }

    
    // Process emails in batches of 5 for API calls
    const batchSize = 5;
    const batches = [];
    
    for (let i = 0; i < unprocessedEmails.length; i += batchSize) {
      batches.push(unprocessedEmails.slice(i, i + batchSize));
    }

    for (const emailBatch of batches) {
      try {
        debug(`📧 Processing email batch of ${emailBatch.length} emails`);
        
        // Get the user for this batch to emit events to the correct user
        const firstEmail = emailBatch[0];
        const user = await User.findById(firstEmail.userId);
        if (!user) {
          console.error('❌ User not found for email batch');
          continue;
        }
        
        debug(`👤 Found user: ${user.worxstreamUserId} for email batch`);
        
        // Create emit callback function that uses the provided socket or falls back to finding the user's socket
        const emitCallback = (event, data) => {
          try {
            // Use the provided socket if available, otherwise fall back to finding the user's socket
            const targetSocket = socket || (emailEnrichmentService.io ? emailEnrichmentService.findUserSocket(user.worxstreamUserId) : null);
            
            if (targetSocket) {
              targetSocket.emit(event, data);
            }
          } catch (error) {
            // Socket error - don't fail the enrichment process
            debug(`📡 Socket error for ${event}: ${error.message}, continuing processing...`);
          }
        };
        
        // Process the entire batch using the rate-limited processor
        debug(`📡 Calling processEnrichmentBatch with emitCallback for ${emailBatch.length} emails`);
        await processEnrichmentBatch(emailBatch, emitCallback);
        debug(`✅ processEnrichmentBatch completed for ${emailBatch.length} emails`);

        // Rate limiting is handled by the processor, no additional delay needed
      } catch (error) {
        console.error('❌ Error processing batch:', error);
        // Continue with next batch even if one fails
      }
    }

    debug('✅ Batch processing completed successfully');
    return true; // Return true to indicate successful processing
  }

  /**
   * The queue is in memory, so a restart or deploy drops mail that arrived but was not analysed yet. On start, put Inbox
   * mail RECEIVED in the last few hours that has never been analysed back in the queue. Older mail is not touched: it is
   * only analysed when its owner asks, so tokens are never spent on mail nobody opens.
   * Run it on one instance only (ENRICHMENT_REQUEUE_ON_START=off on the others).
   */
  async requeueRecent({ sinceMs = 2 * 60 * 60 * 1000, limit = 200 } = {}) {
    const candidates = await Email.find({
      isProcessed: false,
      'aiMeta.enrichedAt': null,
      timestamp: { $gte: new Date(Date.now() - sinceMs) },
    }).sort({ timestamp: -1 }).limit(limit);
    if (candidates.length === 0) return 0;

    const accounts = await EmailAccount.find({
      $or: [...new Map(candidates.map((e) => [`${e.userId}:${e.email}`, { userId: e.userId, email: e.email }])).values()],
      outlookInboxFolderId: { $ne: null },
      isExpired: { $ne: true },
    }).select('userId email outlookInboxFolderId').lean();
    const inbox = new Map(accounts.map((a) => [`${a.userId}:${a.email}`, a.outlookInboxFolderId]));

    const inboxMail = candidates.filter((e) => inbox.get(`${e.userId}:${e.email}`) === e.folder);
    if (inboxMail.length) await this.addToQueue(inboxMail);
    return inboxMail.length;
  }

  getQueueLength() {
    return this.queue.length;
  }

  isProcessing() {
    return this.processing;
  }
}

const service = new EnrichmentQueueService();
export default service;