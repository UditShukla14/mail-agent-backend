import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'production';
const axios = (await import('axios')).default;
const Email = (await import('../../src/models/email.js')).default;
const User = (await import('../../src/models/User.js')).default;
const EmailAccount = (await import('../../src/models/EmailAccount.js')).default;
const Token = (await import('../../src/models/Token.js')).default;
const { importMessage } = await import('../../src/controllers/emailSearchController.js');
const { clearTokenCache } = await import('../../src/utils/tokenManager.js');

const graphMessage = (id) => ({
  id, subject: `Subject ${id}`, from: { emailAddress: { name: 'Prasad', address: 'prasad@acme.com' } }, toRecipients: [],
  body: { contentType: 'html', content: `<p>Body ${id}</p>` }, bodyPreview: `Body ${id}`, receivedDateTime: '2024-11-01T10:00:00Z',
  isRead: true, importance: 'normal', flag: {}, conversationId: 'conv1', hasAttachments: false, parentFolderId: 'FOLDER1',
});

const run = async (body, { mailboxes = ['me@x.com'], token = true, missing = false } = {}) => {
  clearTokenCache(); // getToken keeps tokens in memory between calls
  User.findOne = async () => ({ _id: 'u1', worxstreamUserId: 7 });
  EmailAccount.find = async () => mailboxes.map((email) => ({ email }));
  Token.findOne = async () => (token ? { access_token: 'a', refresh_token: 'r', expires_in: 3600, timestamp: Date.now() } : null);
  const writes = [];
  axios.get = async (url) => {
    if (/\/me\/messages\/[^/?]+$/.test(url)) {
      if (missing) throw Object.assign(new Error('x'), { response: { status: 404 } });
      return { data: graphMessage('m1') };
    }
    return { data: { value: [graphMessage('m1'), graphMessage('m2')] } };
  };
  Email.bulkWrite = async (ops) => { writes.push(...ops); return { upsertedCount: ops.length, modifiedCount: 0 }; };
  Email.findOne = () => ({ select: () => ({ lean: async () => ({ _id: '65f0c0c0c0c0c0c0c0c0c0c0', id: 'm1', email: 'me@x.com', folder: 'FOLDER1', from: 'Prasad <prasad@acme.com>', subject: 'Subject m1', timestamp: new Date('2024-11-01'), preview: 'Body m1' }) }) });
  const res = { code: 200 };
  res.status = (c) => { res.code = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  await importMessage({ user: { id: 7 }, body }, res);
  return { res, writes };
};

describe('importMessage: bring one unsynced message and its thread into the saved copy', () => {
  it('saves the message and its thread for this user, once each, without touching the analysis', async () => {
    const { res, writes } = await run({ email: 'me@x.com', messageId: 'm1' });
    assert.equal(res.code, 200);
    assert.deepEqual(writes.map((o) => o.updateOne.filter.id).sort(), ['m1', 'm2']);
    for (const op of writes) {
      assert.equal(op.updateOne.filter.userId, 'u1');
      assert.equal(op.updateOne.filter.email, 'me@x.com');
      assert.equal(op.updateOne.update.$set.folder, 'FOLDER1'); // the real folder id
      assert.equal('aiMeta' in op.updateOne.update.$set, false);
      assert.ok(op.updateOne.update.$set.searchTerms.includes('prasad')); // searchable at once
    }
    assert.equal(res.body.data.message.ref, '65f0c0c0c0c0c0c0c0c0c0c0');
    assert.equal(res.body.data.threadCount, 2);
  });

  it('refuses a mailbox the user does not own, a missing token, a message Outlook does not have, and bad input', async () => {
    assert.equal((await run({ email: 'other@x.com', messageId: 'm1' })).res.code, 404);
    assert.equal((await run({ email: 'me@x.com', messageId: 'm1' }, { token: false })).res.code, 409);
    assert.equal((await run({ email: 'me@x.com', messageId: 'm1' }, { missing: true })).res.code, 404);
    assert.equal((await run({ email: 'me@x.com' })).res.code, 400);
    assert.equal((await run({})).res.code, 400);
  });
});
