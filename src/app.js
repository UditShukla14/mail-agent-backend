import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { corsOptions } from './config/cors.js';

import authRoutes from './routes/auth.js';
import accountRoutes from './routes/account.js';
import emailsRoutes from './routes/emails.js';
import emailAnalyticsRoutes from './routes/emailAnalytics.js';
import emailCategoriesRoutes from './routes/emailCategories.js';
import aiReplyRoutes from './routes/aiReply.js';
import tokenRefreshRoutes from './routes/tokenRefresh.js';
import calendarRoutes from './routes/calendar.js';
import focusRoutes from './routes/focus.js';
import webhookRoutes from './routes/webhooks.js';
import serviceRoutes from './routes/service.js';

export const VERSION = '2.0.0';

export function createApp() {
  const app = express();

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    // This is a JSON API, never a page: browsers must not sniff, frame or cache it.
    res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' });
    next();
  });
  app.use(cors(corsOptions));
  app.use(express.json({ limit: '1mb' })); // a sent mail body is capped at 500,000 characters
  app.use(cookieParser());

  // Public Microsoft Graph webhooks (no worXstream JWT)
  app.use('/webhooks', webhookRoutes);

  // Server-to-server API for the main backend (service key, no user JWT)
  app.use('/service', serviceRoutes);

  app.use('/auth', authRoutes);
  app.use('/account', accountRoutes);
  app.use('/emails', emailsRoutes);
  app.use('/email-analytics', emailAnalyticsRoutes);
  app.use('/email-categories', emailCategoriesRoutes);
  app.use('/ai-reply', aiReplyRoutes);
  app.use('/token-refresh', tokenRefreshRoutes);
  app.use('/calendar', calendarRoutes);
  app.use('/focus', focusRoutes);

  app.get('/', (req, res) => {
    res.json({ status: 'Mail Agent Backend is running', integration: 'worXstream', version: VERSION });
  });

  // Last resort: a JSON answer, never an HTML page or a stack trace.
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = Number(err.status || err.statusCode) || 500;
    if (status >= 500) console.error('❌ Unhandled request error:', err.message);
    const error = status === 413 ? 'Request too large' : status < 500 ? 'Bad request' : 'Internal server error';
    res.status(status < 500 ? status : 500).json({ success: false, error });
  });

  return app;
}
