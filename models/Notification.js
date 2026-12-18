const { Table, define, Id } = require('../db/model');

const NotificationSchema = new Table(
  {
    owner_id: {
      type: Id,
      ref: 'User',
      required: true,
      index: true,
    },
    userId: {
      type: Id,
      ref: 'User',
      required: true,
      index: true,
    },
    type: {
      type: String,
      enum: [
        'LEAVE_SUBMITTED',
        'LEAVE_APPROVED',
        'LEAVE_REJECTED',
        'LEAVE_CANCELLED',
        'ATTENDANCE_CORRECTED',
        'MISSED_CHECKOUT',
      ],
      required: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 160,
    },
    message: {
      type: String,
      required: true,
      trim: true,
      maxlength: 500,
    },
    entityType: {
      type: String,
      trim: true,
      default: '',
    },
    entityId: {
      type: Id,
      default: null,
    },
    isRead: {
      type: Boolean,
      default: false,
    },
  },
  { timestamps: true }
);

NotificationSchema.index({ owner_id: 1, userId: 1, isRead: 1, createdAt: -1 });

module.exports = define('Notification', NotificationSchema);
