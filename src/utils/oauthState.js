import crypto from 'crypto';
import { allowedOrigins } from '../config/cors.js';

/**
 * Signed OAuth `state`: `<base64url payload>.<hmac>`. The redirect endpoints are public, so the user id and return URL
 * they act on must come from a state this service signed itself (and not older than TTL), never from the caller.
 * Secret: OAUTH_STATE_SECRET (falls back to CLIENT_SECRET). With no secret, signing throws: fail closed.
 */
const TTL_MS = 10 * 60 * 1000;

const secret = () => {
  const s = process.env.OAUTH_STATE_SECRET || process.env.CLIENT_SECRET || '';
  if (!s) throw new Error('OAUTH_STATE_SECRET is not set');
  return s;
};
const mac = (data) => crypto.createHmac('sha256', secret()).update(data).digest('base64url');

/** Only the web app's own origins may receive the browser back after connecting a mailbox. */
export function isAllowedCallbackUrl(value) {
  try {
    const url = new URL(String(value));
    return (url.protocol === 'https:' || url.protocol === 'http:') && allowedOrigins.includes(url.origin);
  } catch {
    return false;
  }
}

export function signState({ worxstreamUserId, callbackUrl }, now = Date.now()) {
  const body = Buffer.from(JSON.stringify({ u: Number(worxstreamUserId), c: callbackUrl || '', e: now + TTL_MS })).toString('base64url');
  return `${body}.${mac(body)}`;
}

/** @returns {{ worxstreamUserId: number, callbackUrl: string }|null} null when forged, expired or malformed */
export function verifyState(state, now = Date.now()) {
  try {
    const [body, sig, extra] = String(state || '').split('.');
    if (!body || !sig || extra !== undefined) return null;
    const a = Buffer.from(sig);
    const b = Buffer.from(mac(body));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const { u, c, e } = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!Number.isSafeInteger(u) || u <= 0 || !(e > now)) return null;
    if (c && !isAllowedCallbackUrl(c)) return null;
    return { worxstreamUserId: u, callbackUrl: c || '' };
  } catch {
    return null;
  }
}
