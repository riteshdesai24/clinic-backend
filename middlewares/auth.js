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
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    const user = await User.findById(decoded.userId).select('-password -resetPasswordToken -resetPasswordExpire');

    if (!user) {
      return res.status(401).json({ success: false, message: 'User no longer exists' });
    }

    if (!user.isActive) {
      return res.status(403).json({ success: false, message: 'Account is deactivated' });
    }

    req.user = user;
    req.clinicId = decoded.clinicId; // ✅ token already carries this — use it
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
