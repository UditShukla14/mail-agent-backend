import crypto from 'crypto';

/**
 * Service-to-service auth for the worXstream main backend (Laravel).
 * Requires `X-Service-Key` to match MAIL_GATEWAY_KEY (constant-time compare) and trusts
 * `X-Worx-User-Id` (a verified user id set by the gateway) as the acting user.
 * If MAIL_GATEWAY_KEY is unset the endpoint is disabled (503), never open.
 */
const safeEqual = (a, b) => {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
};

export const authenticateService = (req, res, next) => {
  const expected = (process.env.MAIL_GATEWAY_KEY || '').trim();
  if (!expected) {
    return res.status(503).json({ success: false, error: 'Service API not configured', code: 'SERVICE_API_DISABLED' });
  }
  const key = req.headers['x-service-key'];
  if (!key || !safeEqual(key, expected)) {
    return res.status(401).json({ success: false, error: 'Invalid service key', code: 'SERVICE_KEY_INVALID' });
  }
  const userId = Number(req.headers['x-worx-user-id']);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return res.status(400).json({ success: false, error: 'X-Worx-User-Id header required', code: 'USER_ID_MISSING' });
  }
  req.serviceUserId = userId;
  req.requestId = String(req.headers['x-request-id'] || '').slice(0, 64) || undefined;
  next();
};
