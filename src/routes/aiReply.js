import express from 'express';
import { generateReply, generateComposeEmail, improveEmail } from '../controllers/aiReplyController.js';
import { authenticateUser } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rateLimit.js';

const router = express.Router();

// Every call costs model tokens: per-user cap on top of the company credit check.
router.use(authenticateUser, rateLimit({ name: 'ai-reply', max: 20, windowMs: 60_000 }));

// Generate AI reply for existing email
router.post('/generate-reply', generateReply);

// Generate AI compose email
router.post('/generate-compose', generateComposeEmail);

// Improve existing email content
router.post('/improve-email', improveEmail);

export default router;
