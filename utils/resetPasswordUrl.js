/**
 * Escape dynamic strings interpolated into HTML emails.
 */
const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

/**
 * Build the Angular HashLocationStrategy reset-password URL (`<FRONTEND_URL>/#/reset-password/<token>`).
 */
const buildResetPasswordUrl = (rawToken) => {
  const base = String(process.env.FRONTEND_URL || '')
    .trim()
    .replace(/\/+#?\/?$/, '')
    .replace(/#$/, '');
  return `${base}/#/reset-password/${encodeURIComponent(rawToken)}`;
};

module.exports = { buildResetPasswordUrl, escapeHtml };
