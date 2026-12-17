const mongoose = require('mongoose');

const BalanceBucketsSchema = (defaultVal = 0) => new mongoose.Schema(
  {
    CASUAL: { type: Number, min: 0, default: defaultVal },
    SICK: { type: Number, min: 0, default: defaultVal },
    PAID: { type: Number, min: 0, default: defaultVal },
    UNPAID: { type: Number, min: 0, default: defaultVal },
    OTHERS: { type: Number, min: 0, default: defaultVal },
  },
  { _id: false }
);

const LeaveBalanceSchema = new mongoose.Schema(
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
    year: {
      type: Number,
      required: true,
      min: 2020,
      max: 2100,
    },
    allowances: {
      type: BalanceBucketsSchema(0),
      default: () => ({ CASUAL: 12, SICK: 10, PAID: 15, UNPAID: 30, OTHERS: 5 }),
    },
    used: {
      type: BalanceBucketsSchema(0),
      default: () => ({}),
    },
    pending: {
      type: BalanceBucketsSchema(0),
      default: () => ({}),
    },
  },
  { timestamps: true }
);

LeaveBalanceSchema.index({ clinicId: 1, staffId: 1, year: 1 }, { unique: true });

module.exports = mongoose.model('LeaveBalance', LeaveBalanceSchema);
