import { getToken } from '../utils/tokenManager.js';
import { latestMessageInConversation, replyInConversation, sendMessageWithIds } from '../services/outlook/outlookService.js';

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
const MAX_RECIPIENTS = 50; // per list
const MAX_BODY_CHARS = 500_000;
const MAX_CONVERSATION_ID = 400;

// Accept "a@x.com, b@y.com" or ["a@x.com","b@y.com"]; returns a comma string or { error } if invalid.
function normalizeList(value) {
  if (value == null || value === '') return { list: '' };
  const items = (Array.isArray(value) ? value : String(value).split(',')).map((s) => String(s).trim()).filter(Boolean);
  if (items.length > MAX_RECIPIENTS || items.some((a) => !EMAIL_RE.test(a))) return { error: true };
  return { list: items.join(',') };
}

/**
 * Idempotency: a repeated `Idempotency-Key` from the same user returns the first answer instead of sending again, so a
 * retry after a timeout cannot send the mail twice. Kept in memory for a day (per process); only accepted sends are kept,
 * a failed one can be retried with the same key.
 */
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const IDEMPOTENCY_MAX = 5000;
const seen = new Map(); // `${userId}:${key}` -> { pending: true } | { status, body, expires }

const remember = (key, entry) => {
  seen.delete(key);
  seen.set(key, entry);
  if (seen.size > IDEMPOTENCY_MAX) seen.delete(seen.keys().next().value);
};
export const __clearIdempotencyForTests = () => seen.clear();

/**
 * POST /service/send — send a mail from a user's connected mailbox. Never logs recipients/subject/body.
 *
 * Threading: the answer carries `conversationId`. Pass it back as `conversationId` on a later send and the mail goes out
 * as a REPLY to the newest message of that conversation, so the customer sees one thread. The conversation lives in the
 * sending mailbox: another mailbox cannot continue it. If it is not found, `onMissingThread` decides: "new" (default)
 * starts a new thread (`threaded: false`), "fail" answers 409 THREAD_NOT_FOUND and sends nothing.
 */
export async function sendMail(req, res) {
  const { from, to, cc, bcc, subject, body, contentType, conversationId, onMissingThread = 'new' } = req.body || {};

  if (!from || !EMAIL_RE.test(String(from).trim())) {
    return res.status(422).json({ success: false, error: '`from` (a connected mailbox address) is required', code: 'VALIDATION' });
  }
  const toN = normalizeList(to), ccN = normalizeList(cc), bccN = normalizeList(bcc);
  if (toN.error || ccN.error || bccN.error || !toN.list) {
    return res.status(422).json({ success: false, error: `\`to\` is required and every recipient list must hold at most ${MAX_RECIPIENTS} valid email addresses`, code: 'VALIDATION' });
  }
  if (typeof body !== 'string' || !body.trim() || body.length > MAX_BODY_CHARS) {
    return res.status(422).json({ success: false, error: '`body` is required (text up to 500,000 characters)', code: 'VALIDATION' });
  }
  if (contentType && !['html', 'text'].includes(String(contentType).toLowerCase())) {
    return res.status(422).json({ success: false, error: '`contentType` must be "html" or "text"', code: 'VALIDATION' });
  }
  if (conversationId != null && (typeof conversationId !== 'string' || !conversationId.trim() || conversationId.length > MAX_CONVERSATION_ID)) {
    return res.status(422).json({ success: false, error: '`conversationId` must be the text returned by an earlier send', code: 'VALIDATION' });
  }
  if (!['new', 'fail'].includes(onMissingThread)) {
    return res.status(422).json({ success: false, error: '`onMissingThread` must be "new" or "fail"', code: 'VALIDATION' });
  }

  const rawKey = String(req.headers['idempotency-key'] || '').trim().slice(0, 128);
  const idemKey = rawKey ? `${req.serviceUserId}:${rawKey}` : '';
  if (idemKey) {
    const hit = seen.get(idemKey);
    if (hit?.pending) {
      return res.status(409).json({ success: false, error: 'A request with this Idempotency-Key is still being processed', code: 'IN_PROGRESS' });
    }
    if (hit && hit.expires > Date.now()) {
      res.set('Idempotent-Replay', 'true');
      return res.status(hit.status).json(hit.body);
    }
    remember(idemKey, { pending: true });
  }

  const reply = (status, payload) => {
    if (idemKey) {
      if (status === 202) remember(idemKey, { status, body: payload, expires: Date.now() + IDEMPOTENCY_TTL_MS });
      else seen.delete(idemKey);
    }
    return res.status(status).json(payload);
  };

  try {
    const mailbox = String(from).trim().toLowerCase();
    const token = await getToken(req.serviceUserId, mailbox, 'outlook');
    if (!token) {
      return reply(404, { success: false, error: 'No connected Outlook mailbox for this user and address', code: 'MAILBOX_NOT_CONNECTED' });
    }

    const message = { to: toN.list, cc: ccN.list, bcc: bccN.list, subject: typeof subject === 'string' ? subject : '', body, contentType };

    // Continue the conversation when asked and when it can be found in this mailbox.
    const replyTo = conversationId ? await latestMessageInConversation(token, conversationId.trim()) : null;
    if (conversationId && !replyTo && onMissingThread === 'fail') {
      return reply(409, { success: false, error: 'The conversation was not found in this mailbox; nothing was sent', code: 'THREAD_NOT_FOUND' });
    }

    const sent = replyTo ? await replyInConversation(token, replyTo, message) : await sendMessageWithIds(token, message);
    const threaded = Boolean(replyTo);
    console.log(`[service-send] user=${req.serviceUserId} request=${req.requestId || '-'} ok=true threaded=${threaded}`);
    return reply(202, {
      success: true,
      message: 'Mail accepted for delivery',
      requestId: req.requestId,
      messageId: sent.messageId,
      conversationId: sent.conversationId,
      internetMessageId: sent.internetMessageId,
      threaded,
    });
  } catch (error) {
    console.error(`[service-send] user=${req.serviceUserId} request=${req.requestId || '-'} failed: ${error?.response?.status || error.message}`);
    return reply(502, { success: false, error: 'Mail provider rejected or failed to send', code: 'SEND_FAILED' });
  }
}
