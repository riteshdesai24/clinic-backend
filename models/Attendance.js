const mongoose = require('mongoose');

const AttendanceSchema = new mongoose.Schema(
  {
    clinicId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Clinic',
      required: true,
    },

    staffId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },

    date: {
      // Stored as YYYY-MM-DD string for easy day-level querying
      type: String,
      required: true,
      match: /^\d{4}-\d{2}-\d{2}$/,
    },

    clockIn: {
      type: Date,
      default: null,
    },

    clockOut: {
      type: Date,
      default: null,
    },

    // Total working minutes for the day (set on clock-out)
    durationMinutes: {
      type: Number,
      default: null,
      min: 0,
    },

    status: {
      type: String,
      enum: ['PRESENT', 'ABSENT', 'HALF_DAY', 'LATE', 'ON_LEAVE'],
      default: 'PRESENT',
    },

    leaveRequestId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'LeaveRequest',
      default: null,
    },

    leavePortion: {
      type: String,
      enum: ['NONE', 'FULL', 'FIRST_HALF', 'SECOND_HALF'],
      default: 'NONE',
    },

    shiftTimezone: {
      type: String,
      trim: true,
      default: 'Asia/Kolkata',
    },

    isOvernight: {
      type: Boolean,
      default: false,
    },

    missedCheckoutFlag: {
      type: Boolean,
      default: false,
    },

    correctedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },

    correctedAt: {
      type: Date,
      default: null,
    },

    note: {
      type: String,
      default: '',
      trim: true,
      maxlength: 500,
    },
  },
  { timestamps: true }
);

// One record per staff per day per clinic
AttendanceSchema.index({ clinicId: 1, staffId: 1, date: 1 }, { unique: true });
AttendanceSchema.index({ clinicId: 1, date: 1, status: 1 });

module.exports = mongoose.model('Attendance', AttendanceSchema);
