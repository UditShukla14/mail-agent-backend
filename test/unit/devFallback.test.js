import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isDevFallbackAllowed } from '../../src/utils/authVerify.js';

describe('development login fallback', () => {
  const allowed = (nodeEnv, flag) => {
    process.env.NODE_ENV = nodeEnv;
    if (flag === undefined) delete process.env.ALLOW_DEV_AUTH_FALLBACK;
    else process.env.ALLOW_DEV_AUTH_FALLBACK = flag;
    return isDevFallbackAllowed();
  };

  it('needs BOTH NODE_ENV=development and the explicit flag', () => {
    assert.equal(allowed('development', 'true'), true);
    assert.equal(allowed('development', undefined), false); // a server with a wrong NODE_ENV stays closed
    assert.equal(allowed('development', 'false'), false);
    assert.equal(allowed('production', 'true'), false);
    assert.equal(allowed(undefined, 'true'), false);
  });
});
