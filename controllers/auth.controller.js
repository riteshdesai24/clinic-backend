const { clinicAdminRoles, isClinicAdminRole } = require('../utils/clinicAdminRoles');
const User = require('../models/User');
const Clinic = require('../models/Clinic');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const sendEmail = require('../utils/sendEmail');
const validatePassword = require('../utils/validatePassword');
const clinicApiResponse = require('../utils/clinicApiResponse');
const logger = require('../utils/logger');
const { normalizeAdminPhone, adminPhoneFilter } = require('../utils/adminPhone');

const generateToken = require('../utils/generateToken');
const { adminAuthResponse } = require('../utils/adminAuthResponse');

// ─── Login ────────────────────────────────────────────────────────────────────

exports.login = async (req, res) => {
  try {
    let { email, phone, identifier, password } = req.body;

    email = email?.trim().toLowerCase();
    const loginId = identifier || phone || email;

    if (!loginId || !password) {
      return res.status(400).json({
        success: false,
        message: 'Phone or email and password are required'
      });
    }

    const normalizedPhone = typeof loginId === 'string' && loginId.trim().startsWith('+')
      ? `+${loginId.trim().replace(/\D/g, '')}`
      : null;
    const adminPhone = normalizeAdminPhone(normalizedPhone || loginId);
    const loginFilter = normalizedPhone
      ? { phone: normalizedPhone }
      : adminPhone
        ? adminPhoneFilter(adminPhone)
        : { email: String(loginId).trim().toLowerCase() };
    const loginFields = '+password +logoContentType +logoContent';
    let user = await User.findOne(loginFilter).select(loginFields);
    if (!user && normalizedPhone && adminPhone) {
      user = await User.findOne({ role: { $in: clinicAdminRoles }, phone: adminPhone }).select(loginFields);
    }

    if (!user || !(await bcrypt.compare(password, user.password))) {
      return res.status(401).json({
        success: false,
        message: 'Invalid email or password'
      });
    }

    if (!user.isActive) {
      return res.status(403).json({
        success: false,
        message: 'Account is deactivated. Please contact support.'
      });
    }

    if (user.loginEnabled === false) {
      return res.status(403).json({ success: false, message: 'Login is disabled for this account.' });
    }

    // ✅ For STAFF/DOCTOR — fetch the ADMIN (clinic owner) to get clinicName + plan
    let clinicInfo = null;
    const isClinicAdmin = isClinicAdminRole(user.role);
    if (!isClinicAdmin && user.clinicId) {
      clinicInfo = await User.findById(user.clinicId).select(
        'clinicName plan planActivatedAt planExpiresAt phone email address1 address2 address3 country countryId state stateId city cityId pincode +logoContentType +logoContent'
      );
    }

    const token = generateToken(user);
    logger.info(`User logged in: ${user._id} role: ${user.role}`);

    const clinicDocument = isClinicAdmin ? await Clinic.findOne({ ownerUserId: user._id }) : null;
    if (isClinicAdmin) {
      return res.json(adminAuthResponse({
        user,
        clinic: clinicDocument,
        token,
        message: 'Login successful'
      }));
    }
    return res.json(clinicApiResponse({
      user,
      clinicOwner: clinicInfo,
      logoOwner: clinicInfo,
      token,
      message: 'Login successful'
    }));

  } catch (error) {
    logger.error('Login Error', { error: error.message, stack: error.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Change Password ──────────────────────────────────────────────────────────

exports.changePassword = async (req, res) => {
  try {
    const userId = req.user._id;
    const { oldPassword, newPassword } = req.body;

    if (!oldPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        message: 'Old password and new password are required'
      });
    }

    if (!validatePassword(newPassword)) {
      return res.status(400).json({
        success: false,
        message: 'Password must be 8+ characters with uppercase, lowercase, number and special character'
      });
    }

    if (oldPassword === newPassword) {
      return res.status(400).json({
        success: false,
        message: 'New password must be different from old password'
      });
    }

    const user = await User.findById(userId).select('+password');
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const isMatch = await bcrypt.compare(oldPassword, user.password);
    if (!isMatch) {
      return res.status(401).json({ success: false, message: 'Old password is incorrect' });
    }

    user.password = await bcrypt.hash(newPassword, 12);
    await user.save();

    logger.info(`Password changed for user: ${userId}`);

    return res.json({ success: true, message: 'Password changed successfully' });

  } catch (error) {
    logger.error('Change Password Error', { error: error.message, stack: error.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Forgot Password ──────────────────────────────────────────────────────────

exports.forgotPassword = async (req, res) => {
  try {
    let { email } = req.body;
    email = email?.trim().toLowerCase();

    if (!email) {
      return res.status(400).json({ success: false, message: 'Email is required' });
    }

    const user = await User.findOne({ email });

    // ✅ Always same response — prevents email enumeration
    if (!user) {
      return res.json({
        success: true,
        message: 'If that email exists, a reset link has been sent'
      });
    }

    const rawToken = crypto.randomBytes(32).toString('hex');
    const hashedToken = crypto.createHash('sha256').update(rawToken).digest('hex');

    user.resetPasswordToken = hashedToken;
    user.resetPasswordExpire = Date.now() + 15 * 60 * 1000;
    await user.save();

    const resetUrl = `${process.env.FRONTEND_URL}/reset-password/${rawToken}`;

    await sendEmail({
      to: user.email,
      subject: 'Password Reset Request',
      html: `
        <h2>Password Reset</h2>
        <p>You requested a password reset. Click the link below:</p>
        <a href="${resetUrl}" target="_blank">Reset Password</a>
        <p>This link expires in <strong>15 minutes</strong>.</p>
        <p>If you didn't request this, ignore this email.</p>
      `
    });

    logger.info(`Password reset email sent to: ${email}`);

    return res.json({
      success: true,
      message: 'If that email exists, a reset link has been sent'
    });

  } catch (error) {
    logger.error('Forgot Password Error', { error: error.message, stack: error.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Reset Password ───────────────────────────────────────────────────────────

exports.resetPassword = async (req, res) => {
  try {
    const { token } = req.params;
    const { newPassword } = req.body;

    if (!token || !newPassword) {
      return res.status(400).json({
        success: false,
        message: 'Token and new password are required'
      });
    }

    if (!validatePassword(newPassword)) {
      return res.status(400).json({
        success: false,
        message: 'Password must be 8+ characters with uppercase, lowercase, number and special character'
      });
    }

    const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

    const user = await User.findOne({
      resetPasswordToken: hashedToken,
      resetPasswordExpire: { $gt: Date.now() }
    });

    if (!user) {
      return res.status(400).json({
        success: false,
        message: 'Invalid or expired reset token'
      });
    }

    user.password = await bcrypt.hash(newPassword, 12);
    user.resetPasswordToken = undefined;
    user.resetPasswordExpire = undefined;
    await user.save();

    logger.info(`Password reset successful for user: ${user._id}`);

    return res.json({ success: true, message: 'Password reset successful' });

  } catch (error) {
    logger.error('Reset Password Error', { error: error.message, stack: error.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};
