// One-off: delete everything stored for Gmail mailboxes (Gmail is no longer supported). Prints counts; add --yes to delete.
//   node scripts/remove-gmail-data.js          (dry run)      node scripts/remove-gmail-data.js --yes
import 'dotenv/config';
import mongoose from 'mongoose';
import EmailAccount from '../src/models/EmailAccount.js';
import Token from '../src/models/Token.js';
import Email from '../src/models/email.js';
import CalendarEvent from '../src/models/CalendarEvent.js';

const apply = process.argv.includes('--yes');
await mongoose.connect(process.env.MONGODB_URI);
const col = mongoose.connection.db;

const accounts = await col.collection(EmailAccount.collection.name).find({ provider: 'gmail' }).project({ userId: 1, email: 1 }).toArray();
const tokens = await col.collection(Token.collection.name).countDocuments({ provider: 'gmail' });
const mailFilter = accounts.length ? { $or: accounts.map((a) => ({ userId: a.userId, email: a.email })) } : null;
const mails = mailFilter ? await col.collection(Email.collection.name).countDocuments(mailFilter) : 0;
const events = await col.collection(CalendarEvent.collection.name).countDocuments({ source: 'gmail' });
console.log({ accounts: accounts.length, tokens, mails, calendarEvents: events });

if (apply) {
  if (mailFilter) await col.collection(Email.collection.name).deleteMany(mailFilter);
  await col.collection(Token.collection.name).deleteMany({ provider: 'gmail' });
  await col.collection(CalendarEvent.collection.name).deleteMany({ source: 'gmail' });
  await col.collection(EmailAccount.collection.name).deleteMany({ provider: 'gmail' });
  console.log('Deleted.');
} else {
  console.log('Dry run: nothing deleted. Run again with --yes to delete.');
}
await mongoose.disconnect();
