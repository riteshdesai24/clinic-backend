const router = require('express').Router();
const controller = require('../controllers/staff.controller');
const currentUserController = require('../controllers/current-user.controller');
const { protect, allowRoles } = require('../middlewares/auth');

router.use(protect);

router.get('/me', currentUserController.getCurrentUser);
router.post('/', allowRoles('Owner'), controller.createStaff);
router.get('/autocomplete', allowRoles('Owner', 'Staff', 'Doctor'), controller.autocomplete);
router.get('/', allowRoles('Owner', 'Staff', 'Doctor'), controller.listStaff);
router.get('/:id', allowRoles('Owner', 'Staff', 'Doctor'), controller.getStaffById);
router.put('/:id', allowRoles('Owner'), controller.updateStaff);
router.delete('/:id', allowRoles('Owner'), controller.deleteStaff);

module.exports = router;
