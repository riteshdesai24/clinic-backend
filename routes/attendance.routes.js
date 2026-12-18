const router = require('express').Router();
const controller = require('../controllers/attendance.controller');
const { protect, allowRoles } = require('../middlewares/auth');

router.use(protect);

// Self-service punch & personal history (strictly Doctor and Staff; not Owner / Owner and Doctor)
router.post('/clock-in', allowRoles('Doctor', 'Staff'), controller.clockIn);
router.post('/clock-out', allowRoles('Doctor', 'Staff'), controller.clockOut);
router.get('/me/today', allowRoles('Doctor', 'Staff'), controller.getTodayStatus);
router.get('/me', allowRoles('Doctor', 'Staff'), controller.getMyAttendance);

// Team monitoring, reports, audit & corrections (role + accessMatrix checked in controller)
router.get('/team/overview', allowRoles('Owner', 'Owner and Doctor', 'Doctor'), controller.getTeamOverview);
router.get('/summary', allowRoles('Owner', 'Owner and Doctor', 'Doctor'), controller.getAttendanceSummary);
router.get('/audit-logs', allowRoles('Owner', 'Owner and Doctor', 'Doctor'), controller.getAuditLogs);
router.get('/export', allowRoles('Owner', 'Owner and Doctor', 'Doctor'), controller.exportAttendance);
router.get('/staff/:staffId', allowRoles('Owner', 'Owner and Doctor', 'Doctor'), controller.getStaffAttendanceHistory);
router.get('/', allowRoles('Owner', 'Owner and Doctor', 'Doctor'), controller.listAttendance);
router.post('/mark', allowRoles('Owner', 'Owner and Doctor', 'Doctor'), controller.markAttendance);
router.post('/reconcile', allowRoles('Owner', 'Owner and Doctor', 'Doctor'), controller.reconcileDay);
router.patch('/:id/correct', allowRoles('Owner', 'Owner and Doctor', 'Doctor'), controller.correctAttendance);
router.delete('/:id', allowRoles('Owner', 'Owner and Doctor', 'Doctor'), controller.deleteAttendance);

module.exports = router;
