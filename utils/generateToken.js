const jwt = require('jsonwebtoken');

module.exports = (user) => {
  return jwt.sign(
    {
      userId: user._id,
      clinicId: user.clinicId ?? user._id, // ADMIN's own _id acts as clinicId
      role: user.role,
      plan: user.plan
    },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '1d' }
  );
};
