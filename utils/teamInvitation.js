const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const sendEmail = require('./sendEmail');
const { buildResetPasswordUrl, escapeHtml } = require('./resetPasswordUrl');

module.exports = async function teamInvitation() {
  const token = crypto.randomBytes(32).toString('hex');
  const url = buildResetPasswordUrl(token);
  const safeUrl = escapeHtml(url);
  return {
    fields: {
      password: await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12),
      resetPasswordToken: crypto.createHash('sha256').update(token).digest('hex'),
      resetPasswordExpire: new Date(Date.now() + 60 * 60 * 1000)
    },
    send: (to, meta = {}) => {
      const greeting = meta.name ? `Hi ${escapeHtml(meta.name)},` : 'Hello,';
      const clinicLine = meta.clinicName
        ? `Your account at <strong>${escapeHtml(meta.clinicName)}</strong> is ready.`
        : 'Your clinic account is ready.';
      return sendEmail({
        to,
        subject: 'Set up your clinic account password',
        html: `
          <h2>Set Up Your Clinic Account</h2>
          <p>${greeting}</p>
          <p>${clinicLine} For your security, passwords are not sent in email — set your own password using the link below:</p>
          <p><strong>Login email:</strong> ${escapeHtml(to)}</p>
          <p><a href="${safeUrl}" target="_blank" rel="noopener noreferrer">Set Your Password</a></p>
          <p>If the button does not work, copy and paste this link into your browser:</p>
          <p>${safeUrl}</p>
          <p>This link expires in <strong>1 hour</strong>. If it expires, click <em>Forgot Password</em> on the login page to request a new link.</p>
        `
      });
    }
  };
};
