
const r = require('express').Router();
const c = require('../controllers/payment.controller');
const { protect, allowRoles } = require('../middlewares/auth');
r.post('/create-order', protect, allowRoles('Owner', 'Owner and Doctor'), c.createOrder);
r.post('/verify', protect, allowRoles('Owner', 'Owner and Doctor'), c.verifyPayment);
r.get('/history', protect, allowRoles('Owner', 'Owner and Doctor'), c.history);
module.exports = r;
