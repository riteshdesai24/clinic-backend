const { Table, define, Id } = require('../db/model');

const LEAVE_TYPES = ['CASUAL', 'SICK', 'PAID', 'UNPAID', 'OTHERS'];
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

const AllowanceMapSchema = new Table(
  {
    CASUAL: { type: Number, min: 0, max: 365, default: 12 },
    SICK: { type: Number, min: 0, max: 365, default: 10 },
    PAID: { type: Number, min: 0, max: 365, default: 15 },
    UNPAID: { type: Number, min: 0, max: 365, default: 30 },
    OTHERS: { type: Number, min: 0, max: 365, default: 5 },
  },
  { _id: false }
);

const LeavePolicySchema = new Table(
  {
    owner_id: {
      type: Id,
      ref: 'User',
      required: true,
      unique: true,
      index: true,
    },
    timezone: {
      type: String,
      trim: true,
      default: 'Asia/Kolkata',
    },
    defaultShiftStart: {
      type: String,
      match: [/^(?:[01]\d|2[0-3]):[0-5]\d$/, 'defaultShiftStart must be in HH:MM format'],
      default: '09:00',
    },
    lateGraceMinutes: {
      type: Number,
      min: 0,
      max: 240,
      default: 15,
    },
    halfDayThresholdMinutes: {
      type: Number,
      min: 30,
      max: 720,
      default: 240,
    },
    missedCheckoutHours: {
      type: Number,
      min: 4,
      max: 48,
      default: 14,
    },
    allowOvernightShift: {
      type: Boolean,
      default: true,
    },
    weekendDays: {
      type: [{ type: String, enum: WEEKDAYS }],
      default: ['sun'],
    },
    doctorCanApproveStaffLeave: {
      type: Boolean,
      default: false,
    },
    minCoveragePercent: {
      type: Number,
      min: 0,
      max: 100,
      default: 50,
    },
    enabledLeaveTypes: {
      type: [{ type: String, enum: LEAVE_TYPES }],
      default: [...LEAVE_TYPES],
    },
    documentThresholds: {
      type: Map,
      of: { type: Number, min: 1, max: 30 },
      default: () => ({}),
    },
    annualAllowances: {
      type: AllowanceMapSchema,
      default: () => ({}),
    },
  },
  { timestamps: true }
);

module.exports = define('LeavePolicy', LeavePolicySchema);
module.exports.LEAVE_TYPES = LEAVE_TYPES;
module.exports.WEEKDAYS = WEEKDAYS;
