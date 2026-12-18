const { Table, define, Id } = require('../db/model');

const TreatmentTypeSchema = new Table(
  {
    enteredBy: { type: Id, immutable: true },
    owner_id: {
      type: Id,
      ref: 'User', // ✅ Owner user = clinic
      index: true
    },

    name: {
      type: String,
      required: true,
      trim: true
    },

    treatmentCategoryId: { type: Id, ref: 'TreatmentCategory' },
    codeType: { type: String, enum: ['HS', 'SA'] },
    code: { type: String, trim: true },
    perUnit: { type: Boolean, default: true },
    taxRate: { type: Number, min: 0, max: 100 },

    usualSittings: { type: Number, min: 1, default: 1, validate: Number.isSafeInteger },
    treatmentCode: { type: String, trim: true },
    smsEnabled: { type: Boolean, default: false },
    whatsappEnabled: { type: Boolean, default: false },
    labTaskApplicable: { type: Boolean, default: false },

    description: {
      type: String,
      trim: true
    },

    duration: {
      type: Number, // in minutes
      min: 0
    },

    price: {
      type: Number,
      min: 0
    },

    workbookDetails: {
      sms: Boolean,
      whatsapp: Boolean,
      labTaskApplicable: Boolean,
      totalCharges: { type: Number, min: 0 },
      sourceCreatedAt: Date,
      sourceCreatedBy: String,
      sourceUpdatedAt: Date,
      sourceUpdatedBy: String,
      notes: String
    },

    status: {
      type: String,
      enum: ['ACTIVE', 'INACTIVE'],
      default: 'ACTIVE',
      index: true
    }
  },
  { timestamps: true }
);

module.exports = define('TreatmentType', TreatmentTypeSchema);
