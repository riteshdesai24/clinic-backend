const workbook = require('../controllers/listWorkbook.controller');
const r = require('express').Router();
const c = require('../controllers/patient.controller');
const { protect, allowRoles } = require('../middlewares/auth');
const Patient = require('../models/Patient');
const attachmentUpload = require('../middlewares/attachmentUpload');
const createAttachmentController = require('../controllers/recordAttachment.controller');
const attachments = createAttachmentController(Patient, 'patient');

r.post('/', protect, allowRoles('Owner', 'Staff', 'Doctor'), c.create);
r.get('/autocomplete', protect, allowRoles('Owner', 'Staff', 'Doctor'), c.autocomplete);
r.post('/:id/attachments', protect, allowRoles('Owner', 'Staff', 'Doctor'), attachmentUpload, attachments.upload);
r.get('/:id/attachments', protect, allowRoles('Owner', 'Staff', 'Doctor'), attachments.list);
r.get('/:id/attachments/:attachmentId', protect, allowRoles('Owner', 'Staff', 'Doctor'), attachments.download);
r.get('/:id/attachments/:attachmentId/preview', protect, allowRoles('Owner', 'Staff', 'Doctor'), attachments.preview);
r.delete('/:id/attachments/:attachmentId', protect, allowRoles('Owner', 'Staff', 'Doctor'), attachments.remove);
r.get('/', protect, allowRoles('Owner', 'Staff', 'Doctor'), c.getAll);
r.get('/export', protect, allowRoles('Owner', 'Staff', 'Doctor'), workbook.exportPatients);
r.get('/import/template', protect, allowRoles('Owner', 'Staff', 'Doctor'), workbook.patientTemplate);
r.post('/import/preview', protect, allowRoles('Owner', 'Staff', 'Doctor'), workbook.upload, workbook.previewPatients);
r.post('/import', protect, allowRoles('Owner', 'Staff', 'Doctor'), workbook.upload, workbook.importPatients);
r.get('/:id', protect, allowRoles('Owner', 'Staff', 'Doctor'), c.getById);
r.put('/:id', protect, allowRoles('Owner', 'Staff', 'Doctor'), c.update);
r.delete('/:id', protect, allowRoles('Owner'), c.remove);

module.exports = r;
