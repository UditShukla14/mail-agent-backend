import Email from '../../models/email.js';
import EmailAccount from '../../models/EmailAccount.js';
import User from '../../models/User.js';
import Token from '../../models/Token.js';
import SyncJob from '../../models/SyncJob.js';
import SyncState from '../../models/SyncState.js';
import CalendarEvent from '../../models/CalendarEvent.js';

/**
 * Finding and removing mailboxes that cannot be used any more, with all their stored data. The owner just connects the
 * mailbox again and it syncs fresh. Nothing here talks to Outlook.
 *
 * A mailbox here is one (user, address) pair, so a shared address is judged separately for each user who connected it.
 *   expired       the provider rejected the stored refresh token (invalid_grant): the owner has to reconnect
 *   unlinked      mail or an account record exists, but the user has no token for it (it was unlinked)
 *   user-deleted  the owning user no longer exists
 */
export const REASONS = ['expired', 'unlinked', 'user-deleted'];

export async function findDeadMailboxes() {
  const [accounts, mailPairs, users, tokens, running] = await Promise.all([
    EmailAccount.find({ provider: 'outlook' }).select('userId email isExpired').lean(),
    Email.aggregate([{ $group: { _id: { userId: '$userId', email: '$email' } } }]),
    User.find({}).select('worxstreamUserId').lean(),
    Token.find({ provider: 'outlook' }).select('worxstreamUserId email').lean(), // never selects the token values
    SyncJob.find({ status: 'running' }).select('worxstreamUserId email').lean(),
  ]);
  const userById = new Map(users.map((u) => [String(u._id), u]));
  const hasToken = new Set(tokens.map((t) => `${t.worxstreamUserId}|${t.email}`));
  const isRunning = new Set(running.map((j) => `${j.worxstreamUserId}|${j.email}`));
  const accountOf = new Map(accounts.map((a) => [`${a.userId}|${a.email}`, a]));

  const pairs = new Map();
  for (const a of accounts) pairs.set(`${a.userId}|${a.email}`, { userId: a.userId, email: a.email });
  for (const p of mailPairs) pairs.set(`${p._id.userId}|${p._id.email}`, { userId: p._id.userId, email: p._id.email });

  const found = [];
  for (const [key, { userId, email }] of pairs) {
    const user = userById.get(String(userId));
    let reason = null;
    if (!user) reason = 'user-deleted';
    else if (!hasToken.has(`${user.worxstreamUserId}|${email}`)) reason = 'unlinked';
    else if (accountOf.get(key)?.isExpired) reason = 'expired';
    if (!reason) continue;
    const worxstreamUserId = user?.worxstreamUserId ?? null;
    found.push({
      reason, userId, email, worxstreamUserId,
      syncRunning: worxstreamUserId != null && isRunning.has(`${worxstreamUserId}|${email}`),
      mails: await Email.countDocuments({ userId, email }),
      calendarEvents: worxstreamUserId != null ? await CalendarEvent.countDocuments({ worxstreamUserId, emailAccount: email }) : 0,
    });
  }
  return found.sort((a, b) => a.reason.localeCompare(b.reason) || a.email.localeCompare(b.email));
}

/** Delete one mailbox of one user: stored mail, calendar events, sync records, the account record and (expired) the dead token. */
export async function removeMailbox(item) {
  const { userId, email, worxstreamUserId } = item;
  const out = {};
  out.mails = (await Email.deleteMany({ userId, email })).deletedCount ?? 0;
  if (worxstreamUserId != null) {
    out.calendarEvents = (await CalendarEvent.deleteMany({ worxstreamUserId, emailAccount: email })).deletedCount ?? 0;
    await SyncJob.deleteMany({ worxstreamUserId, email });
    await Token.deleteMany({ worxstreamUserId, email, provider: 'outlook' }); // dead for 'expired'; nothing to delete for 'unlinked'
  }
  out.accounts = (await EmailAccount.deleteMany({ userId, email })).deletedCount ?? 0;
  // Delta-sync state is kept per address, not per user: remove it only when nobody else still has this address connected.
  const others = await EmailAccount.countDocuments({ email });
  if (others === 0) await SyncState.deleteMany({ email });
  return out;
}
