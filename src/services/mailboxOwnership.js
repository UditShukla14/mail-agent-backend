import Token from '../models/Token.js';
import User from '../models/User.js';
import { escapeRegex } from '../utils/regex.js';

/**
 * One mailbox may be connected by several people of the SAME company (a shared mailbox such as sales@), each with their own
 * copy. It must never be connected by people of different companies: each company would then see the other's mail.
 *
 * @returns {Promise<{ ok: true } | { ok: false, reason: 'other_company' | 'unknown_company' }>}
 *   `unknown_company`: someone else holds this mailbox and a company is not known for one of the two users, so it cannot be
 *   shown that they belong together. That is refused (fail closed); the person can ask the holder to disconnect first.
 */
const companiesOf = (user) => new Set([...(user?.companyIds || []), user?.companyId].map((c) => String(c ?? '').trim()).filter(Boolean));

export async function checkMailboxAvailable(worxstreamUserId, email) {
  const me = Number(worxstreamUserId);
  const holders = await Token.find({
    provider: 'outlook',
    email: new RegExp(`^${escapeRegex(String(email).trim())}$`, 'i'),
    worxstreamUserId: { $ne: me },
  }).select('worxstreamUserId').lean();
  if (holders.length === 0) return { ok: true };

  const users = await User.find({ worxstreamUserId: { $in: [me, ...holders.map((h) => h.worxstreamUserId)] } })
    .select('worxstreamUserId companyId companyIds').lean();
  const byId = new Map(users.map((u) => [u.worxstreamUserId, u]));
  const mine = companiesOf(byId.get(me));

  for (const holder of holders) {
    const theirs = companiesOf(byId.get(holder.worxstreamUserId));
    if (mine.size === 0 || theirs.size === 0) return { ok: false, reason: 'unknown_company' };
    if (![...mine].some((company) => theirs.has(company))) return { ok: false, reason: 'other_company' };
  }
  return { ok: true };
}
