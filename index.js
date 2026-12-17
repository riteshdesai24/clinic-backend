if (require.main === module) require('dotenv').config();
const express = require('express');
const path = require('path');
const mongoose = require('mongoose');
const cors = require('cors');
const helmet = require('helmet');
const mongoSanitize = require('express-mongo-sanitize');
const xss = require('xss-clean');
const logger = require('./utils/logger');

// ✅ Validate critical env vars at startup
const requiredEnvVars = [
  'JWT_SECRET',
  'MONGO_URI',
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
  if ([req.body, req.query, req.params].some(value => value && mongoSanitize.has(value))) {
    return res.status(400).json({ success: false, message: 'Invalid request keys' });
  }
  next();
});
app.use(xss());
app.use('/uploads/admin', express.static(path.resolve(process.env.ADMIN_UPLOAD_DIR || path.join(__dirname, 'uploads', 'admin')), { dotfiles: 'deny', index: false }));
app.use('/uploads/profiles', express.static(path.resolve(process.env.PROFILE_UPLOAD_DIR || path.join(__dirname, 'uploads', 'profiles')), { dotfiles: 'deny', index: false }));

// ✅ Health check
app.get('/api', (req, res) => {
  res.json({ success: true, message: 'API is running 🚀' });
});

// ✅ Routes
app.use('/api/auth',         require('./routes/auth.routes'));
app.use('/api/admin',        require('./routes/admin.routes'));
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

app.use('/api/super-admin',  require('./super-admin/super-admin.routes'));
app.use('/api/superadmin',   require('./super-admin/super-admin.routes'));

// ✅ 404 handler
app.use((req, res) => {
  res.status(404).json({ success: false, message: 'Route not found' });
});

app.use(require('./middlewares/error.middleware'));

module.exports = app;

if (require.main === module) {
  const port = process.env.PORT || 3000;
  mongoose.connect(process.env.MONGO_URI).then(async () => {
    await mongoose.model('Appointment').init();
    const server = app.listen(port, '0.0.0.0', () => logger.info('Server listening', { port }));
    const shutdown = () => server.close(() => mongoose.disconnect());
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  }).catch(() => {
    logger.error('Database startup failed');
    process.exit(1);
  });
}
