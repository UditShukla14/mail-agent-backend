import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.OAUTH_STATE_SECRET = 'test-secret';
const { signState, verifyState, isAllowedCallbackUrl } = await import('../../src/utils/oauthState.js');

describe('OAuth state', () => {
  it('round-trips a signed state', () => {
    const s = signState({ worxstreamUserId: 42, callbackUrl: 'https://app.worxstream.ai/mail' });
    assert.deepEqual(verifyState(s), { worxstreamUserId: 42, callbackUrl: 'https://app.worxstream.ai/mail' });
  });

  it('rejects the old unsigned base64 form and a forged user id', () => {
    const forged = Buffer.from(JSON.stringify({ worxstreamUserId: 1, callbackUrl: '' })).toString('base64');
    assert.equal(verifyState(forged), null);
    const [body, sig] = signState({ worxstreamUserId: 42 }).split('.');
    const swapped = Buffer.from(JSON.stringify({ u: 1, c: '', e: Date.now() + 60000 })).toString('base64url');
    assert.equal(verifyState(`${swapped}.${sig}`), null);
    assert.equal(verifyState(`${body}.${sig}x`), null);
  });

  it('rejects an expired state', () => {
    const s = signState({ worxstreamUserId: 42 }, Date.now() - 11 * 60 * 1000);
    assert.equal(verifyState(s), null);
  });

  it('only allows the web app origins as return URL', () => {
    assert.equal(isAllowedCallbackUrl('https://app.worxstream.ai/connected'), true);
    assert.equal(isAllowedCallbackUrl('https://evil.example.com/'), false);
    assert.equal(isAllowedCallbackUrl('https://app.worxstream.ai.evil.com/'), false);
    assert.equal(isAllowedCallbackUrl('javascript:alert(1)'), false);
    assert.equal(verifyState(signState({ worxstreamUserId: 42, callbackUrl: 'https://evil.example.com/' })), null);
  });
});
