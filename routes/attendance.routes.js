const router = require('express').Router();
const controller = require('../controllers/attendance.controller');
const { protect, allowRoles } = require('../middlewares/auth');

router.use(protect);

// Self-service punch & personal history (strictly Doctor and Staff; not Owner / Owner and Doctor)
router.post('/clock-in', allowRoles('DOCTOR', 'STAFF'), controller.clockIn);
router.post('/clock-out', allowRoles('DOCTOR', 'STAFF'), controller.clockOut);
router.get('/me/today', allowRoles('DOCTOR', 'STAFF'), controller.getTodayStatus);
router.get('/me', allowRoles('DOCTOR', 'STAFF'), controller.getMyAttendance);

// Team monitoring, reports, audit & corrections (role + accessMatrix checked in controller)
router.get('/team/overview', allowRoles('ADMIN', 'ADMIN_DOCTOR', 'DOCTOR'), controller.getTeamOverview);
router.get('/summary', allowRoles('ADMIN', 'ADMIN_DOCTOR', 'DOCTOR'), controller.getAttendanceSummary);
router.get('/audit-logs', allowRoles('ADMIN', 'ADMIN_DOCTOR', 'DOCTOR'), controller.getAuditLogs);
router.get('/export', allowRoles('ADMIN', 'ADMIN_DOCTOR', 'DOCTOR'), controller.exportAttendance);
router.get('/staff/:staffId', allowRoles('ADMIN', 'ADMIN_DOCTOR', 'DOCTOR'), controller.getStaffAttendanceHistory);
router.get('/', allowRoles('ADMIN', 'ADMIN_DOCTOR', 'DOCTOR'), controller.listAttendance);
router.post('/mark', allowRoles('ADMIN', 'ADMIN_DOCTOR', 'DOCTOR'), controller.markAttendance);
router.post('/reconcile', allowRoles('ADMIN', 'ADMIN_DOCTOR', 'DOCTOR'), controller.reconcileDay);
router.patch('/:id/correct', allowRoles('ADMIN', 'ADMIN_DOCTOR', 'DOCTOR'), controller.correctAttendance);
router.delete('/:id', allowRoles('ADMIN', 'ADMIN_DOCTOR', 'DOCTOR'), controller.deleteAttendance);

module.exports = router;
