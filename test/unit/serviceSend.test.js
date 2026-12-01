import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.MAIL_GATEWAY_KEY = 'test-key';
const { authenticateService } = await import('../../src/middleware/serviceAuth.js');
const { sendMail } = await import('../../src/controllers/serviceSendController.js');

const makeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};
const auth = (headers) => {
  const req = { headers }; const res = makeRes(); let next = false;
  authenticateService(req, res, () => { next = true; });
  return { req, res, next };
};

describe('authenticateService', () => {
  it('rejects a missing/wrong key', () => {
    assert.equal(auth({}).res.statusCode, 401);
    assert.equal(auth({ 'x-service-key': 'nope', 'x-worx-user-id': '1' }).res.statusCode, 401);
  });
  it('requires a numeric user id', () => {
    assert.equal(auth({ 'x-service-key': 'test-key' }).res.statusCode, 400);
    assert.equal(auth({ 'x-service-key': 'test-key', 'x-worx-user-id': 'abc' }).res.statusCode, 400);
  });
  it('accepts a valid key and user id', () => {
    const { req, next } = auth({ 'x-service-key': 'test-key', 'x-worx-user-id': '42' });
    assert.equal(next, true);
    assert.equal(req.serviceUserId, 42);
  });
});

describe('sendMail validation', () => {
  const call = async (body) => { const res = makeRes(); await sendMail({ body, serviceUserId: 1 }, res); return res; };
  it('422 on missing from / bad recipients / empty body', async () => {
    assert.equal((await call({ to: 'a@b.com', body: 'x' })).statusCode, 422);
    assert.equal((await call({ from: 'me@x.com', to: 'not-an-email', body: 'x' })).statusCode, 422);
    assert.equal((await call({ from: 'me@x.com', to: 'a@b.com', body: ' ' })).statusCode, 422);
    assert.equal((await call({ from: 'me@x.com', to: 'a@b.com', body: 'x', contentType: 'pdf' })).statusCode, 422);
  });
});

describe('sendMail idempotency', () => {
  it('sends once for a repeated Idempotency-Key, and 404s without a connected mailbox', async () => {
    const Token = (await import('../../src/models/Token.js')).default;
    const axios = (await import('axios')).default;
    const { __clearIdempotencyForTests } = await import('../../src/controllers/serviceSendController.js');
    __clearIdempotencyForTests();

    let posts = 0;
    // A send is now: create the draft, then send it. Count the sends.
    axios.post = async (url) => {
      if (String(url).endsWith('/send')) { posts += 1; return {}; }
      return { data: { id: `draft${posts}`, conversationId: 'conv1', internetMessageId: '<id@x>' } };
    };
    Token.findOne = async () => ({ access_token: 'a', refresh_token: 'r', expires_in: 3600, timestamp: Date.now() });

    const call = async (headers = {}) => {
      const res = makeRes();
      res.set = () => res;
      await sendMail({ body: { from: 'me@x.com', to: 'a@b.com', body: 'hi' }, headers, serviceUserId: 5 }, res);
      return res;
    };
    assert.equal((await call({ 'idempotency-key': 'k1' })).statusCode, 202);
    assert.equal((await call({ 'idempotency-key': 'k1' })).statusCode, 202); // replayed
    assert.equal(posts, 1);
    await call({ 'idempotency-key': 'k2' });
    assert.equal(posts, 2);

    (await import('../../src/utils/tokenManager.js')).clearTokenCache(); // getToken keeps tokens in memory
    Token.findOne = async () => null;
    assert.equal((await call()).statusCode, 404);
  });
});
