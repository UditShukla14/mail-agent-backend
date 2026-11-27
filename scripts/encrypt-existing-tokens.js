// One-off: encrypt provider tokens that were stored as plain text before TOKEN_ENCRYPTION_KEY was set.
// Safe to run more than once (already encrypted values are skipped).   node scripts/encrypt-existing-tokens.js
import 'dotenv/config';
import mongoose from 'mongoose';
import Token from '../src/models/Token.js';
import { isEncrypted } from '../src/utils/secretBox.js';

if (!process.env.TOKEN_ENCRYPTION_KEY) throw new Error('Set TOKEN_ENCRYPTION_KEY first');
await mongoose.connect(process.env.MONGODB_URI);

let done = 0;
for await (const doc of Token.find({})) {
  const raw = doc.toObject({ getters: false });
  if (isEncrypted(raw.access_token) && isEncrypted(raw.refresh_token)) continue;
  doc.set('access_token', doc.access_token); // the setter encrypts
  doc.set('refresh_token', doc.refresh_token);
  await doc.save();
  done += 1;
}
console.log(`Encrypted ${done} token record(s)`);
await mongoose.disconnect();
