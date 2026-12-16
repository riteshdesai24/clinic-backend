const { createLogger, format, transports } = require('winston');

const logger = createLogger({
  level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
  format: format.combine(
    format.timestamp(),
    format.errors({ stack: true }),
    format.json()
  ),
  silent: process.env.NODE_ENV === 'test',
  transports: process.env.NODE_ENV === 'test' ? [new transports.Console()] : [
    new transports.Console(),
    new transports.File({ maxsize: 10485760, maxFiles: 5, filename: 'logs/error.log', level: 'error' }),
    new transports.File({ maxsize: 10485760, maxFiles: 5, filename: 'logs/combined.log' })
  ]
});

module.exports = logger;