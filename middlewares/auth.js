const { expireTrial } = require('../utils/trial');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const logger = require('../utils/logger');

exports.protect = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, message: 'Not authorized' });
    }

    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    if (!decoded.userId || decoded.purpose || decoded.role === 'SUPER_ADMIN') {
      return res.status(401).json({ success: false, message: 'Invalid session' });
    }

    const user = await User.findById(decoded.userId).select('+tokenVersion');

    if (!user) {
      return res.status(401).json({ success: false, message: 'User no longer exists' });
    }

    const clinicId = user.clinicId || user._id;
    if (decoded.role !== user.role || String(clinicId) !== decoded.clinicId ||
        (decoded.tokenVersion ?? 0) !== user.tokenVersion) {
      return res.status(401).json({ success: false, message: 'Please sign in again' });
    }
    if (!user.isActive || user.isDeleted || user.loginEnabled === false) {
      return res.status(403).json({ success: false, message: 'Account is deactivated' });
    }

    const owner = String(clinicId) === String(user._id)
      ? user
      : await User.findById(clinicId).select('plan planActivatedAt planExpiresAt trialState');
    await expireTrial(owner);
    // Keep account status and checkout available for renewal, including for staff sessions.
    const renewal = (req.baseUrl === '/api/payments' ||
      (req.method === 'GET' && req.baseUrl === '/api/users' && /^\/me\/?$/i.test(req.path)));
    if (owner?.trialState === 'EXPIRED' && !renewal) {
      return res.status(403).json({
        success: false, code: 'TRIAL_EXPIRED', message: 'Your free month has ended.'
      });
    }
    req.user = user;
    req.clinicId = String(clinicId);
    next();

  } catch (error) {
    logger.error('Auth Middleware Error', { error: error.message });
    return res.status(401).json({ success: false, message: 'Invalid or expired token' });
  }
};

// ✅ Both names exported — works with any route file
exports.authorize = (...roles) => {
  return (req, res, next) => {
    const isCombinedAdminDoctor = req.user.role === 'ADMIN_DOCTOR'
      && roles.some((role) => role === 'ADMIN' || role === 'DOCTOR');
    const isUnifiedAdminDoctor = req.user.role === 'ADMIN' && roles.includes('DOCTOR');
    if (!roles.includes(req.user.role) && !isCombinedAdminDoctor && !isUnifiedAdminDoctor) {
      return res.status(403).json({
        success: false,
        message: `Role '${req.user.role}' is not authorized`
      });
    }
    next();
  };
};

exports.allowRoles = exports.authorize; // ✅ alias so both names work
