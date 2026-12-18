const r = require('express').Router();
const c = require('../controllers/appointment.controller');
const Appointment = require('../models/Appointment');
const attachmentUpload = require('../middlewares/attachmentUpload');
const createAttachmentController = require('../controllers/recordAttachment.controller');
const { protect, allowRoles } = require('../middlewares/auth');
const attachments = createAttachmentController(Appointment, 'appointment');

r.post('/', protect, allowRoles('Owner', 'Staff', 'Doctor'), c.create);   // Create
r.get('/calendar', protect, allowRoles('Owner', 'Staff', 'Doctor'), c.getCalendar);
r.post('/:id/attachments', protect, allowRoles('Owner', 'Staff', 'Doctor'), attachmentUpload, attachments.upload);
r.get('/:id/attachments', protect, allowRoles('Owner', 'Staff', 'Doctor'), attachments.list);
r.get('/:id/attachments/:attachmentId', protect, allowRoles('Owner', 'Staff', 'Doctor'), attachments.download);
r.get('/:id/attachments/:attachmentId/preview', protect, allowRoles('Owner', 'Staff', 'Doctor'), attachments.preview);
r.delete('/:id/attachments/:attachmentId', protect, allowRoles('Owner', 'Staff', 'Doctor'), attachments.remove);
r.get('/', protect, allowRoles('Owner', 'Staff', 'Doctor'), c.getAll);   // List
r.get('/:id', protect, allowRoles('Owner', 'Staff', 'Doctor'), c.getById);  // Detail  ← must stay after r.get('/')
r.patch('/:id', protect, allowRoles('Owner','Doctor'), c.update);
r.put('/:id', protect, allowRoles('Owner', 'Staff', 'Doctor'), c.update);   // Update
r.delete('/:id', protect, allowRoles('Owner'), c.remove); // Soft-delete (cancel)

module.exports = r;
