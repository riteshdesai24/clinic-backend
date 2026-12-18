const { expireTrial } = require('../utils/trial');
const { clinicFounderRoles, isClinicFounderRole } = require('../utils/clinicFounderRoles');
const User = require('../models/User');
const Clinic = require('../models/Clinic');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const sendEmail = require('../utils/sendEmail');
const { buildResetPasswordUrl, escapeHtml } = require('../utils/resetPasswordUrl');
const validatePassword = require('../utils/validatePassword');
const clinicApiResponse = require('../utils/clinicApiResponse');
const logger = require('../utils/logger');
const { normalizeFounderPhone, founderPhoneFilter } = require('../utils/founderPhone');

const generateToken = require('../utils/generateToken');
const { founderAuthResponse } = require('../utils/founderAuthResponse');

// ─── Login ────────────────────────────────────────────────────────────────────

exports.login = async (req, res) => {
  try {
    let { email, phone, identifier, password } = req.body;

    if (email != null && typeof email !== 'string') return res.status(400).json({ success: false, message: 'Invalid email' });
    if (phone != null && typeof phone !== 'string') return res.status(400).json({ success: false, message: 'Invalid phone' });
    if (identifier != null && typeof identifier !== 'string') return res.status(400).json({ success: false, message: 'Invalid identifier' });
    email = email?.trim().toLowerCase();
    const loginId = identifier || phone || email;

    if (typeof loginId !== 'string' || !loginId.trim() || typeof password !== 'string' || !password) {
      return res.status(400).json({
        success: false,
        message: 'Phone or email and password are required'
      });
    }

    const normalizedPhone = typeof loginId === 'string' && loginId.trim().startsWith('+')
      ? `+${loginId.trim().replace(/\D/g, '')}`
      : null;
    const founderPhone = normalizeFounderPhone(normalizedPhone || loginId);
    const loginFilter = normalizedPhone
      ? { phone: normalizedPhone }
      : founderPhone
        ? founderPhoneFilter(founderPhone)
        : { email: String(loginId).trim().toLowerCase() };
    const loginFields = '+password +tokenVersion +logoContentType +logoContent';
    let user = await User.findOne(loginFilter).select(loginFields);
    if (!user && normalizedPhone && founderPhone) {
      user = await User.findOne({ role: { IN: clinicFounderRoles }, phone: founderPhone }).select(loginFields);
    }

    if (!user || !(await bcrypt.compare(password, user.password))) {
      return res.status(401).json({
        success: false,
        message: 'Invalid email or password'
      });
    }

    if (!user.isActive || user.isDeleted) {
      return res.status(403).json({
        success: false,
        message: 'Account is deactivated. Please contact support.'
      });
    }

    if (user.loginEnabled === false) {
      return res.status(403).json({ success: false, message: 'Login is disabled for this account.' });
    }

    // ✅ For Staff/Doctor — fetch the Owner (clinic owner) to get clinicName + plan
    let clinicInfo = null;
    const isClinicFounder = isClinicFounderRole(user.role);
    if (!isClinicFounder && user.owner_id) {
      clinicInfo = await User.findById(user.owner_id).select(
        'clinicName plan planActivatedAt planExpiresAt trialState trialStartedAt phone email address1 address2 address3 country countryId state stateId city cityId pincode +logoContentType +logoContent'
      );
    }

    await expireTrial(isClinicFounder ? user : clinicInfo);
    const token = generateToken(user);
    logger.info(`User logged in: ${user._id} role: ${user.role}`);

    const clinicDocument = isClinicFounder ? await Clinic.findOne({ ownerUserId: user._id }) : null;
    if (isClinicFounder) {
      return res.json(founderAuthResponse({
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

    if (typeof oldPassword !== 'string' || !oldPassword || !newPassword) {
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

    const result = await User.updateOne({ _id: userId, password: user.password }, {
      SET: { password: await bcrypt.hash(newPassword, 12) },
      INCREMENT: { tokenVersion: 1 },
      CLEAR: { resetPasswordToken: 1, resetPasswordExpire: 1 }
    });
    if (!result.modifiedCount) return res.status(409).json({ success: false, message: 'Password already changed' });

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
    if (email != null && typeof email !== 'string') return res.status(400).json({ success: false, message: 'Invalid email' });
    email = email?.trim().toLowerCase();

    if (!email) {
      return res.status(400).json({ success: false, message: 'Email is required' });
    }

    const user = await User.findOne({ email });

    // ✅ Always same response — prevents email enumeration
    if (!user || !user.isActive || user.isDeleted || user.loginEnabled === false) {
      return res.json({
        success: true,
        message: 'If that email exists, a reset link has been sent'
      });
    }

    const rawToken = crypto.randomBytes(32).toString('hex');
    const hashedToken = crypto.createHash('sha256').update(rawToken).digest('hex');

    user.resetPasswordToken = hashedToken;
    user.resetPasswordExpire = new Date(Date.now() + 15 * 60 * 1000);
    await user.save();

    const resetUrl = buildResetPasswordUrl(rawToken);
    const safeResetUrl = escapeHtml(resetUrl);

    try {
      await sendEmail({
        to: user.email,
        subject: 'Password Reset Request',
        html: `
          <h2>Password Reset</h2>
          <p>You requested a password reset. Click the link below:</p>
          <p><a href="${safeResetUrl}" target="_blank" rel="noopener noreferrer">Reset Password</a></p>
          <p>If the button does not work, copy and paste this link into your browser:</p>
          <p>${safeResetUrl}</p>
          <p>This link expires in <strong>15 minutes</strong>.</p>
          <p>If you didn't request this, ignore this email.</p>
        `
      });
      logger.info('Password reset email sent');
    } catch (mailError) {
      logger.error('Password reset email delivery failed', { error: mailError.message });
    }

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

    if (!/^[a-f0-9]{64}$/.test(token) || !newPassword) {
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
      resetPasswordExpire: { GT: new Date() }
    });

    if (!user) {
      return res.status(400).json({
        success: false,
        message: 'Invalid or expired reset token'
      });
    }

    const password = await bcrypt.hash(newPassword, 12);
    const result = await User.updateOne({
      _id: user._id, resetPasswordToken: hashedToken, resetPasswordExpire: { GT: new Date() }
    }, {
      SET: { password }, INCREMENT: { tokenVersion: 1 },
      CLEAR: { resetPasswordToken: 1, resetPasswordExpire: 1 }
    });
    if (!result.modifiedCount) return res.status(400).json({ success: false, message: 'Invalid or expired reset token' });

    logger.info(`Password reset successful for user: ${user._id}`);

    return res.json({ success: true, message: 'Password reset successful' });

  } catch (error) {
    logger.error('Reset Password Error', { error: error.message, stack: error.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};
