import Token from '../../models/Token.js';
import { refreshStoredToken } from '../../utils/tokenManager.js';
import notificationService from '../notificationService.js';
import { debug } from '../../utils/logger.js';

class TokenRefreshService {
  constructor() {
    this.isRunning = false;
    this.interval = null;
    this.checkInterval = 5 * 60 * 1000; // Check every 5 minutes
  }

  // Start the background token refresh service
  start() {
    if (this.isRunning) {
      debug('🔄 Token refresh service is already running');
      return;
    }

    debug('🚀 Starting token refresh service...');
    this.isRunning = true;

    // Run initial check
    this.checkAndRefreshTokens();

    // Set up periodic checks
    this.interval = setInterval(() => {
      this.checkAndRefreshTokens();
    }, this.checkInterval);
  }

  // Stop the background token refresh service
  stop() {
    if (!this.isRunning) {
      debug('🔄 Token refresh service is not running');
      return;
    }

    debug('🛑 Stopping token refresh service...');
    this.isRunning = false;

    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  // Check and refresh expired tokens
  async checkAndRefreshTokens() {
    try {
      debug('🔍 Checking for expired tokens...');
      
      // Find all tokens that are expired or will expire in the next 10 minutes
      const now = Date.now();
      const tenMinutesFromNow = now + 10 * 60 * 1000; // 10 minutes from now
      
      const expiredTokens = await Token.find({
        provider: 'outlook',
        $expr: {
          $lt: [
            { $add: ['$timestamp', { $multiply: ['$expires_in', 1000] }] },
            tenMinutesFromNow
          ]
        }
      });

      debug(`🔍 Found ${expiredTokens.length} expired or expiring tokens`);

      if (expiredTokens.length === 0) {
        debug('✅ No tokens need refreshing');
        return;
      }

      // Refresh each expired token
      for (const token of expiredTokens) {
        try {
          debug(`🔄 Refreshing token for ${token.email} (${token.provider})`);
          
          // Saves the new token, shares one refresh with any request refreshing the same account, and marks the
          // account "reconnect needed" only when the provider says the refresh token is dead (invalid_grant).
          const refreshed = await refreshStoredToken(token.worxstreamUserId, token.email, token.provider);

          if (refreshed.ok) {
            debug(`✅ Successfully refreshed token for ${token.email}`);
            notificationService.notifyTokenRefreshed(token.worxstreamUserId, token.email, token.provider);
          } else if (refreshed.invalid) {
            console.warn('⚠️ An account needs to be reconnected: its refresh token was rejected');
            notificationService.notifyTokenRefreshFailed(token.worxstreamUserId, token.email, token.provider, new Error('Token refresh failed'));
          } else {
            console.warn('⚠️ Token refresh failed for an account (temporary), will retry at the next check');
          }
        } catch (error) {
          console.error(`❌ Error refreshing token for ${token.email}:`, error);
        }
      }

      debug('✅ Token refresh check completed');
    } catch (error) {
      console.error('❌ Error in token refresh service:', error);
    }
  }

  // Manually trigger a token refresh check
  async manualRefresh() {
    debug('🔄 Manual token refresh triggered');
    await this.checkAndRefreshTokens();
  }

  // Get service status
  getStatus() {
    return {
      isRunning: this.isRunning,
      checkInterval: this.checkInterval,
      lastCheck: this.lastCheck
    };
  }
}

// Create a singleton instance
const tokenRefreshService = new TokenRefreshService();

export default tokenRefreshService;
