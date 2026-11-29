import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const Email = (await import('../../src/models/email.js')).default;
const SyncState = (await import('../../src/models/SyncState.js')).default;
const CalendarEvent = (await import('../../src/models/CalendarEvent.js')).default;
const { stateStore } = await import('../../src/services/sync/syncJobs.js');

const indexKeys = (model) => model.schema.indexes().map(([key, opts]) => JSON.stringify(key) + (opts?.unique ? ' unique' : ''));

describe('mail indexes', () => {
  it('has the thread index with mailbox and time, and the restart re-queue index', () => {
    const keys = indexKeys(Email);
    assert.ok(keys.includes('{"userId":1,"email":1,"conversationId":1,"timestamp":-1}'));
    assert.ok(keys.includes('{"isProcessed":1,"timestamp":-1}'));
    assert.ok(keys.includes('{"userId":1,"email":1,"id":1} unique'));
  });

  it('no longer has the two replaced indexes', () => {
    const keys = indexKeys(Email);
    assert.equal(keys.includes('{"userId":1,"conversationId":1}'), false);
    assert.equal(keys.includes('{"userId":1,"isProcessed":1}'), false);
  });
});

describe('mail schema tidy-ups', () => {
  const base = { id: 'm1', userId: '65f0c0c0c0c0c0c0c0c0c0c0', from: 'a <a@x.com>', timestamp: new Date(), folder: 'F' };

  it('lowercases the mailbox address', () => {
    assert.equal(new Email({ ...base, email: ' Me@X.com ' }).email, 'me@x.com');
  });

  it('a mail that was never analysed carries no empty aiMeta', () => {
    const plain = new Email({ ...base, email: 'me@x.com' }).toObject();
    assert.equal(plain.aiMeta, undefined);
  });
});

describe('two users on one mailbox do not share delta-sync state or calendar ids', () => {
  it('sync state is keyed by user, mailbox and folder', async () => {
    const calls = [];
    SyncState.findOne = (f) => { calls.push(['load', f]); return { lean: async () => null }; };
    SyncState.updateOne = async (f, u, o) => { calls.push(['save', f, o]); return {}; };
    SyncState.deleteOne = async (f) => { calls.push(['clear', f]); return {}; };
    SyncState.deleteMany = async (f) => { calls.push(['clearAll', f]); return {}; };

    const store = stateStore('u1', 'sales@x.com');
    await store.load('F1'); await store.save('F1', 'link', null); await store.clear('F1'); await store.clearAll();
    for (const [name, filter] of calls) assert.equal(filter.userId, 'u1', `${name} must be scoped to the user`);
    assert.equal(calls.find(([n]) => n === 'save')[2].upsert, true);
  });

  it('sync state and calendar events are unique per user, not per address or event id alone', () => {
    assert.ok(indexKeys(SyncState).includes('{"userId":1,"email":1,"folderId":1} unique'));
    assert.equal(indexKeys(SyncState).includes('{"email":1,"folderId":1} unique'), false);
    assert.ok(indexKeys(CalendarEvent).includes('{"worxstreamUserId":1,"emailAccount":1,"eventId":1} unique'));
    assert.notEqual(CalendarEvent.schema.path('eventId').options.unique, true);
  });
});
