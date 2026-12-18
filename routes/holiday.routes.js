const router = require('express').Router();
const controller = require('../controllers/leavePolicy.controller');
const { protect, allowRoles } = require('../middlewares/auth');

router.use(protect, allowRoles('Owner', 'Owner and Doctor', 'Doctor', 'Staff'));

router.get('/', controller.listHolidays);
router.post('/', controller.createHoliday);
router.delete('/:id', controller.deleteHoliday);

module.exports = router;
