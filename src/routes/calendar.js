import express from 'express';
import {
  getCalendarEvents,
  getMultiAccountCalendarEvents,
  getStoredCalendarEvents,
  syncCalendarEvents
} from '../controllers/calendarController.js';
import { authenticateUser } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rateLimit.js';

const router = express.Router();

// Apply authentication middleware to all routes
router.use(authenticateUser);

// Provider calls (events, multi, sync) hit Microsoft on every request: cap them per user.
const providerCalls = rateLimit({ name: 'calendar', max: 30, windowMs: 60_000 });

/**
 * GET /calendar/events
 * Get calendar events for a specific email account (the stored token of the signed-in user is used)
 * Query params: email, startDate (optional), endDate (optional)
 */
router.get('/events', providerCalls, getCalendarEvents);

/**
 * POST /calendar/events/multi
 * Get calendar events for multiple email accounts (max 10)
 * Body: { accounts: [{ email }], startDate (optional), endDate (optional) }
 */
router.post('/events/multi', providerCalls, getMultiAccountCalendarEvents);

/**
 * GET /calendar/events/stored
 * Get stored calendar events from database (without API calls)
 * Query params: email, startDate (optional), endDate (optional)
 */
router.get('/events/stored', getStoredCalendarEvents);

/**
 * POST /calendar/sync
 * Sync calendar events from email provider (Outlook)
 * Query params: email, startDate (optional), endDate (optional)
 */
router.post('/sync', providerCalls, syncCalendarEvents);

export default router;
