const { Table, define, Id } = require('../db/model');

const AttachmentSchema = new Table(
  {
    owner_id: {
      type: Id,
      ref: 'User',
      required: true,
      index: true
    },
    recordType: {
      type: String,
      enum: ['appointment', 'treatment', 'patient', 'doctor', 'staff', 'leave'],
      required: true
    },
    recordId: {
      type: Id,
      required: true,
      index: true
    },
    documentType: {
      type: String,
      trim: true,
      maxlength: 100
    },
    originalName: {
      type: String,
      required: true,
      maxlength: 255
    },
    contentType: {
      type: String,
      required: true
    },
    size: {
      type: Number,
      required: true,
      min: 1
    },
    uploadedBy: {
      type: Id,
      ref: 'User',
      required: true
    },
    storageKey: {
      type: String,
      trim: true
    },
    content: {
      type: Buffer,
      select: false
    }
  },
  { timestamps: true }
);

AttachmentSchema.index({ owner_id: 1, recordType: 1, recordId: 1 });

module.exports = define('Attachment', AttachmentSchema);
