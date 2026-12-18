const router = require('express').Router();
const controller = require('../controllers/leavePolicy.controller');
const { protect, allowRoles } = require('../middlewares/auth');

router.use(protect, allowRoles('Owner', 'Owner and Doctor', 'Doctor', 'Staff'));

router.get('/', controller.getPolicy);
router.put('/', controller.updatePolicy);

module.exports = router;
