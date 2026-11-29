import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const Email = (await import('../../src/models/email.js')).default;
const EmailAccount = (await import('../../src/models/EmailAccount.js')).default;
const User = (await import('../../src/models/User.js')).default;
const Token = (await import('../../src/models/Token.js')).default;
const SyncJob = (await import('../../src/models/SyncJob.js')).default;
const SyncState = (await import('../../src/models/SyncState.js')).default;
const CalendarEvent = (await import('../../src/models/CalendarEvent.js')).default;
const { findDeadMailboxes, removeMailbox } = await import('../../src/services/maintenance/mailboxCleanup.js');

const lean = (rows) => ({ select: () => ({ lean: async () => rows }) });

describe('findDeadMailboxes', () => {
  it('lists expired, unlinked and user-deleted mailboxes, and leaves healthy ones out', async () => {
    EmailAccount.find = () => lean([
      { userId: 'u1', email: 'ok@x.com', isExpired: false },
      { userId: 'u1', email: 'exp@x.com', isExpired: true },
      { userId: 'u2', email: 'shared@x.com', isExpired: false },
      { userId: 'u1', email: 'gone@x.com', isExpired: false }, // no token: it was unlinked
    ]);
    Email.aggregate = async () => [{ _id: { userId: 'u9', email: 'ghost@x.com' } }, { _id: { userId: 'u2', email: 'old@x.com' } }, { _id: { userId: 'u1', email: 'ok@x.com' } }];
    User.find = () => lean([{ _id: 'u1', worxstreamUserId: 1 }, { _id: 'u2', worxstreamUserId: 2 }]);
    Token.find = () => lean([{ worxstreamUserId: 1, email: 'ok@x.com' }, { worxstreamUserId: 1, email: 'exp@x.com' }, { worxstreamUserId: 2, email: 'shared@x.com' }]);
    SyncJob.find = () => lean([{ worxstreamUserId: 1, email: 'exp@x.com' }]);
    Email.countDocuments = async () => 5;
    CalendarEvent.countDocuments = async () => 2;

    const found = await findDeadMailboxes();
    assert.deepEqual(found.map((f) => [f.reason, f.email]), [
      ['expired', 'exp@x.com'],
      ['unlinked', 'gone@x.com'],
      ['unlinked', 'old@x.com'],
      ['user-deleted', 'ghost@x.com'],
    ]);
    assert.equal(found[0].syncRunning, true); // a running sync is flagged so the script skips it
    assert.equal(found[3].worxstreamUserId, null);
  });
});

describe('removeMailbox', () => {
  const stubDeletes = () => {
    const calls = [];
    const del = (name) => async (filter) => { calls.push([name, filter]); return { deletedCount: 1 }; };
    Email.deleteMany = del('mails');
    CalendarEvent.deleteMany = del('events');
    SyncJob.deleteMany = del('syncJob');
    Token.deleteMany = del('token');
    EmailAccount.deleteMany = del('account');
    SyncState.deleteMany = del('syncState');
    return calls;
  };

  it('deletes only this user’s data, and the delta state only when nobody else has the address', async () => {
    const calls = stubDeletes();
    EmailAccount.countDocuments = async () => 1; // another user still has the address
    await removeMailbox({ userId: 'u1', email: 'shared@x.com', worxstreamUserId: 1 });
    assert.deepEqual(calls.find(([n]) => n === 'mails')[1], { userId: 'u1', email: 'shared@x.com' });
    assert.deepEqual(calls.find(([n]) => n === 'token')[1], { worxstreamUserId: 1, email: 'shared@x.com', provider: 'outlook' });
    assert.equal(calls.some(([n]) => n === 'syncState'), false);

    calls.length = 0;
    EmailAccount.countDocuments = async () => 0;
    await removeMailbox({ userId: 'u1', email: 'solo@x.com', worxstreamUserId: 1 });
    assert.deepEqual(calls.find(([n]) => n === 'syncState')[1], { email: 'solo@x.com' });
  });

  it('a deleted user’s mailbox only loses mail and the account record', async () => {
    const calls = stubDeletes();
    EmailAccount.countDocuments = async () => 0;
    await removeMailbox({ userId: 'u9', email: 'ghost@x.com', worxstreamUserId: null });
    assert.deepEqual(calls.map(([n]) => n).sort(), ['account', 'mails', 'syncState']);
  });
});
