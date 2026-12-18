const router = require('express').Router();
const controller = require('../controllers/leave.controller');
const LeaveRequest = require('../models/LeaveRequest');
const attachmentUpload = require('../middlewares/attachmentUpload');
const createAttachmentController = require('../controllers/recordAttachment.controller');
const { protect, allowRoles } = require('../middlewares/auth');

const attachments = createAttachmentController(LeaveRequest, 'leave');

router.use(protect, allowRoles('Owner', 'Owner and Doctor', 'Doctor', 'Staff'));

router.post('/', controller.applyLeave);
router.get('/me', controller.getMyLeaves);
router.get('/balances/me', controller.getMyBalances);
router.get('/calendar', controller.getLeaveCalendar);
router.get('/reports', controller.getLeaveReports);
router.get('/export', controller.exportLeaves);
router.get('/', controller.listLeaves);

router.post('/:id/attachments', attachmentUpload, attachments.upload);
router.get('/:id/attachments', attachments.list);
router.get('/:id/attachments/:attachmentId', attachments.download);
router.get('/:id/attachments/:attachmentId/preview', attachments.preview);
router.delete('/:id/attachments/:attachmentId', attachments.remove);

router.put('/:id', controller.editLeave);
router.delete('/:id', controller.cancelLeave);
router.post('/:id/approve', controller.approveLeave);
router.post('/:id/reject', controller.rejectLeave);

module.exports = router;
