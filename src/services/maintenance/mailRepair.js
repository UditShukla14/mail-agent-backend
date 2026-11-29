import axios from 'axios';
import Email from '../../models/email.js';
import EmailAccount from '../../models/EmailAccount.js';
import User from '../../models/User.js';
import { getToken } from '../../utils/tokenManager.js';
import { installGraphDefaults } from '../outlook/graphDefaults.js';
import { wellKnownFolderIds } from '../outlook/outlookService.js';
import { buildSearchTerms } from '../../utils/searchTerms.js';

/**
 * One-off repairs for rows written by old code paths. Every function does nothing but COUNT unless `apply` is true, and
 * returns numbers only (never mail content). Safe to run more than once.
 */

/** Finding 1: rows stored under the name "Inbox"/"inbox" instead of the mailbox's real Inbox folder id. */
export async function repairFolderAliases({ apply = false } = {}) {
  const out = { rows: 0, repaired: 0, rowsOfDeletedUsers: 0, mailboxesWithoutInboxId: 0, rowsLeft: 0 };
  const groups = await Email.aggregate([
    { $match: { folder: { $in: ['Inbox', 'inbox'] } } },
    { $group: { _id: { userId: '$userId', email: '$email' }, n: { $sum: 1 } } },
  ]);
  for (const g of groups) {
    out.rows += g.n;
    const user = await User.findById(g._id.userId).select('worxstreamUserId').lean();
    if (!user) { // the owner no longer exists: nothing to repair, these rows are leftovers
      out.rowsOfDeletedUsers += g.n;
      continue;
    }
    const account = await EmailAccount.findOne({ userId: g._id.userId, email: g._id.email }).select('outlookInboxFolderId').lean();
    let inboxId = account?.outlookInboxFolderId;
    if (!inboxId) {
      out.mailboxesWithoutInboxId += 1;
      // Not stored yet: ask Outlook (apply only; a dry run makes no Outlook call)
      if (apply) {
        const token = await getToken(user.worxstreamUserId, g._id.email, 'outlook');
        inboxId = token ? (await wellKnownFolderIds(token).catch(() => ({}))).inbox : null;
      }
    }
    if (!inboxId) {
      if (apply) out.rowsLeft += g.n; // a dry run cannot know yet
      continue;
    }
    if (apply) {
      const res = await Email.updateMany(
        { userId: g._id.userId, email: g._id.email, folder: { $in: ['Inbox', 'inbox'] } },
        { $set: { folder: inboxId } },
      );
      out.repaired += res.modifiedCount ?? 0;
    } else {
      out.repaired += g.n; // what an apply run would change
    }
  }
  return out;
}

/** Finding 2: analysed mails (summary + analysis date, no error) that were reset to isProcessed=false by the old save path. */
export const analysedButFlaggedFilter = {
  isProcessed: false,
  'aiMeta.summary': { $type: 'string', $ne: '' },
  'aiMeta.enrichedAt': { $exists: true, $ne: null },
  'aiMeta.error': { $in: [null, ''] },
};
export async function repairProcessedFlags({ apply = false } = {}) {
  const rows = await Email.countDocuments(analysedButFlaggedFilter);
  if (!apply || rows === 0) return { rows, repaired: 0 };
  const res = await Email.updateMany(analysedButFlaggedFilter, { $set: { isProcessed: true } });
  return { rows, repaired: res.modifiedCount ?? 0 };
}

/**
 * Finding 5: rows saved without conversationId / hasAttachments. Asks Outlook for just those two fields (20 messages per
 * $batch call, no bodies) and writes them back. Never deletes anything: a message Outlook no longer has is only counted.
 */
const BATCH = 20;
export async function backfillThreadIds({ apply = false, pauseMs = 250, log = () => {} } = {}) {
  installGraphDefaults();
  const out = { rows: 0, updated: 0, notInOutlook: 0, mailboxesWithoutToken: 0, failed: 0 };
  const groups = await Email.aggregate([
    { $match: { conversationId: { $exists: false } } },
    { $group: { _id: { userId: '$userId', email: '$email' }, n: { $sum: 1 } } },
  ]);
  for (const g of groups) {
    out.rows += g.n;
    if (!apply) continue;
    const user = await User.findById(g._id.userId).select('worxstreamUserId').lean();
    const token = user ? await getToken(user.worxstreamUserId, g._id.email, 'outlook') : null;
    if (!token) {
      out.mailboxesWithoutToken += 1;
      continue;
    }
    const rows = await Email.find({ userId: g._id.userId, email: g._id.email, conversationId: { $exists: false } }).select('_id id').lean();
    for (let i = 0; i < rows.length; i += BATCH) {
      const chunk = rows.slice(i, i + BATCH);
      let responses;
      try {
        const res = await axios.post('https://graph.microsoft.com/v1.0/$batch', {
          requests: chunk.map((r, k) => ({ id: String(k), method: 'GET', url: `/me/messages/${encodeURIComponent(r.id)}?$select=id,conversationId,hasAttachments` })),
        }, { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
        responses = res.data.responses || [];
      } catch (error) {
        out.failed += chunk.length;
        log(`batch failed (${error?.response?.status || error.message}); skipping the rest of this mailbox`);
        break;
      }
      const ops = [];
      for (const r of responses) {
        const row = chunk[Number(r.id)];
        if (!row) continue;
        if (r.status === 200 && r.body?.conversationId) {
          ops.push({ updateOne: { filter: { _id: row._id }, update: { $set: { conversationId: r.body.conversationId, hasAttachments: Boolean(r.body.hasAttachments) } } } });
        } else if (r.status === 404 || r.status === 400) out.notInOutlook += 1; // deleted, or an id format Outlook no longer accepts
        else out.failed += 1;
      }
      if (ops.length) out.updated += (await Email.bulkWrite(ops, { ordered: false })).modifiedCount ?? 0;
      if (pauseMs) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }
  return out;
}

/**
 * Search terms for mail saved before search existed: reads only subject, people and preview (never the bodies) and writes
 * `searchTerms` in batches. Without terms a mail cannot be found by search.
 */
export async function backfillSearchTerms({ apply = false, batch = 500 } = {}) {
  const missing = { searchTerms: { $exists: false } };
  const rows = await Email.countDocuments(missing);
  if (!apply || rows === 0) return { rows, updated: 0 };
  let updated = 0;
  for (;;) {
    const docs = await Email.find(missing).select('_id subject from to cc preview').limit(batch).lean();
    if (docs.length === 0) break;
    const ops = docs.map((d) => ({ updateOne: { filter: { _id: d._id }, update: { $set: { searchTerms: buildSearchTerms(d) } } } }));
    updated += (await Email.bulkWrite(ops, { ordered: false })).modifiedCount ?? 0;
  }
  return { rows, updated };
}
