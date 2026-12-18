const { randomBytes } = require('node:crypto');
// Preserve the 24 hex API identifiers and stable ordering for pagination cursors.
const instance = randomBytes(5).toString('hex');
let sequence = 0;
exports.newId = () =>
  Math.floor(Date.now() / 1000)
    .toString(16)
    .padStart(8, '0') +
  instance +
  (++sequence % 0x1000000).toString(16).padStart(6, '0');
exports.validId = (value) => typeof value === 'string' && /^[0-9a-f]{24}$/i.test(value);
