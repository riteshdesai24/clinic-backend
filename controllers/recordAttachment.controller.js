const mongoose = require('mongoose');
const Attachment = require('../models/Attachment');
const logger = require('../utils/logger');
const removeRecordAttachments = require('../utils/removeRecordAttachments');
const { isClinicAdminRole } = require('../utils/clinicAdminRoles');
const { getOrCreatePolicy, computeCapabilities } = require('../utils/attendancePolicy');
const User = require('../models/User');
const fs = require('fs');
const path = require('path');

const uploadDirectory = path.resolve(process.env.DOCUMENT_UPLOAD_DIR || path.join(__dirname, '..', 'uploads', 'documents'));

const removeUploadedFiles = async (files = []) => Promise.allSettled(
  files.map((file) => fs.promises.unlink(file.path))
);

const sendAttachment = (attachment, res, disposition) => {
  const safeName = attachment.originalName.replace(/["\\\r\n]/g, '_');
  const isSvg = attachment.contentType === 'image/svg+xml';
  res.set('Content-Type', attachment.contentType);
  res.set('Content-Length', attachment.size);
  res.set('Content-Disposition', `${isSvg ? 'attachment' : disposition}; filename="${safeName}"`);
  res.set('X-Content-Type-Options', 'nosniff');
  if (isSvg) res.set('Content-Security-Policy', "default-src 'none'; sandbox");

  if (!attachment.storageKey) return res.send(attachment.content);
  if (path.basename(attachment.storageKey) !== attachment.storageKey) {
    return res.status(404).json({ success: false, message: 'Attachment file not found' });
  }
  const filePath = path.resolve(uploadDirectory, attachment.storageKey);
  const stream = fs.createReadStream(filePath);
  stream.on('error', (error) => {
    logger.error('Attachment file read error', { error: error.message });
    if (!res.headersSent) res.status(404).json({ success: false, message: 'Attachment file not found' });
    else res.destroy(error);
  });
  stream.pipe(res);
  return undefined;
};

const attachmentData = (attachment) => ({
  id: attachment._id,
  originalName: attachment.originalName,
  documentType: attachment.documentType || '',
  contentType: attachment.contentType,
  size: attachment.size,
  uploadedBy: attachment.uploadedBy,
  createdAt: attachment.createdAt
});

module.exports = (RecordModel, recordType) => {
  const findRecord = async (req, { ownerOnly = false } = {}) => {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return null;
    const query = { _id: req.params.id, clinicId: req.clinicId };
    if ((recordType === 'appointment' || recordType === 'treatment') && req.user.role === 'DOCTOR') {
      query.doctorId = req.user._id;
    }
    if (recordType === 'leave') {
      if (ownerOnly) {
        if (!isClinicAdminRole(req.user.role)) query.staffId = req.user._id;
        return RecordModel.findOne(query);
      }
      const doc = await RecordModel.findOne(query);
      if (!doc) return null;
      if (isClinicAdminRole(req.user.role) || String(doc.staffId) === String(req.user._id)) return doc;
      if (req.user.role === 'DOCTOR') {
        const policy = await getOrCreatePolicy(req.clinicId);
        const caps = computeCapabilities(req.user, policy);
        if (caps.canApproveLeave || caps.canViewTeamAttendance) {
          const owner = await User.findOne({ _id: doc.staffId, clinicId: req.clinicId }).select('role').lean();
          if (owner?.role === 'STAFF') return doc;
        }
      }
      return null;
    }
    return RecordModel.findOne(query);
  };
  const attachmentUrl = (recordId, attachmentId) => {
    const resource = recordType === 'appointment' ? 'appointments'
      : recordType === 'patient' ? 'patients'
        : recordType === 'doctor' ? 'doctors'
          : recordType === 'staff' ? 'staff'
            : recordType === 'leave' ? 'leaves' : 'treatments';
    return `/api/${resource}/${recordId}/attachments/${attachmentId}`;
  };

  return {
    upload: async (req, res) => {
      try {
        const record = await findRecord(req, { ownerOnly: true });
        if (!record) {
          await removeUploadedFiles(req.files);
          return res.status(mongoose.Types.ObjectId.isValid(req.params.id) ? 404 : 400).json({
            success: false,
            message: mongoose.Types.ObjectId.isValid(req.params.id) ? 'Record not found' : 'Invalid record ID'
          });
        }

        if (!req.files?.length) {
          return res.status(400).json({ success: false, message: 'Select at least one file using the files field' });
        }

        const fileNames = Array.isArray(req.body?.fileName) ? req.body.fileName : [req.body?.fileName];
        const documentTypes = Array.isArray(req.body?.documentType) ? req.body.documentType : [req.body?.documentType];
        if (fileNames.some((name) => name !== undefined && typeof name !== 'string') ||
            documentTypes.some((type) => type !== undefined && typeof type !== 'string')) {
          await removeUploadedFiles(req.files);
          return res.status(400).json({ success: false, message: 'fileName and documentType must be strings' });
        }
        if (fileNames[0] && req.files.length > 1 && fileNames.length === 1) {
          await removeUploadedFiles(req.files);
          return res.status(400).json({ success: false, message: 'Provide one fileName per uploaded file' });
        }
        if (fileNames.some((name) => name && (!String(name).replace(/[\r\n\0]/g, '').trim() || String(name).length > 255))) {
          await removeUploadedFiles(req.files);
          return res.status(400).json({ success: false, message: 'fileName must be between 1 and 255 characters' });
        }

        const attachments = await Attachment.insertMany(req.files.map((file, index) => ({
          clinicId: req.clinicId,
          recordType,
          recordId: record._id,
          documentType: String(documentTypes[index] || documentTypes[0] || '').trim().slice(0, 100),
          originalName: String(fileNames[index] || file.originalname).replace(/[\r\n\0]/g, '').slice(0, 255),
          contentType: file.mimetype,
          size: file.size,
          uploadedBy: req.user._id,
          storageKey: file.filename
        })));

        return res.status(201).json({
          success: true,
          count: attachments.length,
          data: attachments.map((attachment) => ({
            ...attachmentData(attachment),
            downloadUrl: attachmentUrl(record._id, attachment._id),
            previewUrl: `${attachmentUrl(record._id, attachment._id)}/preview`
          }))
        });
      } catch (err) {
        await removeUploadedFiles(req.files);
        logger.error(`Upload ${recordType} attachment error`, { error: err.message, stack: err.stack });
        return res.status(500).json({ success: false, message: 'Unable to upload attachments' });
      }
    },

    list: async (req, res) => {
      try {
        const record = await findRecord(req);
        if (!record) {
          return res.status(mongoose.Types.ObjectId.isValid(req.params.id) ? 404 : 400).json({
            success: false,
            message: mongoose.Types.ObjectId.isValid(req.params.id) ? 'Record not found' : 'Invalid record ID'
          });
        }

        const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
        const query = {
          clinicId: req.clinicId,
          recordType,
          recordId: record._id
        };
        const [attachments, count] = await Promise.all([
          Attachment.find(query)
            .sort({ createdAt: -1, _id: -1 })
            .skip((page - 1) * limit)
            .limit(limit),
          Attachment.countDocuments(query)
        ]);

        return res.json({
          success: true,
          page,
          limit,
          count,
          totalPages: Math.ceil(count / limit),
          data: attachments.map((attachment) => ({
            ...attachmentData(attachment),
            downloadUrl: attachmentUrl(record._id, attachment._id),
            previewUrl: `${attachmentUrl(record._id, attachment._id)}/preview`
          }))
        });
      } catch (err) {
        logger.error(`List ${recordType} attachments error`, { error: err.message, stack: err.stack });
        return res.status(500).json({ success: false, message: 'Unable to list attachments' });
      }
    },

    download: async (req, res) => {
      try {
        const record = await findRecord(req);
        if (!record) {
          return res.status(mongoose.Types.ObjectId.isValid(req.params.id) ? 404 : 400).json({
            success: false,
            message: mongoose.Types.ObjectId.isValid(req.params.id) ? 'Record not found' : 'Invalid record ID'
          });
        }
        if (!mongoose.Types.ObjectId.isValid(req.params.attachmentId)) {
          return res.status(400).json({ success: false, message: 'Invalid attachment ID' });
        }

        const attachment = await Attachment.findOne({
          _id: req.params.attachmentId,
          clinicId: req.clinicId,
          recordType,
          recordId: record._id
        }).select('+content');

        if (!attachment) {
          return res.status(404).json({ success: false, message: 'Attachment not found' });
        }

        return sendAttachment(attachment, res, 'attachment');
      } catch (err) {
        logger.error(`Download ${recordType} attachment error`, { error: err.message, stack: err.stack });
        return res.status(500).json({ success: false, message: 'Unable to download attachment' });
      }
    },

    preview: async (req, res) => {
      try {
        const record = await findRecord(req);
        if (!record) {
          return res.status(mongoose.Types.ObjectId.isValid(req.params.id) ? 404 : 400).json({
            success: false,
            message: mongoose.Types.ObjectId.isValid(req.params.id) ? 'Record not found' : 'Invalid record ID'
          });
        }
        if (!mongoose.Types.ObjectId.isValid(req.params.attachmentId)) {
          return res.status(400).json({ success: false, message: 'Invalid attachment ID' });
        }

        const attachment = await Attachment.findOne({
          _id: req.params.attachmentId,
          clinicId: req.clinicId,
          recordType,
          recordId: record._id
        }).select('+content');
        if (!attachment) return res.status(404).json({ success: false, message: 'Attachment not found' });

        return sendAttachment(attachment, res, 'inline');
      } catch (err) {
        logger.error(`Preview ${recordType} attachment error`, { error: err.message, stack: err.stack });
        return res.status(500).json({ success: false, message: 'Unable to preview attachment' });
      }
    },

    remove: async (req, res) => {
      try {
        const record = await findRecord(req, { ownerOnly: true });
        if (!record) {
          return res.status(mongoose.Types.ObjectId.isValid(req.params.id) ? 404 : 400).json({
            success: false,
            message: mongoose.Types.ObjectId.isValid(req.params.id) ? 'Record not found' : 'Invalid record ID'
          });
        }
        if (!mongoose.Types.ObjectId.isValid(req.params.attachmentId)) {
          return res.status(400).json({ success: false, message: 'Invalid attachment ID' });
        }

        const attachment = await Attachment.findOne({
          _id: req.params.attachmentId,
          clinicId: req.clinicId,
          recordType,
          recordId: record._id
        }).select('storageKey');

        if (!attachment) {
          return res.status(404).json({ success: false, message: 'Attachment not found' });
        }
        await removeRecordAttachments({ clinicId: req.clinicId, recordType, recordId: record._id, attachmentId: attachment._id });

        return res.json({ success: true, message: 'Attachment deleted successfully' });
      } catch (err) {
        logger.error(`Delete ${recordType} attachment error`, { error: err.message, stack: err.stack });
        return res.status(500).json({ success: false, message: 'Unable to delete attachment' });
      }
    }
  };
};
