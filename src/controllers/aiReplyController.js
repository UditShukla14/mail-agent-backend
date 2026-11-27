import { AIReplyService } from '../services/ai/aiReplyService.js';
import { ravenBilling } from '../services/billing/ravenBilling.js';
import { companyOf } from '../services/companies.js';
import User from '../models/User.js';

const MAX_TEXT = 20_000; // email bodies and drafts
const MAX_SHORT = 500; // subjects, purposes, extra context

/** Text from the request as a bounded single value: an object or array becomes '' instead of reaching the prompt. */
const text = (value, max = MAX_SHORT) => (typeof value === 'string' ? value.slice(0, max) : '');
/** For values that go inside the system prompt (tone, names): one short line, no markup or quotes that could steer it. */
const line = (value, max, fallback = '') => text(value, max * 2).replace(/[^\p{L}\p{N} .,'’-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max) || fallback;
const words = (value, fallback) => {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) ? Math.min(Math.max(n, 20), 1000) : fallback;
};

/**
 * AI drafting uses the same company credit as Raven: check access first, report the model call afterwards.
 * @returns {Promise<{ meter: object }|null>} null once a response has been sent
 */
async function authorize(req, res) {
  const user = await User.findOne({ worxstreamUserId: Number(req.user.id) });
  const companyId = companyOf(user);
  const access = await ravenBilling.checkAccess(companyId);
  if (!access.allowed) {
    res.status(403).json({ success: false, error: access.message || 'AI drafting is not available for this company.', code: 'NOT_ENTITLED' });
    return null;
  }
  return { meter: { companyId, userId: req.user.id } };
}

/** Shared flow: validate, authorize, run, answer with a fixed error on failure. */
const handle = (build, run, pick) => async (req, res) => {
  try {
    const input = build(req.body || {});
    if (input.error) return res.status(400).json({ success: false, error: input.error });
    const auth = await authorize(req, res);
    if (!auth) return;
    const result = await run({ ...input.value, meter: auth.meter });
    if (!result.success) return res.status(500).json({ success: false, error: result.error });
    res.json({ success: true, ...pick(result), usage: result.usage });
  } catch (error) {
    console.error('Error in AI reply controller:', error.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
};

const common = (b, defaultWords) => ({
  userTone: line(b.userTone, 40, 'professional'),
  additionalContext: text(b.additionalContext),
  maxLength: words(b.maxLength, defaultWords),
  recipientName: line(b.recipientName, 80),
  senderName: line(b.senderName, 80),
});

export const generateReply = handle(
  (b) => {
    const o = b.originalEmail;
    if (!o || typeof o !== 'object') return { error: 'Original email is required' };
    return {
      value: {
        ...common(b, 200),
        replyType: line(b.replyType, 20, 'reply'),
        originalEmail: {
          from: text(o.from, 300), subject: text(o.subject), timestamp: text(String(o.timestamp ?? ''), 40),
          content: text(o.content || o.body, MAX_TEXT),
        },
      },
    };
  },
  (v) => AIReplyService.generateReply(v),
  (r) => ({ reply: r.reply }),
);

export const generateComposeEmail = handle(
  (b) => ({ value: { ...common(b, 300), subject: text(b.subject), recipient: text(b.recipient, 300), purpose: text(b.purpose, 2000) } }),
  (v) => AIReplyService.generateComposeEmail(v),
  (r) => ({ subject: r.subject, body: r.body }),
);

export const improveEmail = handle(
  (b) => {
    const currentContent = text(b.currentContent, MAX_TEXT);
    if (!currentContent) return { error: 'Current content is required' };
    return { value: { ...common(b, 300), currentContent, improvementType: line(b.improvementType, 40, 'general') } };
  },
  (v) => AIReplyService.improveEmail(v),
  (r) => ({ improvedContent: r.improvedContent }),
);
