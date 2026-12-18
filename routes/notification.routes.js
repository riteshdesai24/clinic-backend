const router = require('express').Router();
const controller = require('../controllers/notification.controller');
const { protect, allowRoles } = require('../middlewares/auth');

router.use(protect, allowRoles('Owner', 'Owner and Doctor', 'Doctor', 'Staff'));

router.get('/', controller.listMyNotifications);
router.patch('/read-all', controller.markAllRead);
router.patch('/:id/read', controller.markNotificationRead);

module.exports = router;
