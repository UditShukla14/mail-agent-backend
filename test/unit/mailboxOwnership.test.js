import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.OAUTH_STATE_SECRET = 'test-secret';
const axios = (await import('axios')).default;
const Token = (await import('../../src/models/Token.js')).default;
const User = (await import('../../src/models/User.js')).default;
const { checkMailboxAvailable } = await import('../../src/services/mailboxOwnership.js');
const { outlookRedirect } = await import('../../src/controllers/authController.js');
const { signState } = await import('../../src/utils/oauthState.js');

const chain = (rows) => ({ select: () => ({ lean: async () => rows }) });
const setup = ({ holders, users }) => {
  let filter;
  Token.find = (f) => { filter = f; return chain(holders.map((id) => ({ worxstreamUserId: id }))); };
  User.find = () => chain(users);
  return () => filter;
};

describe('checkMailboxAvailable', () => {
  it('allows a mailbox nobody else holds', async () => {
    setup({ holders: [], users: [] });
    assert.deepEqual(await checkMailboxAvailable(1, 'sales@x.com'), { ok: true });
  });

  it('allows a mailbox shared inside one company', async () => {
    setup({ holders: [2], users: [{ worxstreamUserId: 1, companyIds: ['10'] }, { worxstreamUserId: 2, companyIds: ['10', '11'] }] });
    assert.deepEqual(await checkMailboxAvailable(1, 'sales@x.com'), { ok: true });
  });

  it('refuses a mailbox held by another company', async () => {
    setup({ holders: [2], users: [{ worxstreamUserId: 1, companyIds: ['10'] }, { worxstreamUserId: 2, companyIds: ['20'] }] });
    assert.deepEqual(await checkMailboxAvailable(1, 'sales@x.com'), { ok: false, reason: 'other_company' });
  });

  it('refuses when the company of either user is not known (fail closed)', async () => {
    setup({ holders: [2], users: [{ worxstreamUserId: 1, companyIds: ['10'] }, { worxstreamUserId: 2 }] });
    assert.equal((await checkMailboxAvailable(1, 'sales@x.com')).reason, 'unknown_company');
  });

  it('matches the address ignoring case and excludes the user themself', async () => {
    const filter = setup({ holders: [], users: [] });
    await checkMailboxAvailable(1, 'Sales@X.com');
    assert.equal(filter().worxstreamUserId.$ne, 1);
    assert.equal(filter().email.test('sales@x.COM'), true);
    assert.equal(filter().email.test('xsales@x.com'), false);
  });
});

describe('connecting a mailbox held by another company', () => {
  it('redirects with mailbox_in_use and saves nothing', async () => {
    axios.post = async () => ({ data: { access_token: 'a', refresh_token: 'r', expires_in: 3600 } });
    axios.get = async () => ({ data: { mail: 'sales@x.com' } });
    setup({ holders: [2], users: [{ worxstreamUserId: 1, companyIds: ['10'] }, { worxstreamUserId: 2, companyIds: ['20'] }] });
    let saved = false;
    Token.findOneAndUpdate = async () => { saved = true; return {}; };

    const res = { redirected: null };
    res.redirect = (url) => { res.redirected = new URL(url); };
    res.status = () => res;
    res.send = () => res;
    const state = signState({ worxstreamUserId: 1, callbackUrl: 'https://app.worxstream.ai/mail' });
    await outlookRedirect({ query: { code: 'c', state } }, res);

    assert.equal(res.redirected.searchParams.get('error'), 'mailbox_in_use');
    assert.equal(saved, false);
  });
});
