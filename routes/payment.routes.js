
const r = require('express').Router();
const c = require('../controllers/payment.controller');
const { protect, allowRoles } = require('../middlewares/auth');
r.post('/create-order', protect, allowRoles('ADMIN', 'ADMIN_DOCTOR'), c.createOrder);
r.post('/verify', protect, allowRoles('ADMIN', 'ADMIN_DOCTOR'), c.verifyPayment);
r.get('/history', protect, allowRoles('ADMIN', 'ADMIN_DOCTOR'), c.history);
module.exports = r;
