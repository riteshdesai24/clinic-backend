const express = require('express');
const router = express.Router();
const {
  login,
  changePassword,
  forgotPassword,
  resetPassword
} = require('../controllers/auth.controller');
const { protect } = require('../middlewares/auth');
const { authLimiter, passwordLimiter, forgotPasswordLimiter } = require('../middlewares/rateLimiter');

router.post('/login', authLimiter, login);
router.post('/change-password', protect, passwordLimiter, changePassword);
router.post('/forgot-password', forgotPasswordLimiter, forgotPassword);
router.put('/reset-password/:token', passwordLimiter, resetPassword);

module.exports = router;
