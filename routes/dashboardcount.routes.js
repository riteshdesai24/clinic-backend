const r = require('express').Router();
const c = require('../controllers/dashboardcount.controller');
const { protect } = require('../middlewares/auth');

// Appointment counts are clinic-wide for Owner/Staff and doctor-only for Doctor.
r.get('/appointments', protect, c.appointmentCounts);
r.get('/appointments/today', protect, c.todayCounts);
r.get('/appointments/week', protect, c.weeklyCounts);
r.get('/appointments/month', protect, c.monthlyCounts);

module.exports = r;
