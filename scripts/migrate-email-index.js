// One-off: make message ids unique PER USER'S COPY of a mailbox ({ userId, email, id }), so two users who connect the same
// mailbox address each keep their own copy. Drops every older unique index on `emails` that does not include userId
// (for example { email, id } and a plain { id }): they make the second user's save fail with E11000 duplicate key.
// Safe to run more than once.   node scripts/migrate-email-index.js        (uses MONGODB_URI from .env)
import 'dotenv/config';
import mongoose from 'mongoose';
import Email from '../src/models/email.js';

await mongoose.connect(process.env.MONGODB_URI);
const indexes = await Email.collection.indexes();
const legacy = indexes.filter((i) => i.unique && i.name !== '_id_' && !('userId' in i.key));
for (const index of legacy) {
  await Email.collection.dropIndex(index.name);
  console.log(`Dropped old unique index ${index.name} ${JSON.stringify(index.key)}`);
}
if (!legacy.length) console.log('No old unique index found');
await Email.createIndexes();
console.log('Indexes are up to date');
await mongoose.disconnect();
