import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { rateLimit } from '../../src/middleware/rateLimit.js';

const call = (mw, req) => {
  const res = { code: 200, headers: {} };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  res.status = (c) => { res.code = c; return res; };
  res.json = () => res;
  let passed = false;
  mw(req, res, () => { passed = true; });
  return { res, passed };
};

describe('rateLimit', () => {
  it('blocks after max per window, per user, and resets', () => {
    let t = 0;
    const mw = rateLimit({ name: 't', max: 2, windowMs: 1000, now: () => t });
    assert.equal(call(mw, { user: { id: 1 } }).passed, true);
    assert.equal(call(mw, { user: { id: 1 } }).passed, true);
    const blocked = call(mw, { user: { id: 1 } });
    assert.equal(blocked.passed, false);
    assert.equal(blocked.res.code, 429);
    assert.ok(blocked.res.headers['Retry-After']);
    assert.equal(call(mw, { user: { id: 2 } }).passed, true); // another user is unaffected
    t = 1001;
    assert.equal(call(mw, { user: { id: 1 } }).passed, true);
  });
});
