import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const Email = (await import('../../src/models/email.js')).default;
const { buildSearchTerms, queryTokens } = await import('../../src/utils/searchTerms.js');
const { buildSearchQuery } = await import('../../src/controllers/emailSearchController.js');
const { saveOutlookMessages } = await import('../../src/services/sync/folderSync.js');
const { backfillSearchTerms } = await import('../../src/services/maintenance/mailRepair.js');

/** What the database does for an anchored prefix search: every typed word must start one of the mail's terms. */
const matches = (terms, typed) => queryTokens(typed).every((t) => terms.some((term) => term.startsWith(t)));

const mail = { subject: 'Invoice 4471 for Acme', from: 'Prasad Goswami <prasad.goswami@acme.com>', to: 'Me <me@x.com>', cc: '', preview: 'Please find the attached statement' };

describe('search by the start of a word', () => {
  const terms = buildSearchTerms(mail);

  it('finds the mail while the name is still being typed', () => {
    for (const typed of ['pra', 'prasa', 'prasad', 'Prasad', 'prasad gosw', 'gosw prasa', 'inv', 'acme', 'prasad.gos', 'prasad.goswami@acme', 'statem']) {
      assert.equal(matches(terms, typed), true, typed);
    }
  });

  it('does not match the middle of a word or a word that is not there', () => {
    for (const typed of ['asad', 'oswami', 'zzz', 'prasad smith']) assert.equal(matches(terms, typed), false, typed);
  });

  it('ignores accents and case', () => {
    assert.equal(matches(buildSearchTerms({ from: 'José Núñez <jose@x.com>' }), 'JOSE nun'), true);
  });

  it('keeps subject and people ahead of a long preview, and stays bounded', () => {
    const many = buildSearchTerms({ subject: 'First', from: 'a <a@x.com>', preview: Array.from({ length: 5000 }, (_, i) => `word${i}`).join(' ') });
    assert.ok(many.length <= 120);
    assert.ok(many.includes('first') && many.includes('a@x.com'));
  });

  it('builds the search query as one prefix condition per word, escaped, at most six words', () => {
    const q = buildSearchQuery({ userId: 'u1', accountEmails: ['a@x.com'], params: { q: 'x+y one two three four five six seven' } });
    assert.equal(q.$and.length, 6);
    assert.equal(q.$and[0].searchTerms.$regex, '^x\\+y');
    assert.equal(q.$text, undefined);
  });
});

describe('search terms are stored with the mail', () => {
  it('the index and the hidden field exist, and the text index is gone', () => {
    const keys = Email.schema.indexes().map(([k]) => JSON.stringify(k));
    assert.ok(keys.includes('{"userId":1,"searchTerms":1}'));
    assert.equal(keys.some((k) => k.includes('"text"')), false);
    assert.equal(Email.schema.path('searchTerms').options.select, false); // not sent to the browser with every list
  });

  it('every save from a folder list writes the terms', async () => {
    let ops;
    Email.bulkWrite = async (o) => { ops = o; return {}; };
    await saveOutlookMessages({ _id: 'u1' }, 'me@x.com', 'FOLDER', [{ id: 'm1', folder: 'FOLDER', ...mail }]);
    assert.ok(ops[0].updateOne.update.$set.searchTerms.includes('goswami'));
  });

  it('the backfill fills old mail in batches, reading only subject, people and preview', async () => {
    let batches = [[{ _id: 'a', ...mail }, { _id: 'b', ...mail }], []];
    let selected, written = [];
    Email.countDocuments = async () => 2;
    Email.find = () => ({ select: (f) => { selected = f; return { limit: () => ({ lean: async () => batches.shift() }) }; } });
    Email.bulkWrite = async (ops) => { written.push(...ops); return { modifiedCount: ops.length }; };
    assert.deepEqual(await backfillSearchTerms({ apply: false }), { rows: 2, updated: 0 });
    assert.equal(written.length, 0);
    assert.deepEqual(await backfillSearchTerms({ apply: true }), { rows: 2, updated: 2 });
    assert.ok(!selected.includes('content')); // never reads the (large) bodies
    assert.ok(written[0].updateOne.update.$set.searchTerms.includes('prasad'));
  });
});
