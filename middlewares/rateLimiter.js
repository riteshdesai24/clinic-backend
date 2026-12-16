const { rateLimit } = require('express-rate-limit');

const createAuthLimiter = () => rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many attempts, please try again after 15 minutes'
  }
});

exports.authLimiter = createAuthLimiter();
exports.superAdminLimiter = createAuthLimiter();
exports.passwordLimiter = createAuthLimiter();

exports.forgotPasswordLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many password reset requests, please try again after an hour'
  }
});