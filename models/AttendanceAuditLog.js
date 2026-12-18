const { Table, define, Id } = require('../db/model');

const AttendanceAuditLogSchema = new Table(
  {
    owner_id: {
      type: Id,
      ref: 'User',
      required: true,
      index: true,
    },
    entityType: {
      type: String,
      enum: ['ATTENDANCE', 'LEAVE_REQUEST', 'LEAVE_POLICY', 'HOLIDAY'],
      required: true,
    },
    entityId: {
      type: Id,
      required: true,
      index: true,
    },
    targetUserId: {
      type: Id,
      ref: 'User',
      default: null,
    },
    actorUserId: {
      type: Id,
      ref: 'User',
      required: true,
    },
    action: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
    },
    beforeState: {
      type: Object,
      default: null,
    },
    afterState: {
      type: Object,
      default: null,
    },
    reason: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: '',
    },
  },
  { timestamps: true }
);

AttendanceAuditLogSchema.index({ owner_id: 1, createdAt: -1 });

module.exports = define('AttendanceAuditLog', AttendanceAuditLogSchema);
