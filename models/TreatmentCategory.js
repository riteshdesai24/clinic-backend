const { Table, define, Id } = require('../db/model');

const schema = new Table({
  enteredBy: { type: Id, immutable: true },
    owner_id: { type: Id, ref: 'User', required: true },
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

schema.index({ owner_id: 1, name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });

module.exports = define('TreatmentCategory', schema);
