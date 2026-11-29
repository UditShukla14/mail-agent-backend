import express from 'express';
import { importMessage, searchEmails, getEmailMessage, getConversation, listFolders, listAttachments, liveSearch, syncStatus } from '../controllers/emailSearchController.js';
import { authenticateUser } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rateLimit.js';

const router = express.Router();

// Read-only views of the signed-in user's stored mailbox (used by the worXstream AI agent).
router.get('/search', authenticateUser, searchEmails);
// Live search goes to Microsoft on every call: cap it per user.
router.get('/live-search', authenticateUser, rateLimit({ name: 'live-search', max: 30, windowMs: 60_000 }), liveSearch);
router.get('/sync-status', authenticateUser, syncStatus);
// Bring one message found by live search (and its thread) into the saved copy. It calls Outlook: cap it per user.
router.post('/import', authenticateUser, rateLimit({ name: 'mail-import', max: 30, windowMs: 60_000 }), importMessage);
router.get('/folders', authenticateUser, listFolders);
router.get('/conversation/:conversationId', authenticateUser, getConversation);
router.get('/:id/attachments', authenticateUser, listAttachments);
router.get('/:id', authenticateUser, getEmailMessage);

export default router;
