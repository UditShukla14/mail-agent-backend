import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const User = (await import('../../src/models/User.js')).default;
const Email = (await import('../../src/models/email.js')).default;
const Token = (await import('../../src/models/Token.js')).default;
const emailService = (await import('../../src/services/emailService.js')).default;
const accountRouter = (await import('../../src/routes/account.js')).default;

describe('deleteMessage is scoped to the user and mailbox', () => {
  it('never queries or updates by folder alone', async () => {
    const filters = [];
    const record = (name) => async (f) => { filters.push([name, f]); return name === 'findOne' ? { folder: 'inbox' } : name === 'countDocuments' ? 3 : {}; };
    User.findOne = async () => ({ _id: 'u1' });
    Email.findOne = record('findOne');
    Email.deleteOne = record('deleteOne');
    Email.countDocuments = record('countDocuments');
    Email.updateMany = async (f) => { filters.push(['updateMany', f]); return {}; };

    await emailService.deleteMessage(7, 'me@x.com', 'm1');

    assert.ok(filters.length >= 4);
    for (const [name, f] of filters) {
      assert.equal(f.userId, 'u1', `${name} must filter by userId`);
      assert.equal(f.email, 'me@x.com', `${name} must filter by mailbox`);
    }
  });
});

describe('GET /account/token/:email', () => {
  it('answers 404 (not a 500 crash) when there is no token', async () => {
    Token.findOne = async () => null;
    const layer = accountRouter.stack.find((l) => l.route?.path === '/token/:email');
    const handler = layer.route.stack.at(-1).handle;
    const res = { code: 200 };
    res.status = (c) => { res.code = c; return res; };
    res.json = (b) => { res.body = b; return res; };
    await handler({ user: { id: 1 }, params: { email: 'a@b.com' }, query: {} }, res);
    assert.equal(res.code, 404);
  });
});
