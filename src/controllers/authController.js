// controllers/authController.js
import axios from 'axios';
import dotenv from 'dotenv';
import { saveToken, getToken } from '../utils/tokenManager.js';
import { authenticateUser } from '../middleware/auth.js';
import { createMailSubscription } from '../services/outlook/outlookSubscriptionService.js';
import { debug } from '../utils/logger.js';
import { signState, verifyState, isAllowedCallbackUrl } from '../utils/oauthState.js';
import { checkMailboxAvailable } from '../services/mailboxOwnership.js';

dotenv.config();

const { 
  CLIENT_ID, 
  CLIENT_SECRET, 
  REDIRECT_URI
} = process.env;

// 1️⃣ Redirect to Microsoft Login
export const outlookLogin = async (req, res) => {
  try {
    // Verify user is authenticated with worXstream
    if (!req.user || !req.user.id) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required',
        code: 'AUTH_REQUIRED'
      });
    }

    const worxstreamUserId = req.user.id;
    const { callbackUrl } = req.query;
    if (callbackUrl && !isAllowedCallbackUrl(callbackUrl)) {
      return res.status(400).json({ success: false, error: 'callbackUrl is not an allowed origin', code: 'CALLBACK_NOT_ALLOWED' });
    }

    const scopes = [
      'openid',
      'profile',
      'email',
      'offline_access',
      'User.Read',
      'Mail.ReadWrite',
      'Mail.Send',
      'Calendars.Read',
      'Calendars.Read.Shared',
      'Calendars.ReadBasic',
      'Calendars.ReadWrite',
      'Calendars.ReadWrite.Shared'
    ].join(' ');

    const statePayload = signState({ worxstreamUserId, callbackUrl });
    const authUrl = `https://login.microsoftonline.com/common/oauth2/v2.0/authorize` +
      `?client_id=${CLIENT_ID}` +
      `&response_type=code` +
      `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
      `&response_mode=query` +
      `&scope=${encodeURIComponent(scopes)}` +
      `&prompt=select_account` +
      `&state=${encodeURIComponent(statePayload)}`;

    res.json({
      success: true,
      authUrl,
      worxstreamUserId
    });
  } catch (error) {
    console.error('Outlook login error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to initiate Outlook login',
      code: 'LOGIN_INIT_ERROR'
    });
  }
};

// 2️⃣ Handle Redirect and Token Exchange
export const outlookRedirect = async (req, res) => {
  const code = req.query.code;

  debug('Received query:', req.query);

  // The state is signed by this service at login; a forged or expired one is rejected before anything is saved.
  const state = verifyState(req.query.state);
  if (!state) return res.status(400).send('Invalid or expired state parameter');
  const { worxstreamUserId, callbackUrl } = state;

  if (!code || !worxstreamUserId) {
    return res.status(400).send('Missing code or worxstreamUserId');
  }

  try {
    debug('🔄 Exchanging code for token...');
    const tokenRes = await axios.post(
      `https://login.microsoftonline.com/common/oauth2/v2.0/token`,
      new URLSearchParams({
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        code,
        redirect_uri: REDIRECT_URI,
        grant_type: 'authorization_code'
      }),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );

    const { access_token, refresh_token, expires_in } = tokenRes.data;
    debug('✅ Token received from Microsoft');

    debug('🔄 Fetching user profile...');
    const profileRes = await axios.get('https://graph.microsoft.com/v1.0/me', {
      headers: { Authorization: `Bearer ${access_token}` }
    });

    const outlookUser = profileRes.data;
    const email = outlookUser.mail || outlookUser.userPrincipalName;
    debug('✅ User profile fetched');

    // Several people of one company may share a mailbox; two companies may not (each would see the other's mail).
    const availability = await checkMailboxAvailable(worxstreamUserId, email);
    if (!availability.ok) {
      console.warn(`⚠️ Connect refused for user ${worxstreamUserId}: the mailbox is already connected elsewhere (${availability.reason})`);
      throw Object.assign(new Error('Mailbox already connected to another company'), { code: 'MAILBOX_IN_USE' });
    }

    debug('🔄 Saving tokens...');
    const saved = await saveToken(worxstreamUserId, email, { access_token, refresh_token, expires_in }, 'outlook');
    if (!saved) {
      throw new Error('Failed to save token');
    }
    debug('✅ Tokens saved successfully');

    debug('🔄 Verifying token...');
    const token = await getToken(worxstreamUserId, email, 'outlook');
    if (!token) {
      throw new Error('Token verification failed');
    }
    debug('✅ Token verified');

    // Subscribe to Inbox change notifications for instant mail push
    try {
      if (process.env.OUTLOOK_WEBHOOK_CLIENT_STATE) {
        await createMailSubscription(worxstreamUserId, email, access_token);
      } else {
        console.warn('⚠️ Skipping Graph mail subscription — OUTLOOK_WEBHOOK_CLIENT_STATE not set');
      }
    } catch (subErr) {
      // Do not fail OAuth if webhook subscription fails; renewal/backfill can retry
      console.error(
        '❌ Failed to create Outlook mail subscription:',
        subErr?.response?.data || subErr.message
      );
    }

    if (callbackUrl) {
      const redirectUrl = new URL(callbackUrl);
      redirectUrl.searchParams.set('provider', 'outlook');
      redirectUrl.searchParams.set('worxstreamUserId', worxstreamUserId);
      redirectUrl.searchParams.set('email', email);
      redirectUrl.searchParams.set('success', 'true');
      return res.redirect(redirectUrl.toString());
    }

    res.send(`
      <html>
        <head>
          <title>Account Connected</title>
          <style>
            body { font-family: system-ui, -apple-system, sans-serif; text-align: center; padding: 2rem; }
            .success { color: #22c55e; font-size: 1.5rem; margin-bottom: 1rem; }
            .message { color: #64748b; }
          </style>
        </head>
        <body>
          <div class="success">✅ Account Connected Successfully</div>
          <div class="message">You can now close this window and return to the dashboard.</div>
          <script>
            setTimeout(() => window.close(), 2000);
          </script>
        </body>
      </html>
    `);
  } catch (err) {
    const inUse = err.code === 'MAILBOX_IN_USE';
    if (!inUse) console.error('❌ Outlook OAuth error:', err?.response?.data || err.message);

    if (callbackUrl) {
      const redirectUrl = new URL(callbackUrl);
      redirectUrl.searchParams.set('error', inUse ? 'mailbox_in_use' : 'oauth_failed');
      redirectUrl.searchParams.set('error_details', inUse
        ? 'This mailbox is already connected to another company or cannot be verified. Ask its other user to disconnect it first.'
        : 'Could not connect the account');
      return res.redirect(redirectUrl.toString());
    }

    res.status(inUse ? 409 : 500).send(`
      <html>
        <head>
          <title>Connection Failed</title>
          <style>
            body { font-family: system-ui, -apple-system, sans-serif; text-align: center; padding: 2rem; }
            .error { color: #ef4444; font-size: 1.5rem; margin-bottom: 1rem; }
            .message { color: #64748b; }
          </style>
        </head>
        <body>
          <div class="error">❌ Connection Failed</div>
          <div class="message">Please try again or contact support if the problem persists.</div>
        </body>
      </html>
    `);
  }
};

// 3️⃣ Handle Frontend Callback
export const handleCallback = async (req, res) => {
  // Always the signed-in user: an id sent in the body would let anyone probe another user's connected accounts.
  const worxstreamUserId = req.user.id;
  const { email } = req.body;
  const provider = 'outlook'; // the only provider connected today

  if (!email) {
    return res.status(400).json({ 
      error: 'Missing required parameters' 
    });
  }

  try {
    debug(`🔄 Verifying account: ${email} (${provider})`);
    const token = await getToken(worxstreamUserId, email, provider);
    if (!token) {
      throw new Error('Account not found');
    }

    debug(`✅ Account verified: ${email}`);
    return res.json({ 
      success: true, 
      email,
      provider
    });
  } catch (err) {
    console.error('❌ Callback verification error:', err);
    return res.status(500).json({ 
      error: 'Failed to verify account'
    });
  }
};
