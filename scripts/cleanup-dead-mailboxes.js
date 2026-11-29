// List (and optionally remove) mailboxes that cannot be used any more, with all their stored data.
// The owner reconnects the mailbox in the web app and it syncs fresh.
//   node scripts/cleanup-dead-mailboxes.js                         list only (nothing is deleted)
//   node scripts/cleanup-dead-mailboxes.js --yes --only=expired    delete the expired ones
//   node scripts/cleanup-dead-mailboxes.js --yes --email=a@b.com   delete one mailbox (all users who connected it)
// --only takes: expired, unlinked, user-deleted (comma separated). --yes needs --only or --email, so the scope is explicit.
import 'dotenv/config';
import mongoose from 'mongoose';
import { findDeadMailboxes, removeMailbox, REASONS } from '../src/services/maintenance/mailboxCleanup.js';

const arg = (name) => (process.argv.find((a) => a.startsWith(`--${name}=`)) || '').slice(name.length + 3);
const apply = process.argv.includes('--yes');
const only = arg('only').split(',').filter(Boolean);
const email = arg('email').toLowerCase();

if (only.some((r) => !REASONS.includes(r))) throw new Error(`--only must be one or more of: ${REASONS.join(', ')}`);
if (apply && only.length === 0 && !email) throw new Error('--yes needs --only=<reasons> or --email=<address>, so you choose exactly what to delete');

await mongoose.connect(process.env.MONGODB_URI);
let items = await findDeadMailboxes();
if (only.length) items = items.filter((i) => only.includes(i.reason));
if (email) items = items.filter((i) => i.email.toLowerCase() === email);

console.log(apply ? 'DELETING these mailboxes' : 'DRY RUN: nothing is deleted');
console.table(items.map((i) => ({ reason: i.reason, user: i.worxstreamUserId ?? '(deleted)', mailbox: i.email, mails: i.mails, events: i.calendarEvents, syncRunning: i.syncRunning })));
console.log(`${items.length} mailbox(es), ${items.reduce((n, i) => n + i.mails, 0)} mails`);

if (apply) {
  for (const item of items) {
    if (item.syncRunning) { console.log(`skipped ${item.email}: a sync is running, try again later`); continue; }
    console.log(item.email, await removeMailbox(item));
  }
} else if (items.length) {
  console.log('To delete, add --yes with --only=<reasons> or --email=<address>.');
}
await mongoose.disconnect();
