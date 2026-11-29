// models/email.js
import mongoose from 'mongoose';

const emailSchema = new mongoose.Schema({
  id: { type: String, required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  email: { type: String, required: true, lowercase: true, trim: true }, // the mailbox address, always lowercase like EmailAccount
  from: { type: String, required: true },
  to: { type: String, default: '' },
  cc: { type: String, default: '' },
  bcc: { type: String, default: '' },
  subject: { type: String, default: '(No Subject)' },
  preview: String,
  content: String,
  timestamp: { type: Date, required: true },
  read: { type: Boolean, default: false },
  folder: { type: String, required: true },
  focusFolder: { type: String, default: null }, // Focus folder this email belongs to
  important: { type: Boolean, default: false },
  flagged: { type: Boolean, default: false },
  // Outlook thread id (every message of a conversation shares it) and whether the message has real (non-inline) attachments
  conversationId: { type: String, default: '' },
  hasAttachments: { type: Boolean, default: false },
  
  // AI Enrichment
  aiMeta: {
    summary: { type: String },
    category: { 
      type: String
    },
    priority: {
      type: String,
      enum: ['urgent', 'high', 'medium', 'low']
    },
    sentiment: {
      type: String,
      enum: ['positive', 'negative', 'neutral']
    },
    actionItems: { type: [String], default: undefined }, // no empty array on mail that was never analysed
    enrichedAt: { type: Date },
    version: { type: String },
    error: { type: String }
  },
  
  // Processing status
  isProcessed: { type: Boolean, default: false }
}, {
  timestamps: true
});

// Indexes
emailSchema.index({ userId: 1, folder: 1 });
// One conversation of one mailbox, newest first (the thread view filters by user + mailbox and sorts by time)
emailSchema.index({ userId: 1, email: 1, conversationId: 1, timestamp: -1 });
emailSchema.index({ userId: 1, timestamp: -1 });
emailSchema.index({ userId: 1, 'aiMeta.category': 1 });
emailSchema.index({ userId: 1, 'aiMeta.priority': 1 });
// Word search over a user's mail (subject, people, preview, summary): the index holds the words, so a search never has to
// read the (large) message bodies. Queries must name the user (userId equality), which every search does.
emailSchema.index(
  { userId: 1, subject: 'text', from: 'text', to: 'text', cc: 'text', preview: 'text', 'aiMeta.summary': 'text' },
  { name: 'mail_text', default_language: 'none' },
);
// Finding recent mail that was never analysed (restart re-queue): no user in that query, so no userId in the index
emailSchema.index({ isProcessed: 1, timestamp: -1 });
emailSchema.index({ userId: 1, focusFolder: 1 }); // Index for focus folder queries
// A message id is unique per user's copy of a mailbox (two users may connect the same address). Existing databases
// still have the old unique { email, id } index: run `npm run migrate:email-index` once (see scripts/).
emailSchema.index({ userId: 1, email: 1, id: 1 }, { unique: true });
// Folder lists: filter by user, mailbox and folder, newest first
emailSchema.index({ userId: 1, email: 1, folder: 1, timestamp: -1 });

const Email = mongoose.model('Email', emailSchema);
export default Email;
