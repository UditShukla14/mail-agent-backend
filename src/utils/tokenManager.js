// utils/tokenManager.js
import axios from 'axios';
import Token from '../models/Token.js';
import User from '../models/User.js';
import EmailAccount from '../models/EmailAccount.js';
import dotenv from 'dotenv';
import { debug } from './logger.js';
import { encryptSecret } from './secretBox.js';

dotenv.config();

// In-memory token cache to prevent excessive DB queries
const tokenCache = new Map();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

const isExpiredAt = ({ timestamp, expires_in }) => Date.now() > timestamp + expires_in * 1000 - 60000;

/** The account needs the owner to reconnect (true) or is fine again (false). Scoped to this user's own account. */
async function setAccountExpired(worxstreamUserId, email, isExpired) {
  try {
    const user = await User.findOne({ worxstreamUserId });
    if (user) await EmailAccount.updateOne({ userId: user._id, email }, { $set: { isExpired } });
  } catch (error) {
    console.error('❌ Failed to update the account connection state:', error.message);
  }
}

// 🔁 Get valid access_token or refresh if expired
export const getToken = async (worxstreamUserId, email, provider) => {
  try {
    // Ensure worxstreamUserId is a number
    const numericUserId = Number(worxstreamUserId);

    const cacheKey = `${numericUserId}:${email}:${provider}`;
    const cached = tokenCache.get(cacheKey);

    if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
      return cached.token;
    }

    const tokenDoc = await Token.findOne({ worxstreamUserId: numericUserId, email, provider });

    if (!tokenDoc) {
      return null;
    }

    const access_token = tokenDoc.access_token;
    if (!access_token || !tokenDoc.refresh_token) {
      return null;
    }

    if (!isExpiredAt(tokenDoc)) {
      // Cache the valid token
      tokenCache.set(cacheKey, {
        token: access_token,
        timestamp: Date.now()
      });
      return access_token;
    }

    const refreshed = await refreshStoredToken(numericUserId, email, provider);
    return refreshed.ok ? refreshed.token : null;
  } catch (err) {
    console.error(`❌ Error getting token for ${email}:`, err.message);
    return null;
  }
};

// 💾 Save token (the Token model encrypts both tokens when TOKEN_ENCRYPTION_KEY is set)
export const saveToken = async (worxstreamUserId, email, tokenResponse, provider) => {
  try {
    const { access_token, refresh_token, expires_in } = tokenResponse;

    if (!access_token || !refresh_token) {
      console.error('❌ Missing tokens for an account');
      return false;
    }

    await Token.findOneAndUpdate(
      { worxstreamUserId, email, provider },
      {
        access_token: encryptSecret(access_token),
        refresh_token: encryptSecret(refresh_token),
        expires_in,
        timestamp: Date.now()
      },
      { upsert: true, new: true }
    );
    tokenCache.delete(`${Number(worxstreamUserId)}:${email}:${provider}`);
    deadUntil.delete(`${Number(worxstreamUserId)}:${email}:${provider}`); // reconnected: refreshing may work again

    // Create or update EmailAccount record
    try {
      // Find the user to get their MongoDB _id
      const user = await User.findOne({ worxstreamUserId });
      if (!user) {
        console.error(`❌ User not found for worxstreamUserId: ${worxstreamUserId}`);
        throw new Error('User not found');
      }

      // Create or update EmailAccount record; reconnecting clears a "reconnect needed" state
      await EmailAccount.findOneAndUpdate(
        { userId: user._id, email },
        {
          userId: user._id,
          email,
          provider,
          isActive: true,
          isExpired: false,
          worxstreamUserId: Number(worxstreamUserId)
        },
        { upsert: true, new: true }
      );
    } catch (emailAccountError) {
      console.error('❌ Failed to create the EmailAccount record:', emailAccountError.message);
      // Don't fail the entire token save process if EmailAccount creation fails
      // The EmailAccount will be created when needed by other features
    }

    // Verify the token was saved
    const savedToken = await getToken(worxstreamUserId, email, provider);
    if (!savedToken) {
      console.error('❌ Token verification failed after save');
      throw new Error('Token verification failed after save');
    }

    return true;
  } catch (err) {
    console.error('❌ Failed to save token:', err.message);
    return false;
  }
};

/**
 * One call to the provider's token endpoint.
 * @returns {Promise<{ ok: true, data: object } | { ok: false, invalid: boolean }>}
 *   `invalid` is true only when the provider says the refresh token is revoked or expired (invalid_grant): the owner must
 *   reconnect. Any other failure (network, 5xx, rate limit) is temporary and says nothing about the account.
 */
export const exchangeRefreshToken = async (refresh_token, provider) => {
  try {
    let url, data;

    if (provider === 'outlook') {
      url = `https://login.microsoftonline.com/common/oauth2/v2.0/token`;
      data = new URLSearchParams({
        client_id: process.env.CLIENT_ID,
        client_secret: process.env.CLIENT_SECRET,
        refresh_token,
        grant_type: "refresh_token",
        redirect_uri: process.env.REDIRECT_URI
      });
    }

    const res = await axios.post(url, data, {
      headers: { "Content-Type": "application/x-www-form-urlencoded" }
    });

    const { access_token, refresh_token: new_refresh, expires_in } = res.data;

    debug(`✅ Token refresh successful for ${provider}`);

    return {
      ok: true,
      data: {
        access_token,
        refresh_token: new_refresh || refresh_token,
        expires_in,
        timestamp: Date.now()
      },
    };
  } catch (err) {
    const invalid = err?.response?.data?.error === 'invalid_grant';
    if (invalid) {
      // Expired from inactivity (90 days) or revoked: only the account's owner can fix it, by reconnecting.
      console.warn(`🔴 Token refresh rejected (${provider}): invalid_grant, the account must be reconnected`);
    } else {
      console.error(`🔴 Token refresh failed (${provider}), will retry later: ${err?.response?.status || ''} ${err?.response?.data?.error || err.message}`);
    }
    return { ok: false, invalid };
  }
};

// 🔁 Refresh token using provider-specific logic (the new token, or null on any failure)
export const refreshToken = async (refresh_token, provider) => {
  const result = await exchangeRefreshToken(refresh_token, provider);
  return result.ok ? result.data : null;
};

const inflight = new Map(); // `${userId}:${email}:${provider}` -> promise of the refresh running right now
// A refresh token the provider rejected (invalid_grant) will not work again until the owner reconnects: do not ask the
// provider again on every request and every 5-minute cycle. saveToken (a reconnect) clears this.
const DEAD_FOR_MS = 15 * 60 * 1000;
const deadUntil = new Map(); // key -> time until which refreshing is skipped

/**
 * Refresh the stored token of one account and save the result. Concurrent calls for the same account share ONE refresh:
 * providers rotate refresh tokens, so two refreshes at once would make the second use an already-replaced token and fail.
 * Marks the account "reconnect needed" only on invalid_grant, and clears the mark after a successful refresh.
 * @returns {Promise<{ ok: boolean, token?: string, invalid?: boolean }>}
 */
export function refreshStoredToken(worxstreamUserId, email, provider) {
  const userId = Number(worxstreamUserId);
  const key = `${userId}:${email}:${provider}`;
  if ((deadUntil.get(key) || 0) > Date.now()) return Promise.resolve({ ok: false, invalid: true });
  let running = inflight.get(key);
  if (!running) {
    running = runRefresh(userId, email, provider, key).finally(() => inflight.delete(key));
    inflight.set(key, running);
  }
  return running;
}

async function runRefresh(userId, email, provider, key) {
  const tokenDoc = await Token.findOne({ worxstreamUserId: userId, email, provider });
  if (!tokenDoc) return { ok: false };

  const result = await exchangeRefreshToken(tokenDoc.refresh_token, provider);
  if (!result.ok) {
    tokenCache.delete(key);
    if (result.invalid) {
      deadUntil.set(key, Date.now() + DEAD_FOR_MS);
      await setAccountExpired(userId, email, true);
    }
    return { ok: false, invalid: result.invalid };
  }

  const { data } = result;
  tokenDoc.access_token = data.access_token;
  tokenDoc.refresh_token = data.refresh_token;
  tokenDoc.expires_in = data.expires_in;
  tokenDoc.timestamp = data.timestamp;
  await tokenDoc.save();
  tokenCache.set(key, { token: data.access_token, timestamp: Date.now() });
  deadUntil.delete(key);
  await setAccountExpired(userId, email, false);
  return { ok: true, token: data.access_token, data };
}

// 🗑️ Delete token for a user
export const deleteToken = async (worxstreamUserId, email, provider) => {
  try {
    // Ensure worxstreamUserId is a number
    const numericUserId = Number(worxstreamUserId);

    const result = await Token.deleteOne({ worxstreamUserId: numericUserId, email, provider });
    tokenCache.delete(`${numericUserId}:${email}:${provider}`);

    return result.deletedCount > 0;
  } catch (err) {
    console.error('❌ Error deleting token:', err.message);
    return false;
  }
};

// 📋 Get all tokens for a user (with automatic refresh)
export const getUserTokens = async (worxstreamUserId) => {
  try {
    // Ensure worxstreamUserId is a number
    const numericUserId = Number(worxstreamUserId);
    const tokens = await Token.find({ worxstreamUserId: numericUserId, provider: 'outlook' });

    const summaries = [];
    for (const token of tokens) {
      let { expires_in, timestamp } = token;
      let isExpired = isExpiredAt(token);

      if (isExpired) {
        const refreshed = await refreshStoredToken(numericUserId, token.email, token.provider);
        if (refreshed.ok) {
          ({ expires_in, timestamp } = refreshed.data);
          isExpired = false;
        }
      }
      summaries.push({ email: token.email, provider: token.provider, expires_in, timestamp, isExpired });
    }

    return summaries;
  } catch (err) {
    console.error(`❌ Error getting tokens for worxstreamUserId ${worxstreamUserId}:`, err.message);
    return [];
  }
};

// Clear token cache (useful for testing or when tokens are updated)
export const clearTokenCache = () => {
  tokenCache.clear();
  deadUntil.clear();
};

// 🔄 Manually refresh a specific token
export const refreshSpecificToken = async (worxstreamUserId, email, provider) => {
  try {
    return (await refreshStoredToken(worxstreamUserId, email, provider)).ok;
  } catch (err) {
    console.error('❌ Error refreshing token:', err.message);
    return false;
  }
};

// Get cache stats (useful for debugging)
export const getTokenCacheStats = () => {
  return {
    size: tokenCache.size,
    entries: Array.from(tokenCache.keys())
  };
};
