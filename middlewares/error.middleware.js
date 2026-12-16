const logger = require('../utils/logger');

module.exports = (err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.name === 'MulterError' ? (err.code === 'LIMIT_FILE_SIZE' ? 413 : 400)
    : err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) logger.error('Unhandled request error', { name: err.name });
  return res.status(status).json({
    success: false,
    message: status === 500 ? 'Internal server error' : status === 413 ? 'Request too large' : 'Invalid request'
  });
};
