// One-off: replace the old unique { email, id } index on `emails` with { userId, email, id }, so two users who connect
// the same mailbox address each keep their own copy. Safe to run more than once.
//   node scripts/migrate-email-index.js        (uses MONGODB_URI from .env)
import 'dotenv/config';
import mongoose from 'mongoose';
import Email from '../src/models/email.js';

await mongoose.connect(process.env.MONGODB_URI);
const indexes = await Email.collection.indexes();
const old = indexes.find((i) => i.unique && JSON.stringify(i.key) === JSON.stringify({ email: 1, id: 1 }));
if (old) {
  await Email.collection.dropIndex(old.name);
  console.log(`Dropped old index ${old.name}`);
}
await Email.createIndexes();
console.log('Indexes are up to date');
await mongoose.disconnect();
