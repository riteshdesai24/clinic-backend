const mongoose = require('mongoose');

const LeaveRequestSchema = new mongoose.Schema(
  {
    clinicId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    staffId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    leaveType: {
      type: String,
      enum: ['CASUAL', 'SICK', 'PAID', 'UNPAID', 'OTHERS'],
      required: true,
    },
    durationMode: {
      type: String,
      enum: ['FULL_DAY', 'HALF_DAY', 'MULTI_DAY'],
      required: true,
    },
    halfDaySession: {
      type: String,
      enum: ['FIRST_HALF', 'SECOND_HALF'],
      default: null,
    },
    startDate: {
      type: String,
      required: true,
      match: [/^\d{4}-\d{2}-\d{2}$/, 'startDate must be YYYY-MM-DD'],
    },
    endDate: {
      type: String,
      required: true,
      match: [/^\d{4}-\d{2}-\d{2}$/, 'endDate must be YYYY-MM-DD'],
    },
    billableDays: {
      type: Number,
      required: true,
      min: 0.5,
    },
    workingDates: {
      type: [String],
      required: true,
      validate: [(v) => Array.isArray(v) && v.length > 0, 'At least one working date is required'],
    },
    reason: {
      type: String,
      required: true,
      trim: true,
      maxlength: 1000,
    },
    status: {
      type: String,
      enum: ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'],
      default: 'PENDING',
      index: true,
    },
    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    reviewedAt: {
      type: Date,
      default: null,
    },
    reviewComment: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: '',
    },
  },
  { timestamps: true }
);

LeaveRequestSchema.index({ clinicId: 1, staffId: 1, startDate: 1, endDate: 1 });
LeaveRequestSchema.index({ clinicId: 1, status: 1, createdAt: -1 });

module.exports = mongoose.model('LeaveRequest', LeaveRequestSchema);
