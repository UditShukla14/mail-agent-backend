// One-off repairs for old mail rows (see src/services/maintenance/mailRepair.js). DRY RUN by default: it only counts.
//   node scripts/repair-mail-data.js                  count what would change
//   node scripts/repair-mail-data.js --yes            apply all three repairs
//   node scripts/repair-mail-data.js --yes --only=folders,flags,threads,terms
import 'dotenv/config';
import mongoose from 'mongoose';
import { repairFolderAliases, repairProcessedFlags, backfillThreadIds, backfillSearchTerms } from '../src/services/maintenance/mailRepair.js';

const apply = process.argv.includes('--yes');
const only = (process.argv.find((a) => a.startsWith('--only=')) || '').slice(7).split(',').filter(Boolean);
const wants = (name) => only.length === 0 || only.includes(name);

await mongoose.connect(process.env.MONGODB_URI);
console.log(apply ? 'APPLYING repairs' : 'DRY RUN: nothing is changed (add --yes to apply)');
if (wants('folders')) console.log('folders (Inbox/inbox -> real folder id):', await repairFolderAliases({ apply }));
if (wants('flags')) console.log('flags (analysed mail marked not processed):', await repairProcessedFlags({ apply }));
if (wants('terms')) console.log('terms (search words missing on old mail):', await backfillSearchTerms({ apply }));
if (wants('threads')) console.log('threads (missing conversationId / hasAttachments):', await backfillThreadIds({ apply, log: console.log }));
await mongoose.disconnect();
