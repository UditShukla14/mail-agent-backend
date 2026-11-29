import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'production';
const { isAnalysed } = await import('../../src/services/ai/analysedState.js');
const emailEnrichment = (await import('../../src/services/ai/emailEnrichment.js')).default;

const done = { summary: 'S', enrichedAt: '2026-11-01T00:00:00Z', error: null };

describe('analysed mail is not analysed again', () => {
  it('isAnalysed needs a summary, a time, and no error — and ignores the isProcessed flag', () => {
    assert.equal(isAnalysed({ aiMeta: done, isProcessed: false }), true);
    assert.equal(isAnalysed({ aiMeta: { ...done, error: 'Raven refused' } }), false);
    assert.equal(isAnalysed({ aiMeta: { ...done, summary: '' } }), false);
    assert.equal(isAnalysed({ aiMeta: { summary: 'S', enrichedAt: null } }), false);
    assert.equal(isAnalysed({}), false);
  });

  it('enrichEmail returns an analysed mail untouched even when its flag says not processed', async () => {
    const mail = { _id: 'm', email: 'me@x.com', userId: 'u1', id: 'o1', isProcessed: false, aiMeta: done };
    assert.equal(await emailEnrichment.enrichEmail(mail, false), mail); // no model call, no billing, no database write
  });
});
