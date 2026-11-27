import express from 'express';
import { authenticateService } from '../middleware/serviceAuth.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { sendMail } from '../controllers/serviceSendController.js';

const router = express.Router();

// Server-to-server API for the worXstream main backend (Laravel). Not for browsers.
// Per-user cap protects a real mailbox from a retry loop (Microsoft throttles or flags runaway senders).
router.post('/send', authenticateService, rateLimit({ name: 'service-send', max: 60, windowMs: 60_000 }), sendMail);

export default router;
