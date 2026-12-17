const mongoose = require('mongoose');

const HolidaySchema = new mongoose.Schema(
  {
    clinicId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    date: {
      type: String,
      required: true,
      match: [/^\d{4}-\d{2}-\d{2}$/, 'Holiday date must be in YYYY-MM-DD format'],
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    type: {
      type: String,
      enum: ['PUBLIC', 'NATIONAL', 'CLINIC'],
      default: 'CLINIC',
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true }
);

HolidaySchema.index({ clinicId: 1, date: 1 }, { unique: true });

module.exports = mongoose.model('Holiday', HolidaySchema);
