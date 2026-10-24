const router = require('express').Router();
const controller = require('../controllers/staff.controller');
const { protect, allowRoles } = require('../middlewares/auth');
const User = require('../models/User');
const attachmentUpload = require('../middlewares/attachmentUpload');
const createAttachmentController = require('../controllers/recordAttachment.controller');

const Staff = { findOne: (query) => User.findOne({ ...query, role: 'STAFF' }) };
const attachments = createAttachmentController(Staff, 'staff');

// ========================
// CREATE STAFF
// ========================
router.post(
  '/',
  protect,
  allowRoles('ADMIN', 'STAFF', 'DOCTOR'),
  controller.createStaff
);

// ========================
// LIST STAFF
// ========================
router.get(
  '/autocomplete',
  protect,
  allowRoles('ADMIN', 'STAFF', 'DOCTOR'),
  controller.autocomplete
);

router.get(
  '/',
  protect,
  allowRoles('ADMIN', 'STAFF', 'DOCTOR'),
  controller.listStaff
);

// ========================
// STAFF DOCUMENTS
// ========================
router.post('/:id/attachments', protect, allowRoles('ADMIN', 'STAFF', 'DOCTOR'), attachmentUpload, attachments.upload);
router.get('/:id/attachments', protect, allowRoles('ADMIN', 'STAFF', 'DOCTOR'), attachments.list);
router.get('/:id/attachments/:attachmentId', protect, allowRoles('ADMIN', 'STAFF', 'DOCTOR'), attachments.download);
router.get('/:id/attachments/:attachmentId/preview', protect, allowRoles('ADMIN', 'STAFF', 'DOCTOR'), attachments.preview);
router.delete('/:id/attachments/:attachmentId', protect, allowRoles('ADMIN', 'STAFF', 'DOCTOR'), attachments.remove);

// GET STAFF BY ID (View / Edit)
// ========================
router.get(
  '/:id',
  protect,
  allowRoles('ADMIN', 'STAFF', 'DOCTOR'),
  controller.getStaffById
);

// ========================
// UPDATE STAFF
// ========================
router.put(
  '/:id',
  protect,
  allowRoles('ADMIN', 'STAFF', 'DOCTOR'),
  controller.updateStaff
);

// ========================
// DELETE STAFF
// ========================
router.delete(
  '/:id',
  protect,
  allowRoles('ADMIN'),
  controller.deleteStaff
);

module.exports = router;
