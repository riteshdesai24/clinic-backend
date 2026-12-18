const workbook = require('../controllers/listWorkbook.controller');
const router = require('express').Router();

const doctorCtrl = require('../controllers/doctor.controller');
const User = require('../models/User');
const attachmentUpload = require('../middlewares/attachmentUpload');
const profilePictureUpload = require('../middlewares/profilePictureUpload');
const createAttachmentController = require('../controllers/recordAttachment.controller');
const { protect, allowRoles } = require('../middlewares/auth');

const Doctor = {
  findOne: (query) => User.findOne({ ...query, role: { IN: ['Doctor', 'Owner', 'Owner and Doctor'] } })
};
const attachments = createAttachmentController(Doctor, 'doctor');

// Login required
router.use(protect);

// Clinic founders manage doctor accounts
router.post('/', allowRoles('Owner','Staff'), profilePictureUpload, doctorCtrl.create);
router.put('/:id', allowRoles('Owner'), profilePictureUpload, doctorCtrl.update);
router.delete('/:id', allowRoles('Owner'), doctorCtrl.remove);

// Owner + Staff + Doctor can view
router.get('/export', allowRoles('Owner', 'Staff', 'Doctor'), workbook.exportDoctors);
router.post('/import', allowRoles('Owner'), workbook.upload, workbook.importDoctors);
router.get('/autocomplete', allowRoles('Owner', 'Staff', 'Doctor'), doctorCtrl.autocomplete);
router.post('/:id/attachments', allowRoles('Owner', 'Staff', 'Doctor'), attachmentUpload, attachments.upload);
router.get('/:id/attachments', allowRoles('Owner', 'Staff', 'Doctor'), attachments.list);
router.get('/:id/attachments/:attachmentId', allowRoles('Owner', 'Staff', 'Doctor'), attachments.download);
router.get('/:id/attachments/:attachmentId/preview', allowRoles('Owner', 'Staff', 'Doctor'), attachments.preview);
router.delete('/:id/attachments/:attachmentId', allowRoles('Owner', 'Staff', 'Doctor'), attachments.remove);
router.get('/', allowRoles('Owner', 'Staff', 'Doctor'), doctorCtrl.list);
router.get('/:id', allowRoles('Owner', 'Staff', 'Doctor'), doctorCtrl.getById);

module.exports = router;
