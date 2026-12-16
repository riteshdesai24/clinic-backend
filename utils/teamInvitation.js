const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const sendEmail = require('./sendEmail');

module.exports = async function teamInvitation() {
  const token = crypto.randomBytes(32).toString('hex');
  const url = process.env.FRONTEND_URL.replace(/\/$/, '') + '/reset-password/' + token;
  return {
    fields: {
      password: await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12),
      resetPasswordToken: crypto.createHash('sha256').update(token).digest('hex'),
      resetPasswordExpire: new Date(Date.now() + 60 * 60 * 1000)
    },
    send: to => sendEmail({
      to,
      subject: 'Set up your clinic account',
      html: '<p><a href="' + url + '">Choose your password</a> within one hour. If the link expires, use Forgot Password to request another.</p>'
    })
  };
};
