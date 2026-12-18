const router = require('express').Router();
const controller = require('../controllers/condition.controller');
const { protect, allowRoles } = require('../middlewares/auth');

router.get('/', protect, allowRoles('Owner', 'Staff', 'Doctor'), controller.getAll);
router.get('/:id', protect, allowRoles('Owner', 'Staff', 'Doctor'), controller.getById);
router.post('/', protect, allowRoles('Owner', 'Staff'), controller.create);
router.put('/:id', protect, allowRoles('Owner', 'Staff'), controller.update);
router.delete('/:id', protect, allowRoles('Owner'), controller.remove);

module.exports = router;
