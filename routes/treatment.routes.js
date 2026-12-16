const r = require('express').Router();
const c = require('../controllers/treatment.controller');
const Treatment = require('../models/Treatment');
const attachmentUpload = require('../middlewares/attachmentUpload');
const createAttachmentController = require('../controllers/recordAttachment.controller');
const { protect, allowRoles } = require('../middlewares/auth');
const attachments = createAttachmentController(Treatment, 'treatment');

r.use(protect, allowRoles('ADMIN', 'STAFF', 'DOCTOR'));

// Create
r.post('/', c.create);
r.post('/:id/attachments', attachmentUpload, attachments.upload);
r.get('/:id/attachments', attachments.list);
r.get('/:id/attachments/:attachmentId', attachments.download);
r.get('/:id/attachments/:attachmentId/preview', attachments.preview);
r.delete('/:id/attachments/:attachmentId', attachments.remove);

// List
r.get('/autocomplete', c.autocomplete);
r.get('/', c.getAll);

// Get treatments for a specific doctor (dentist)
r.get('/doctor/:doctorId', c.getByDoctor);

// Detail
r.get('/:id', c.getById);

// Update
r.put('/:id', c.update);

// Delete
r.delete('/:id', c.remove);

module.exports = r;
