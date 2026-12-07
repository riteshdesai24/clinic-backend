const mongoose = require('mongoose');

const ClinicSchema = new mongoose.Schema(
  {
    ownerUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      unique: true,
      index: true
    },

    name: {
      type: String,
      trim: true
    },

    phone: {
      type: String,
      trim: true
    },
    pincode: { type: String, trim: true },
    clinicLogo: { type: String, trim: true },
    logoContentType: { type: String, select: false },
    logoContent: { type: Buffer, select: false },
    logoUpdatedAt: Date,

    email: {
      type: String,
      lowercase: true,
      trim: true
    },

    address: {
      street: { type: String, trim: true },
      city:   { type: String, trim: true },
      state:  { type: String, trim: true },
      zip:    { type: String, trim: true },
      country:{ type: String, trim: true, default: 'India' }
    },

    plan: {
      type: String,
      enum: ['FREE', 'SILVER', 'GOLD', 'BRONZE', 'PLATINUM'],
      default: 'FREE'
    },

    isActive: {
      type: Boolean,
      default: true
    },

    // 🔄 For future plan/billing system
    planActivatedAt: {
      type: Date,
      default: Date.now
    },

    planExpiresAt: {
      type: Date
    }
  },
  { timestamps: true }
);

ClinicSchema.index(
  { email: 1 },
  { unique: true, partialFilterExpression: { email: { $type: 'string' } } }
);

module.exports = mongoose.model('Clinic', ClinicSchema);
