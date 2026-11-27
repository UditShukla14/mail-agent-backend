import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const axios = (await import('axios')).default;
const Token = (await import('../../src/models/Token.js')).default;
const User = (await import('../../src/models/User.js')).default;
const EmailAccount = (await import('../../src/models/EmailAccount.js')).default;
const { refreshStoredToken, saveToken } = await import('../../src/utils/tokenManager.js');

describe('a revoked refresh token is not retried', () => {
  it('asks the provider once, skips repeats, and tries again after the owner reconnects', async () => {
    let posts = 0;
    let mode = 'invalid';
    axios.post = async () => {
      posts += 1;
      if (mode === 'invalid') throw Object.assign(new Error('x'), { response: { status: 400, data: { error: 'invalid_grant' } } });
      return { data: { access_token: 'n', refresh_token: 'r2', expires_in: 3600 } };
    };
    const stale = { refresh_token: 'r', access_token: 'a', expires_in: 0, timestamp: 0, save: async () => {} };
    Token.findOne = async () => stale;
    Token.findOneAndUpdate = async () => ({});
    User.findOne = async () => ({ _id: 'u1' });
    EmailAccount.updateOne = async () => ({});
    EmailAccount.findOneAndUpdate = async () => ({});

    assert.equal((await refreshStoredToken(1, 'me@x.com', 'outlook')).invalid, true);
    assert.equal((await refreshStoredToken(1, 'me@x.com', 'outlook')).invalid, true); // skipped
    assert.equal((await refreshStoredToken(1, 'me@x.com', 'outlook')).invalid, true); // skipped
    assert.equal(posts, 1);

    // Reconnect: saveToken stores a fresh token; the next refresh is allowed to ask the provider again.
    Token.findOne = async () => ({ ...stale, expires_in: 3600, timestamp: Date.now() });
    assert.equal(await saveToken(1, 'me@x.com', { access_token: 'a2', refresh_token: 'r3', expires_in: 3600 }, 'outlook'), true);
    Token.findOne = async () => stale;
    mode = 'ok';
    assert.equal((await refreshStoredToken(1, 'me@x.com', 'outlook')).ok, true);
    assert.equal(posts, 2);
  });
});
