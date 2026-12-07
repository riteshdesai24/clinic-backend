const fs = require('fs');
const path = require('path');
const Attachment = require('../models/Attachment');

const uploadDirectory = path.resolve(process.env.DOCUMENT_UPLOAD_DIR || path.join(__dirname, '..', 'uploads', 'documents'));

module.exports = async ({ clinicId, recordType, recordId, attachmentId }) => {
  const query = { clinicId, recordType, recordId };
  if (attachmentId) query._id = attachmentId;
  const attachments = await Attachment.find(query).select('storageKey').lean();
  await Attachment.deleteMany(query);
  await Promise.allSettled(attachments
    .filter((attachment) => attachment.storageKey && path.basename(attachment.storageKey) === attachment.storageKey)
    .map((attachment) => fs.promises.unlink(path.resolve(uploadDirectory, attachment.storageKey))));
};
