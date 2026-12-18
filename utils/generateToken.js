const jwt = require('jsonwebtoken');

module.exports = (user) => {
  return jwt.sign(
    {
      userId: user._id,
      owner_id: user.owner_id, // Owner's own _id acts as owner_id
      role: user.role,
      tokenVersion: user.tokenVersion || 0,
      plan: user.plan
    },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '1d' }
  );
};
