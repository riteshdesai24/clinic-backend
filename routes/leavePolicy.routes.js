const router = require('express').Router();
const controller = require('../controllers/leavePolicy.controller');
const { protect, allowRoles } = require('../middlewares/auth');

router.use(protect, allowRoles('ADMIN', 'ADMIN_DOCTOR', 'DOCTOR', 'STAFF'));

router.get('/', controller.getPolicy);
router.put('/', controller.updatePolicy);

module.exports = router;
