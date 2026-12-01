import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'production';
const axios = (await import('axios')).default;
const Token = (await import('../../src/models/Token.js')).default;
const { sendMail, __clearIdempotencyForTests } = await import('../../src/controllers/serviceSendController.js');
const { insertAboveQuote } = await import('../../src/services/outlook/outlookService.js');
const { clearTokenCache } = await import('../../src/utils/tokenManager.js');

/**
 * A fake Outlook: records every call, answers the ones threading needs.
 *   conversation: the messages Outlook holds for the conversation id the caller passes
 *   failSend:     make the final "send" call fail
 */
const run = async (body, { conversation = [], failSend = false } = {}) => {
  clearTokenCache();
  __clearIdempotencyForTests();
  Token.findOne = async () => ({ access_token: 'a', refresh_token: 'r', expires_in: 3600, timestamp: Date.now() });
  const calls = [];
  axios.get = async (url, config) => { calls.push(['GET', url, config?.params]); return { data: { value: conversation } }; };
  axios.post = async (url, data) => {
    calls.push(['POST', url, data]);
    if (String(url).endsWith('/send')) {
      if (failSend) throw Object.assign(new Error('boom'), { response: { status: 500 } });
      return {};
    }
    if (String(url).endsWith('/createReply')) {
      return { data: { id: 'replyDraft', conversationId: 'conv1', internetMessageId: '<reply@x>', body: { contentType: 'html', content: '<html><body><p>QUOTED HISTORY</p></body></html>' } } };
    }
    return { data: { id: 'newDraft', conversationId: 'convNew', internetMessageId: '<new@x>' } };
  };
  axios.patch = async (url, data) => { calls.push(['PATCH', url, data]); return {}; };
  axios.delete = async (url) => { calls.push(['DELETE', url]); return {}; };

  const res = { statusCode: 200, headers: {} };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  await sendMail({ body: { from: 'me@x.com', to: 'customer@acme.com', body: '<p>Delivery instructions</p>', subject: 'Ignored on a reply', ...body }, headers: {}, serviceUserId: 5 }, res);
  return { res, calls };
};
const sends = (calls) => calls.filter(([m, u]) => m === 'POST' && String(u).endsWith('/send'));

describe('first send returns the ids Laravel needs', () => {
  it('creates the draft with the recipients and body, sends it, and answers with its ids', async () => {
    const { res, calls } = await run({ cc: ['boss@x.com'], subject: 'Order #1234' });
    assert.equal(res.statusCode, 202);
    const create = calls.find(([m, u]) => m === 'POST' && String(u).endsWith('/me/messages'));
    assert.equal(create[2].subject, 'Order #1234');
    assert.deepEqual(create[2].toRecipients, [{ emailAddress: { address: 'customer@acme.com' } }]);
    assert.deepEqual(create[2].ccRecipients, [{ emailAddress: { address: 'boss@x.com' } }]);
    assert.equal(sends(calls).length, 1);
    assert.deepEqual([res.body.messageId, res.body.conversationId, res.body.threaded], ['newDraft', 'convNew', false]);
  });

  it('removes the draft when the send fails, and answers 502', async () => {
    const { res, calls } = await run({}, { failSend: true });
    assert.equal(res.statusCode, 502);
    assert.ok(calls.some(([m, u]) => m === 'DELETE' && String(u).endsWith('/newDraft')));
  });
});

describe('a later send with the conversationId joins the thread', () => {
  const conversation = [
    { id: 'first', receivedDateTime: '2026-11-01T10:00:00Z', isDraft: false },
    { id: 'customersReply', receivedDateTime: '2026-11-02T09:00:00Z', isDraft: false },
    { id: 'someDraft', receivedDateTime: '2026-11-03T09:00:00Z', isDraft: true },
  ];

  it('replies to the NEWEST real message, with our text above the quoted history and the recipients we gave', async () => {
    const { res, calls } = await run({ conversationId: 'conv1', cc: 'boss@x.com' }, { conversation });
    assert.equal(res.statusCode, 202);
    assert.ok(calls.some(([m, u]) => m === 'POST' && String(u).includes('/customersReply/createReply')));
    const patch = calls.find(([m]) => m === 'PATCH');
    assert.ok(patch[2].body.content.indexOf('Delivery instructions') < patch[2].body.content.indexOf('QUOTED HISTORY'));
    assert.deepEqual(patch[2].toRecipients, [{ emailAddress: { address: 'customer@acme.com' } }]); // not copied from the message answered
    assert.deepEqual(patch[2].ccRecipients, [{ emailAddress: { address: 'boss@x.com' } }]);
    assert.equal(patch[2].subject, undefined); // the thread keeps its subject
    assert.equal(sends(calls).length, 1);
    assert.deepEqual([res.body.conversationId, res.body.threaded], ['conv1', true]);
  });

  it('wraps plain text safely before putting it above the quote', async () => {
    const { calls } = await run({ conversationId: 'conv1', body: 'Hello <b>there</b>', contentType: 'text' }, { conversation });
    const html = calls.find(([m]) => m === 'PATCH')[2].body.content;
    assert.ok(html.includes('Hello &lt;b&gt;there&lt;/b&gt;'));
    assert.ok(!html.includes('<b>there</b>'));
  });

  it('removes the reply draft when sending it fails', async () => {
    const { res, calls } = await run({ conversationId: 'conv1' }, { conversation, failSend: true });
    assert.equal(res.statusCode, 502);
    assert.ok(calls.some(([m, u]) => m === 'DELETE' && String(u).endsWith('/replyDraft')));
  });
});

describe('a conversation that cannot be found', () => {
  it('starts a new thread by default and says so (threaded false, a new conversationId)', async () => {
    const { res, calls } = await run({ conversationId: 'gone' }, { conversation: [] });
    assert.equal(res.statusCode, 202);
    assert.deepEqual([res.body.threaded, res.body.conversationId], [false, 'convNew']);
    assert.equal(sends(calls).length, 1);
  });

  it('with onMissingThread "fail" sends nothing and answers 409 THREAD_NOT_FOUND', async () => {
    const { res, calls } = await run({ conversationId: 'gone', onMissingThread: 'fail' }, { conversation: [] });
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'THREAD_NOT_FOUND');
    assert.equal(sends(calls).length, 0);
  });
});

describe('input checks and the quote helper', () => {
  it('rejects a bad conversationId or onMissingThread', async () => {
    assert.equal((await run({ conversationId: 42 })).res.statusCode, 422);
    assert.equal((await run({ conversationId: '' })).res.statusCode, 422);
    assert.equal((await run({ conversationId: 'c', onMissingThread: 'maybe' })).res.statusCode, 422);
  });

  it('puts our text inside the quoted draft’s body, or in front when it has none', () => {
    assert.equal(insertAboveQuote('<html><body class="x"><p>old</p></body></html>', '<p>new</p>'), '<html><body class="x"><p>new</p><br><p>old</p></body></html>');
    assert.equal(insertAboveQuote('<p>old</p>', '<p>new</p>'), '<p>new</p><br><p>old</p>');
  });
});
