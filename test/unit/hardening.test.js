import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.TOKEN_ENCRYPTION_KEY = 'k'.repeat(40);
process.env.MAIL_GATEWAY_KEY = 'gw';

const axios = (await import('axios')).default;
const { encryptSecret, decryptSecret, isEncrypted } = await import('../../src/utils/secretBox.js');
const { escapeRegex } = await import('../../src/utils/regex.js');
const Token = (await import('../../src/models/Token.js')).default;
const User = (await import('../../src/models/User.js')).default;
const Email = (await import('../../src/models/email.js')).default;
const EmailAccount = (await import('../../src/models/EmailAccount.js')).default;
const { refreshStoredToken } = await import('../../src/utils/tokenManager.js');
const { saveOutlookMessages } = await import('../../src/services/sync/folderSync.js');
const { applyMessageChange } = await import('../../src/services/outlook/messageChanges.js');
const enrichmentQueue = (await import('../../src/services/ai/enrichmentQueueService.js')).default;
const { createApp } = await import('../../src/app.js');

describe('token encryption', () => {
  it('round-trips, never double-encrypts, and reads legacy plain text', () => {
    const enc = encryptSecret('secret-token');
    assert.ok(isEncrypted(enc));
    assert.notEqual(enc, 'secret-token');
    assert.equal(encryptSecret(enc), enc);
    assert.equal(decryptSecret(enc), 'secret-token');
    assert.equal(decryptSecret('legacy-plain'), 'legacy-plain');
  });

  it('a tampered value does not decrypt', () => {
    const enc = encryptSecret('secret-token');
    assert.throws(() => decryptSecret(enc.slice(0, -4) + 'AAAA'));
  });

  it('the Token model stores ciphertext and reads plain text', () => {
    const doc = new Token({ worxstreamUserId: 1, email: 'a@b.com', provider: 'outlook', access_token: 'AT', refresh_token: 'RT', expires_in: 3600, timestamp: 1 });
    const raw = doc.toObject({ getters: false });
    assert.ok(isEncrypted(raw.access_token) && isEncrypted(raw.refresh_token));
    assert.equal(doc.access_token, 'AT');
    assert.equal(doc.refresh_token, 'RT');
  });
});

describe('refreshStoredToken', () => {
  const setup = ({ post }) => {
    const marks = [];
    let saves = 0;
    Token.findOne = async () => ({ refresh_token: 'r', access_token: 'a', expires_in: 0, timestamp: 0, save: async () => { saves += 1; } });
    User.findOne = async () => ({ _id: 'u1' });
    EmailAccount.updateOne = async (f, u) => { marks.push([f, u.$set.isExpired]); return {}; };
    axios.post = post;
    return { marks, saves: () => saves };
  };

  it('shares ONE refresh between concurrent callers', async () => {
    let posts = 0;
    setup({ post: async () => { posts += 1; await new Promise((r) => setTimeout(r, 20)); return { data: { access_token: 'n', refresh_token: 'r2', expires_in: 3600 } }; } });
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => refreshStoredToken(7, 'me@x.com', 'outlook')));
    assert.equal(posts, 1);
    assert.deepEqual([a.ok, b.ok, c.ok], [true, true, true]);
    assert.equal(a.token, 'n');
  });

  it('marks the account expired only on invalid_grant, scoped to the user, and clears the mark on success', async () => {
    const s1 = setup({ post: async () => { throw Object.assign(new Error('x'), { response: { status: 400, data: { error: 'invalid_grant' } } }); } });
    const dead = await refreshStoredToken(8, 'me@x.com', 'outlook');
    assert.deepEqual([dead.ok, dead.invalid], [false, true]);
    assert.deepEqual(s1.marks, [[{ userId: 'u1', email: 'me@x.com' }, true]]);

    const s2 = setup({ post: async () => { throw new Error('socket hang up'); } });
    const blip = await refreshStoredToken(9, 'me@x.com', 'outlook');
    assert.deepEqual([blip.ok, !!blip.invalid], [false, false]);
    assert.deepEqual(s2.marks, []); // a network blip says nothing about the account

    const s3 = setup({ post: async () => ({ data: { access_token: 'n', refresh_token: 'r', expires_in: 3600 } }) });
    await refreshStoredToken(10, 'me@x.com', 'outlook');
    assert.deepEqual(s3.marks, [[{ userId: 'u1', email: 'me@x.com' }, false]]);
  });
});

describe('user text is never a pattern', () => {
  it('escapeRegex matches literally', () => {
    assert.equal(new RegExp(escapeRegex('john.doe@x.com'), 'i').test('johnXdoe@x.com'), false);
    assert.equal(new RegExp(escapeRegex('john.doe@x.com'), 'i').test('John.Doe@x.com'), true);
    assert.doesNotThrow(() => new RegExp(escapeRegex('(a+)+$[')));
  });
});

describe('mail queries stay inside one user', () => {
  it('saveOutlookMessages filters by user', async () => {
    let ops;
    Email.bulkWrite = async (o) => { ops = o; return { upsertedCount: 1, modifiedCount: 0 }; };
    await saveOutlookMessages({ _id: 'u1' }, 'me@x.com', 'AAMkAD-real-folder-id', [{ id: 'm1' }]);
    assert.equal(ops[0].updateOne.filter.userId, 'u1');
  });

  it('webhook changes only touch the account owner’s copy', async () => {
    const filters = [];
    Email.deleteOne = async (f) => { filters.push(f); return { deletedCount: 1 }; };
    await applyMessageChange({ account: { userId: 'u1', email: 'me@x.com' }, changeType: 'deleted', messageId: 'm1', deps: { getMeta: async () => null, notify() {} } });
    assert.equal(filters[0].userId, 'u1');
  });
});

describe('requeueRecent', () => {
  it('re-queues only recent Inbox mail of connected accounts', async () => {
    const mail = [
      { id: 'a', userId: 'u1', email: 'me@x.com', folder: 'INBOX' },
      { id: 'b', userId: 'u1', email: 'me@x.com', folder: 'SENT' },
    ];
    Email.find = () => ({ sort: () => ({ limit: async () => mail }) });
    EmailAccount.find = () => ({ select: () => ({ lean: async () => [{ userId: 'u1', email: 'me@x.com', outlookInboxFolderId: 'INBOX' }] }) });
    let queued;
    enrichmentQueue.addToQueue = async (m) => { queued = m; };
    assert.equal(await enrichmentQueue.requeueRecent(), 1);
    assert.deepEqual(queued.map((m) => m.id), ['a']);
  });
});

describe('HTTP hardening', () => {
  it('sets safe headers, hides the framework, and answers errors as JSON', async () => {
    const server = createApp().listen(0);
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const home = await fetch(`${base}/`);
      assert.equal(home.headers.get('x-powered-by'), null);
      assert.equal(home.headers.get('x-content-type-options'), 'nosniff');

      const noKey = await fetch(`${base}/service/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(noKey.status, 401);

      const badJson = await fetch(`${base}/service/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' });
      assert.equal(badJson.status, 400);
      assert.deepEqual(await badJson.json(), { success: false, error: 'Bad request' });
    } finally {
      server.close();
    }
  });
});
