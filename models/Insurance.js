const mongoose = require('mongoose');

const insuranceSchema = new mongoose.Schema(
  {
    clinicId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    insuranceCompany: {
      type: String,
      trim: true
    },
    insuranceSubCompany: {
      type: String,
      trim: true
    },
    insurancePolicy: {
      type: String,
      trim: true,
    },
    insuranceIdNumber: {
      type: String,
      trim: true
    },
    companyName: {
      type: String,
      trim: true
    },
    policyNumber: {
      type: String,
      trim: true
    },
    patientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Patient'
    },
    coverageType: {
      type: String,
      trim: true
    },
    coverageAmount: {
      type: Number,
      min: 0
    },
    planType: {
      type: String,
      trim: true
    },
    premiumAmount: {
      type: Number,
      min: 0
    },
    startDate: {
      type: Date
    },
    endDate: {
      type: Date
    },
    holderName: {
      type: String,
      trim: true
    },
    contactEmail: {
      type: String,
      trim: true,
      lowercase: true
    },
    contactPhone: {
      type: String,
      trim: true
    },
    address: {
      type: String,
      trim: true
    },
    status: {
      type: String,
      enum: ['ACTIVE', 'INACTIVE', 'EXPIRED', 'PENDING'],
      default: 'ACTIVE'
    },
    notes: {
      type: String,
      trim: true
    }
  },
  { timestamps: true }
);

insuranceSchema.index(
  { clinicId: 1, insurancePolicy: 1 },
  { unique: true, partialFilterExpression: { insurancePolicy: { $type: 'string' } } }
);

module.exports = mongoose.model('Insurance', insuranceSchema);
