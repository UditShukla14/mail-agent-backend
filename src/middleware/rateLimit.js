/**
 * Small fixed-window rate limiter (in memory, per process). Keyed by the signed-in user (or the service-call user),
 * falling back to the IP. Enough to stop a loop or a stuck retry; use a shared store if the service is scaled out.
 *   router.post('/x', rateLimit({ name: 'x', max: 20, windowMs: 60_000 }), handler)
 */
export function rateLimit({ name, max, windowMs = 60_000, now = () => Date.now() }) {
  const hits = new Map(); // key -> { count, resetAt }
  return (req, res, next) => {
    const t = now();
    if (hits.size > 5000) for (const [k, v] of hits) if (v.resetAt <= t) hits.delete(k);
    const id = req.user?.id ?? req.serviceUserId ?? req.ip ?? 'anon';
    const key = `${name}:${id}`;
    let hit = hits.get(key);
    if (!hit || hit.resetAt <= t) {
      hit = { count: 0, resetAt: t + windowMs };
      hits.set(key, hit);
    }
    hit.count += 1;
    if (hit.count > max) {
      res.set('Retry-After', String(Math.ceil((hit.resetAt - t) / 1000)));
      return res.status(429).json({ success: false, error: 'Too many requests, slow down', code: 'RATE_LIMITED' });
    }
    next();
  };
}
