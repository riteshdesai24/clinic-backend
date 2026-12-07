const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  clinicId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  name: { type: String, trim: true, required: true },
  codeType: { type: String, enum: ['HS', 'SA'], required: true },
  code: { type: String, trim: true, default: '' },
  color: { type: String, match: /^#[0-9a-f]{6}$/i, required: true },
  setAppointmentDuration: { type: Boolean, required: true },
  durationMinutes: { type: Number, min: 1, default: null },
  workbookDetails: {
    sms: Boolean,
    whatsapp: Boolean,
    email: Boolean,
    active: Boolean,
    smsWhatsappBeforeHours: { type: Number, min: 0 },
    emailBeforeHours: { type: Number, min: 0 },
    sourceCreatedAt: Date,
    sourceCreatedBy: String,
    sourceUpdatedAt: Date,
    sourceUpdatedBy: String,
    notes: String
  }
}, { timestamps: true });

schema.index({ clinicId: 1, name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });

module.exports = mongoose.model('TreatmentCategory', schema);
