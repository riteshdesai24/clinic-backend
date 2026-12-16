const jwt = require('jsonwebtoken');
const SuperAdmin = require('./models/SuperAdmin');

exports.protect = async (req, res, next) => {
  try {
    const token = req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.slice(7) : null;
    if (!token) return res.status(401).json({ success: false, message: 'Not authorized' });
    const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    if (decoded.role !== 'SUPER_ADMIN' || !decoded.userId || decoded.purpose) {
      return res.status(403).json({ success: false, message: 'Super admin access required' });
    }
    const admin = await SuperAdmin.findById(decoded.userId);
    if (!admin || !admin.isActive) {
      return res.status(401).json({ success: false, message: 'Super admin account is unavailable' });
    }
    req.superAdmin = admin;
    next();
  } catch (error) {
    return res.status(401).json({ success: false, message: 'Invalid or expired token' });
  }
};
