import 'dotenv/config';
import { createServer } from 'http';
import { Server } from 'socket.io';
import mongoose from 'mongoose';

import { createApp } from './app.js';
import connectDB from './config/db.js';
import { socketCorsOptions } from './config/cors.js';
import { initMailSocket } from './sockets/mailSocket.js';
import { verifyBearerToken, DEV_USER, isDevFallbackAllowed } from './utils/authVerify.js';
import { debug } from './utils/logger.js';
import { rememberCompany } from './services/companies.js';

import emailEnrichmentService from './services/ai/emailEnrichment.js';
import enrichmentQueueService from './services/ai/enrichmentQueueService.js'; // starts the enrichment queue on import
import notificationService from './services/notificationService.js';
import tokenRefreshService from './services/auth/tokenRefreshService.js';
import outlookSubscriptionRenewalService from './services/outlook/outlookSubscriptionRenewalService.js';
import { markInterruptedSyncJobs } from './services/sync/syncJobs.js';

const app = createApp();
const httpServer = createServer(app);

const io = new Server(httpServer, {
  cors: socketCorsOptions,
  path: '/socket.io',
  transports: ['polling', 'websocket'],
  pingTimeout: 60000,
  pingInterval: 25000,
  connectTimeout: 45000,
  allowUpgrades: true,
  cookie: { name: 'io', path: '/', httpOnly: true, sameSite: 'none', secure: true },
});

emailEnrichmentService.setIO(io);
notificationService.setIO(io);

// Identity comes only from verifying the bearer token with worXstream; user info supplied by the
// client (handshake query or payloads) is never trusted.
io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth?.token || socket.handshake.headers?.authorization?.replace('Bearer ', '');
    if (!token) return next(new Error('Authentication required'));

    const { user, reason } = await verifyBearerToken(token);
    if (user) {
      rememberCompany(user, socket.handshake.auth?.companyId); // the company this person is working in: Raven credit is that company's
      socket.user = user;
      socket.token = token;
      debug('Socket authenticated for user:', user.id);
      return next();
    }

    if (isDevFallbackAllowed() && reason !== 'invalid') {
      console.log('Development mode: worXstream unreachable, using the development user');
      socket.user = { ...DEV_USER };
      socket.token = token;
      return next();
    }

    console.log(`Socket authentication failed (${reason || 'invalid'})`);
    return next(new Error(reason === 'unavailable' ? 'Authentication service unavailable' : 'Invalid token'));
  } catch (error) {
    console.error('Socket authentication error:', error.message);
    next(new Error('Authentication failed'));
  }
});

io.on('connection', (socket) => {
  debug('Client connected:', socket.id, 'User:', socket.user?.id);
  initMailSocket(socket, io);

  socket.on('disconnect', () => {
    debug('Client disconnected:', socket.id);
    if (socket.worxstreamUserId) {
      try {
        emailEnrichmentService.unregisterSocket(socket);
      } catch (error) {
        console.log('Error unregistering socket from enrichment service:', error.message);
      }
    }
  });
});

// Listen only once the database is ready: a request must never reach a service that cannot read its own data.
await connectDB();

const PORT = process.env.PORT || 8000;

httpServer.listen(PORT, () => {
  console.log(`Mail Agent Backend running on port ${PORT}`);
  if (isDevFallbackAllowed()) console.warn('⚠️ DEV AUTH FALLBACK IS ON: anyone is let in as a development user when worXstream is unreachable. Never use this on a server.');
  console.log(`Integrated with worXstream backend: ${process.env.WORXSTREAM_API_URL || process.env.API_BACKEND_URL || 'https://api.worxstream.ai'}`);

  // Mail that arrived but was not analysed before the last restart (the queue is in memory)
  if (process.env.ENRICHMENT_REQUEUE_ON_START !== 'off') {
    enrichmentQueueService.requeueRecent()
      .then((n) => n && console.log(`Re-queued ${n} recent unanalysed mails`))
      .catch((err) => console.error('Could not re-queue recent mail:', err.message));
  }

  // A sync-all left running by a previous process is not running any more
  markInterruptedSyncJobs().catch((err) => console.error('Could not reset sync jobs:', err.message));

  // Work that touches EVERY connected account only runs when asked for. By default each account is looked after
  // when its own owner uses mail: tokens refresh when a request needs them, and ensureSubscriptionForAccount runs
  // on mail:init / mail:getFolders.
  if (process.env.BACKGROUND_FOR_ALL_ACCOUNTS === 'true') {
    tokenRefreshService.start();
    console.log('Token refresh service started (all accounts)');
    outlookSubscriptionRenewalService.start();
    outlookSubscriptionRenewalService.backfill().catch((err) => {
      console.error('Outlook subscription startup backfill failed:', err.message);
    });
  }
});

// Graceful stop (deploys send SIGTERM): stop taking connections, stop the timers, close the database, then exit.
let shuttingDown = false;
function shutdown(reason, code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Shutting down (${reason})`);
  tokenRefreshService.stop();
  outlookSubscriptionRenewalService.stop?.();
  setTimeout(() => process.exit(1), 10_000).unref(); // never hang a deploy
  io.close(async () => {
    await mongoose.connection.close().catch(() => {});
    process.exit(code);
  });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
// A forgotten promise must not take the whole service down: log it. A real crash (uncaught exception) exits cleanly so the
// process manager restarts it with a clean state.
process.on('unhandledRejection', (reason) => console.error('❌ Unhandled promise rejection:', reason?.message || reason));
process.on('uncaughtException', (error) => {
  console.error('❌ Uncaught exception:', error);
  shutdown('uncaughtException', 1);
});
