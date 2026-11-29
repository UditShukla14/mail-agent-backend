// One-off index migration for the per-user mail data (safe to run more than once).
//   node scripts/migrate-email-index.js        (uses MONGODB_URI from .env)
//
//  emails         message ids unique per { userId, email, id } (two users may connect the same address). Drops every older unique
//                 index without userId, the old thread index { userId, conversationId } and { userId, isProcessed } (replaced).
//  syncstates     delta-sync state is now kept per user. Drops the old unique { email, folderId } index and the old state rows
//                 (they belong to no user). Each mailbox's next "Sync all" does one fresh full pass, which is safe.
//  calendarevents event ids unique per { worxstreamUserId, emailAccount, eventId} instead of globally. Drops the old unique eventId.
import 'dotenv/config';
import mongoose from 'mongoose';
import Email from '../src/models/email.js';
import SyncState from '../src/models/SyncState.js';
import CalendarEvent from '../src/models/CalendarEvent.js';

await mongoose.connect(process.env.MONGODB_URI);

async function dropIndexes(model, pick) {
  for (const index of (await model.collection.indexes()).filter((i) => i.name !== '_id_' && pick(i))) {
    await model.collection.dropIndex(index.name);
    console.log(`${model.collection.name}: dropped index ${index.name} ${JSON.stringify(index.key)}`);
  }
}

await dropIndexes(Email, (i) => (i.unique && !('userId' in i.key)) || ['userId_1_conversationId_1', 'userId_1_isProcessed_1', 'mail_text'].includes(i.name));

await dropIndexes(SyncState, (i) => i.unique && !('userId' in i.key));
const oldStates = await SyncState.collection.deleteMany({ userId: { $exists: false } });
console.log(`syncstates: removed ${oldStates.deletedCount} old state row(s) that belonged to no user`);

await dropIndexes(CalendarEvent, (i) => i.unique && !('worxstreamUserId' in i.key));

for (const model of [Email, SyncState, CalendarEvent]) await model.createIndexes();
console.log('Indexes are up to date');
await mongoose.disconnect();
