const mongoose = require('mongoose');

const AttachmentSchema = new mongoose.Schema(
  {
    clinicId: {
      type: mongoose.Schema.Types.ObjectId,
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
      type: mongoose.Schema.Types.ObjectId,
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
      type: mongoose.Schema.Types.ObjectId,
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

AttachmentSchema.index({ clinicId: 1, recordType: 1, recordId: 1 });

module.exports = mongoose.model('Attachment', AttachmentSchema);
