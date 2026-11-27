// routes/auth.js
import express from 'express';
import { 
  outlookLogin, 
  outlookRedirect, 
  handleCallback 
} from '../controllers/authController.js';
import { authenticateUser } from '../middleware/auth.js';

const router = express.Router();

// OAuth login endpoints (require worXstream authentication)
router.get('/outlook/login', authenticateUser, outlookLogin);

// OAuth callback endpoints (no auth required as they're called by OAuth providers)
router.get('/outlook/redirect', outlookRedirect);

// Frontend callback verification (requires worXstream authentication)
router.post('/callback', authenticateUser, handleCallback);

export default router;
