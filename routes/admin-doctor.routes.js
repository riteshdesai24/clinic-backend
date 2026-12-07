const router = require('express').Router();
const controller = require('../controllers/admin-doctor.controller');
const { protect, allowRoles } = require('../middlewares/auth');

router.use(protect, allowRoles('ADMIN_DOCTOR'));
router.get('/', controller.getCurrent);
router.put('/', controller.updateCurrent);
router.delete('/', controller.deleteCurrent);

module.exports = router;
