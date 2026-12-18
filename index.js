if (require.main === module) require('dotenv').config();
const express = require('express');
const path = require('path');

const cors = require('cors');
const helmet = require('helmet');
const unsafeKeys = require('./utils/unsafeKeys');
const xss = require('xss-clean');
const logger = require('./utils/logger');

// ✅ Validate critical env vars at startup
const requiredEnvVars = [
  'JWT_SECRET',
  ...(process.env.NODE_ENV === 'test' ? [] : ['DB_NAME','DB_HOST','DB_USER','DB_PASSWORD']),
  'FRONTEND_URL',
  'SMTP_HOST',
  'SMTP_USER',
  'SMTP_PASS',
  'RAZORPAY_KEY_ID',
  'RAZORPAY_KEY_SECRET',
  'RAZORPAY_WEBHOOK_SECRET'
];
requiredEnvVars.forEach((key) => {
  if (!process.env[key]) throw new Error(`Missing required env var: ${key}`);
});

if (process.env.JWT_SECRET.length < 32) {
  throw new Error('JWT_SECRET must be at least 32 characters');
}

const app = express();
// Managed hosts may import the Express app instead of running this file directly.
let database;
function openDatabase() {
  if (!database) {
    database = require('./db/mysql').connect().catch(error => {
      database = undefined;
      logger.error('MySQL startup failed', { code: error.code, reason: error.message });
      throw error;
    });
  }
  return database;
}
if (process.env.NODE_ENV !== 'test') {
  app.use('/api', async (req, res, next) => {
    try { await openDatabase(); }
    catch { return res.status(503).json({success:false,message:'Database unavailable'}); }
    next();
  });
}
if (process.env.TRUSTED_PROXIES) {
  app.set('trust proxy', process.env.TRUSTED_PROXIES.split(',').map(ip => ip.trim()));
}

// ✅ Security middleware
app.use(helmet());
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

app.use(cors({
  origin: [
    new URL(process.env.FRONTEND_URL).origin,
    ...(process.env.CORS_ORIGINS || '').split(',').map(v => v.trim()).filter(Boolean),
    ...(process.env.NODE_ENV === 'production' ? [] : ['http://localhost:4200'])
  ],
  credentials: true
}));

// Verify signed events against their original bytes, before any body transforms.
app.use('/api/webhooks', express.json({
  limit: '256kb',
  verify: (req, res, buf) => { req.rawBody = buf; }
}), require('./routes/webhook.routes'));
app.use(express.json({ limit: '7mb' }));
app.use(express.urlencoded({ extended: true, limit: '10kb' }));
app.use((req, res, next) => {
  if (Array.isArray(req.body)) {
    return res.status(400).json({ success: false, message: 'Request body must be a JSON object' });
  }
  if ([req.body, req.query, req.params].some(value => value && unsafeKeys(value))) {
    return res.status(400).json({ success: false, message: 'Invalid request keys' });
  }
  next();
});
app.use(xss());
app.use('/uploads/founder', express.static(path.resolve(process.env.FOUNDER_UPLOAD_DIR || path.join(__dirname, 'uploads', 'founder')), { dotfiles: 'deny', index: false }));
app.use('/uploads/profiles', express.static(path.resolve(process.env.PROFILE_UPLOAD_DIR || path.join(__dirname, 'uploads', 'profiles')), { dotfiles: 'deny', index: false }));

// ✅ Health check
app.get('/api', (req, res) => {
  res.json({ success: true, message: 'API is running 🚀' });
});

// ✅ Routes
app.use('/api/audit-logs', require('./routes/audit.routes'));
app.use('/api/auth',         require('./routes/auth.routes'));
app.use('/api/founder',        require('./routes/founder.routes'));
app.use('/api/profile',      require('./routes/profile.routes'));
app.use('/api/locations',    require('./routes/location-master.routes'));
app.use('/api/users',        require('./routes/user.routes'));
app.use('/api/staff',        require('./routes/staff.routes'));
app.use('/api/doctors',      require('./routes/doctor.routes'));
app.use('/api/patients',     require('./routes/patient.routes'));
app.use('/api/appointments',   require('./routes/appointment.routes'));
app.use('/api/invoices',       require('./routes/invoice.routes'));
app.use('/api/dashboard',      require('./routes/dashboardcount.routes'));
app.use('/api/attendance',     require('./routes/attendance.routes'));
app.use('/api/leaves',         require('./routes/leave.routes'));
app.use('/api/leave-policies', require('./routes/leavePolicy.routes'));
app.use('/api/holidays',       require('./routes/holiday.routes'));
app.use('/api/notifications',  require('./routes/notification.routes'));
app.use('/api/treatments',     require('./routes/treatment.routes'));
app.use('/api/treatmentmaster', require('./routes/dentaltreatment.routes'));
app.use('/api/conditions',     require('./routes/condition.routes'));
app.use('/api/plans',          require('./routes/plan.routes'));
app.use('/api/insurances',     require('./routes/insurance.routes'));
app.use('/api/payments',     require('./routes/payment.routes'));


// The Hostinger build bundles Angular into public/. Keep unknown API paths JSON.
const frontend = path.join(__dirname, 'public');
app.use(express.static(frontend, { dotfiles: 'deny', index: 'index.html' }));
app.get(/^(?!\/api(?:\/|$)|\/uploads\/)[^.]*$/, (req, res, next) => {
  res.sendFile(path.join(frontend, 'index.html'), error => {
    if (error) next(error.code === 'ENOENT' ? undefined : error);
  });
});

// ✅ 404 handler
app.use((req, res) => {
  res.status(404).json({ success: false, message: 'Route not found' });
});

app.use(require('./middlewares/error.middleware'));

module.exports = app;

if (require.main === module) {
  const port = process.env.PORT || 3000;
  openDatabase().then(pool => {
    const server = app.listen(port, '0.0.0.0', () => logger.info('Server listening', { port }));
    const shutdown = () => server.close(() => pool.end());
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  }).catch(() => {
    logger.error('Database startup failed');
    process.exit(1);
  });
}
