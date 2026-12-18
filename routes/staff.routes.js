const router = require('express').Router();
const controller = require('../controllers/staff.controller');
const { protect, allowRoles } = require('../middlewares/auth');
const User = require('../models/User');
const attachmentUpload = require('../middlewares/attachmentUpload');
const createAttachmentController = require('../controllers/recordAttachment.controller');

const Staff = { findOne: (query) => User.findOne({ ...query, role: 'Staff' }) };
const attachments = createAttachmentController(Staff, 'staff');

// ========================
// CREATE Staff
// ========================
router.post(
  '/',
  protect,
  allowRoles('Owner'),
  controller.createStaff
);

// ========================
// LIST Staff
// ========================
router.get(
  '/autocomplete',
  protect,
  allowRoles('Owner', 'Staff', 'Doctor'),
  controller.autocomplete
);

router.get(
  '/',
  protect,
  allowRoles('Owner', 'Staff', 'Doctor'),
  controller.listStaff
);

// ========================
// Staff DOCUMENTS
// ========================
router.post('/:id/attachments', protect, allowRoles('Owner', 'Staff', 'Doctor'), attachmentUpload, attachments.upload);
router.get('/:id/attachments', protect, allowRoles('Owner', 'Staff', 'Doctor'), attachments.list);
router.get('/:id/attachments/:attachmentId', protect, allowRoles('Owner', 'Staff', 'Doctor'), attachments.download);
router.get('/:id/attachments/:attachmentId/preview', protect, allowRoles('Owner', 'Staff', 'Doctor'), attachments.preview);
router.delete('/:id/attachments/:attachmentId', protect, allowRoles('Owner', 'Staff', 'Doctor'), attachments.remove);

// GET Staff BY ID (View / Edit)
// ========================
router.get(
  '/:id',
  protect,
  allowRoles('Owner', 'Staff', 'Doctor'),
  controller.getStaffById
);

// ========================
// UPDATE Staff
// ========================
router.put(
  '/:id',
  protect,
  allowRoles('Owner'),
  controller.updateStaff
);

// ========================
// DELETE Staff
// ========================
router.delete(
  '/:id',
  protect,
  allowRoles('Owner'),
  controller.deleteStaff
);

module.exports = router;
