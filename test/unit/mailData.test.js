import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const axios = (await import('axios')).default;
const Email = (await import('../../src/models/email.js')).default;
const EmailAccount = (await import('../../src/models/EmailAccount.js')).default;
const User = (await import('../../src/models/User.js')).default;
const Token = (await import('../../src/models/Token.js')).default;
const { saveOutlookMessages, resolveFolderId, isFolderAlias } = await import('../../src/services/sync/folderSync.js');
const { applyMessageChange } = await import('../../src/services/outlook/messageChanges.js');
const emailService = (await import('../../src/services/emailService.js')).default;
const { repairFolderAliases, repairProcessedFlags, analysedButFlaggedFilter, backfillThreadIds } = await import('../../src/services/maintenance/mailRepair.js');

const lean = (value) => ({ select: () => ({ lean: async () => value }), lean: async () => value });
const REAL = 'AAMkADreal-inbox-folder-id';

describe('finding 1: mail is stored under its real folder id', () => {
  it('prefers the folder Outlook reported over the name the caller asked with', async () => {
    let ops;
    Email.bulkWrite = async (o) => { ops = o; return {}; };
    await saveOutlookMessages({ _id: 'u1' }, 'me@x.com', 'Inbox', [{ id: 'm1', folder: REAL }]);
    assert.equal(ops[0].updateOne.update.$set.folder, REAL);
  });

  it('never stores a name such as Inbox/inbox as the folder', async () => {
    let called = false;
    Email.bulkWrite = async () => { called = true; return {}; };
    assert.equal(await saveOutlookMessages({ _id: 'u1' }, 'me@x.com', 'inbox', [{ id: 'm1' }, { id: 'm2', folder: 'Inbox' }]), 0);
    assert.equal(called, false);
    assert.equal(isFolderAlias('SentItems'), true);
    assert.equal(isFolderAlias(REAL), false);
  });

  it('turns the name Inbox into the mailbox’s real inbox id, and leaves real ids alone', async () => {
    EmailAccount.findOne = () => lean({ outlookInboxFolderId: REAL });
    assert.equal(await resolveFolderId({ _id: 'u1' }, 'me@x.com', 'Inbox', 'token'), REAL);
    assert.equal(await resolveFolderId({ _id: 'u1' }, 'me@x.com', 'AAMkADother', 'token'), 'AAMkADother');
  });

  it('a pushed mail with no known folder is ignored, not filed under "inbox"', async () => {
    let wrote = false;
    Email.exists = async () => false;
    Email.findOneAndUpdate = async () => { wrote = true; return {}; };
    const r = await applyMessageChange({ account: { userId: 'u1', email: 'me@x.com' }, changeType: 'created', messageId: 'm1', deps: { getFull: async () => ({ id: 'm1' }), enqueueEnrichment: async () => {}, notifyNew() {} } });
    assert.equal(r.action, 'ignored');
    assert.equal(wrote, false);
  });

  it('an opened message without a folder is not saved as "unknown"', async () => {
    let created = false;
    Email.create = async () => { created = true; };
    await emailService.saveOpenedMessage('id1', { id: 'm1', from: 'a' }, 'u1', 'me@x.com');
    assert.equal(created, false);
  });

  it('repair: moves Inbox/inbox rows to the account’s inbox id, per user and mailbox, and leaves others alone', async () => {
    Email.aggregate = async () => [{ _id: { userId: 'u1', email: 'a@x.com' }, n: 3 }, { _id: { userId: 'u2', email: 'b@x.com' }, n: 2 }, { _id: { userId: 'gone', email: 'c@x.com' }, n: 4 }];
    User.findById = (id) => lean(id === 'gone' ? null : { worxstreamUserId: 7 });
    Token.findOne = async () => null; // mailbox b has no usable token, so its Inbox id cannot be looked up
    EmailAccount.findOne = (f) => lean(f.email === 'a@x.com' ? { outlookInboxFolderId: REAL } : {});
    const updates = [];
    Email.updateMany = async (f, u) => { updates.push([f, u]); return { modifiedCount: 3 }; };
    const dry = await repairFolderAliases({ apply: false });
    assert.deepEqual([dry.rows, dry.repaired, dry.rowsOfDeletedUsers, dry.mailboxesWithoutInboxId], [9, 3, 4, 1]);
    assert.equal(updates.length, 0); // a dry run changes nothing
    const done = await repairFolderAliases({ apply: true });
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0][0], { userId: 'u1', email: 'a@x.com', folder: { $in: ['Inbox', 'inbox'] } });
    assert.equal(updates[0][1].$set.folder, REAL);
    assert.equal(done.rowsLeft, 2);
  });
});

describe('finding 2: analysed mail is not marked "not processed"', () => {
  it('repair only touches rows that have a summary, an analysis date and no error', async () => {
    assert.equal(analysedButFlaggedFilter.isProcessed, false);
    assert.deepEqual(analysedButFlaggedFilter['aiMeta.error'], { $in: [null, ''] });
    let update;
    Email.countDocuments = async () => 359;
    Email.updateMany = async (f, u) => { update = [f, u]; return { modifiedCount: 359 }; };
    assert.deepEqual(await repairProcessedFlags({ apply: false }), { rows: 359, repaired: 0 });
    assert.equal(update, undefined);
    assert.deepEqual(await repairProcessedFlags({ apply: true }), { rows: 359, repaired: 359 });
    assert.deepEqual(update[1], { $set: { isProcessed: true } });
  });

  it('the old writer that reset isProcessed on every save is gone', () => {
    assert.equal(typeof emailService.getFolderMessages, 'undefined');
  });
});

describe('finding 5: backfill of thread ids', () => {
  it('fills conversationId and hasAttachments from Outlook, counts missing mail, and never deletes', async () => {
    Email.aggregate = async () => [{ _id: { userId: 'u1', email: 'me@x.com' }, n: 3 }];
    User.findById = () => lean({ worxstreamUserId: 7 });
    Token.findOne = async () => ({ access_token: 'a', refresh_token: 'r', expires_in: 3600, timestamp: Date.now() });
    Email.find = () => lean([{ _id: 'r0', id: 'm0' }, { _id: 'r1', id: 'm1' }, { _id: 'r2', id: 'm2' }]);
    let posted, ops, deleted = false;
    axios.post = async (url, body) => {
      posted = body.requests;
      return { data: { responses: [
        { id: '0', status: 200, body: { conversationId: 'c0', hasAttachments: true } },
        { id: '1', status: 404, body: {} },
        { id: '2', status: 200, body: { conversationId: 'c2', hasAttachments: false } },
      ] } };
    };
    Email.bulkWrite = async (o) => { ops = o; return { modifiedCount: o.length }; };
    Email.deleteMany = async () => { deleted = true; };
    Email.deleteOne = async () => { deleted = true; };

    const dry = await backfillThreadIds({ apply: false, pauseMs: 0 });
    assert.deepEqual([dry.rows, dry.updated, posted], [3, 0, undefined]); // a dry run makes no Graph call

    const out = await backfillThreadIds({ apply: true, pauseMs: 0 });
    assert.deepEqual([out.updated, out.notInOutlook, out.failed], [2, 1, 0]);
    assert.ok(posted[0].url.includes('$select=id,conversationId,hasAttachments')); // no bodies requested
    assert.deepEqual(ops.map((o) => o.updateOne.update.$set), [{ conversationId: 'c0', hasAttachments: true }, { conversationId: 'c2', hasAttachments: false }]);
    assert.equal(deleted, false);
  });
});
