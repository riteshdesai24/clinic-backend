const mongoose = require('mongoose');
const XLSX = require('xlsx');
const LeaveRequest = require('../models/LeaveRequest');
const LeaveBalance = require('../models/LeaveBalance');
const Attendance = require('../models/Attendance');
const Holiday = require('../models/Holiday');
const User = require('../models/User');
const { LEAVE_TYPES } = require('../models/LeavePolicy');
const logger = require('../utils/logger');
const {
  isValidDateString,
  formatDateInTimezone,
  shiftDateString,
  getOrCreatePolicy,
  calculateLeaveWorkingDates,
  groupDaysByYear,
  getOrCreateLeaveBalance,
  formatBalanceSummary,
  computeCapabilities,
  recordAuditLog,
  createNotifications,
  safeExportCell,
} = require('../utils/attendancePolicy');

const DURATION_MODES = ['FULL_DAY', 'HALF_DAY', 'MULTI_DAY'];
const HALF_DAY_SESSIONS = ['FIRST_HALF', 'SECOND_HALF'];
const LEAVE_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'];

function hasDateOverlap(reqA, reqB) {
  const datesB = new Set(reqB.workingDates || []);
  for (const d of reqA.workingDates || []) {
    if (!datesB.has(d)) continue;
    if (reqA.durationMode === 'HALF_DAY' && reqB.durationMode === 'HALF_DAY') {
      if (reqA.halfDaySession === reqB.halfDaySession) return true;
      continue;
    }
    return true;
  }
  return false;
}

async function reservePendingBalance({ clinicId, staffId, leaveType, byYear, policy }) {
  const applied = [];
  for (const [year, days] of byYear.entries()) {
    await getOrCreateLeaveBalance({ clinicId, staffId, year, policy });
    const updated = await LeaveBalance.findOneAndUpdate(
      {
        clinicId,
        staffId,
        year,
        $expr: {
          $gte: [
            { $subtract: [`$allowances.${leaveType}`, { $add: [`$used.${leaveType}`, `$pending.${leaveType}`] }] },
            days,
          ],
        },
      },
      { $inc: { [`pending.${leaveType}`]: days } },
      { returnDocument: 'after' }
    );
    if (!updated) {
      for (const rollback of applied) {
        await LeaveBalance.updateOne(
          { clinicId, staffId, year: rollback.year },
          { $inc: { [`pending.${leaveType}`]: -rollback.days } }
        );
      }
      return { ok: false, year, requested: days };
    }
    applied.push({ year, days });
  }
  return { ok: true };
}

async function releasePendingBalance({ clinicId, staffId, leaveType, byYear }) {
  for (const [year, days] of byYear.entries()) {
    await LeaveBalance.updateOne(
      { clinicId, staffId, year },
      { $inc: { [`pending.${leaveType}`]: -days } }
    );
  }
}

/**
 * POST /api/leaves
 * Staff / Doctor / Admin / Owner applies for leave
 */
exports.applyLeave = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const staffId = req.user._id;
    const policy = await getOrCreatePolicy(clinicId);

    const { leaveType, durationMode, halfDaySession, startDate, endDate, reason } = req.body;
    if (typeof leaveType !== 'string' || !LEAVE_TYPES.includes(leaveType)) {
      return res.status(400).json({ success: false, message: `leaveType must be one of: ${LEAVE_TYPES.join(', ')}` });
    }
    if (Array.isArray(policy.enabledLeaveTypes) && !policy.enabledLeaveTypes.includes(leaveType)) {
      return res.status(400).json({ success: false, message: `${leaveType} leave is disabled by clinic policy` });
    }
    if (typeof durationMode !== 'string' || !DURATION_MODES.includes(durationMode)) {
      return res.status(400).json({ success: false, message: `durationMode must be one of: ${DURATION_MODES.join(', ')}` });
    }
    if (durationMode === 'HALF_DAY' && (typeof halfDaySession !== 'string' || !HALF_DAY_SESSIONS.includes(halfDaySession))) {
      return res.status(400).json({ success: false, message: 'halfDaySession must be FIRST_HALF or SECOND_HALF for half-day leave' });
    }
    if (!isValidDateString(startDate)) {
      return res.status(400).json({ success: false, message: 'startDate must be a valid YYYY-MM-DD date' });
    }
    const effectiveEndDate = durationMode === 'MULTI_DAY' ? endDate : startDate;
    if (!isValidDateString(effectiveEndDate)) {
      return res.status(400).json({ success: false, message: 'endDate must be a valid YYYY-MM-DD date' });
    }
    if (typeof reason !== 'string' || !reason.trim()) {
      return res.status(400).json({ success: false, message: 'reason is required' });
    }

    const calc = await calculateLeaveWorkingDates({
      clinicId,
      startDate,
      endDate: effectiveEndDate,
      durationMode,
      user: req.user,
      policy,
    });
    if (calc.error) return res.status(400).json({ success: false, message: calc.error });
    if (calc.billableDays <= 0 || !calc.workingDates.length) {
      return res.status(400).json({
        success: false,
        message: 'Selected dates contain no working days (only weekends or clinic holidays)',
      });
    }

    // Overlap check against existing PENDING or APPROVED requests
    const candidates = await LeaveRequest.find({
      clinicId,
      staffId,
      status: { $in: ['PENDING', 'APPROVED'] },
      startDate: { $lte: effectiveEndDate },
      endDate: { $gte: startDate },
    }).lean();

    const candidateReq = { durationMode, halfDaySession: durationMode === 'HALF_DAY' ? halfDaySession : null, workingDates: calc.workingDates };
    if (candidates.some((c) => hasDateOverlap(candidateReq, c))) {
      return res.status(409).json({
        success: false,
        message: 'Overlapping or duplicate leave request already exists for selected dates',
      });
    }

    // Prevent full-day leave if already clocked in on any target working date
    if (durationMode !== 'HALF_DAY') {
      const punchedAttendance = await Attendance.findOne({
        clinicId,
        staffId,
        date: { $in: calc.workingDates },
        clockIn: { $ne: null },
      }).lean();
      if (punchedAttendance) {
        return res.status(409).json({
          success: false,
          message: `Attendance already clocked in on ${punchedAttendance.date}; cannot apply full-day leave`,
        });
      }
    }

    const byYear = groupDaysByYear(calc.workingDates, durationMode);
    const reserve = await reservePendingBalance({ clinicId, staffId, leaveType, byYear, policy });
    if (!reserve.ok) {
      return res.status(400).json({
        success: false,
        message: `Insufficient ${leaveType} leave balance for ${reserve.year}`,
      });
    }

    let leave;
    try {
      leave = await LeaveRequest.create({
        clinicId,
        staffId,
        leaveType,
        durationMode,
        halfDaySession: durationMode === 'HALF_DAY' ? halfDaySession : null,
        startDate,
        endDate: effectiveEndDate,
        billableDays: calc.billableDays,
        workingDates: calc.workingDates,
        reason: reason.trim(),
        status: 'PENDING',
      });
    } catch (createErr) {
      await releasePendingBalance({ clinicId, staffId, leaveType, byYear });
      throw createErr;
    }

    // Notify clinic approvers
    const approverRoles = policy.doctorCanApproveStaffLeave && req.user.role === 'STAFF'
      ? ['ADMIN', 'ADMIN_DOCTOR', 'DOCTOR']
      : ['ADMIN', 'ADMIN_DOCTOR'];
    const approvers = await User.find({
      $or: [
        { clinicId, role: { $in: approverRoles }, isActive: true, isDeleted: { $ne: true } },
        { _id: clinicId, role: { $in: ['ADMIN', 'ADMIN_DOCTOR'] }, isActive: true, isDeleted: { $ne: true } },
      ],
      _id: { $ne: staffId },
    }).select('_id').lean();

    await createNotifications(approvers.map((a) => ({
      clinicId,
      userId: a._id,
      type: 'LEAVE_SUBMITTED',
      title: 'New leave request',
      message: `${req.user.staffname || req.user.email} requested ${calc.billableDays} day(s) of ${leaveType} leave (${startDate}).`,
      entityType: 'LEAVE_REQUEST',
      entityId: leave._id,
    })));

    await recordAuditLog({
      clinicId,
      entityType: 'LEAVE_REQUEST',
      entityId: leave._id,
      targetUserId: staffId,
      actorUserId: staffId,
      action: 'LEAVE_APPLIED',
      afterState: { leaveType, durationMode, startDate, endDate: effectiveEndDate, billableDays: calc.billableDays },
      reason: leave.reason,
    });

    return res.status(201).json({
      success: true,
      message: 'Leave request submitted successfully',
      calculation: {
        billableDays: calc.billableDays,
        workingDates: calc.workingDates,
        skippedWeekends: calc.skippedWeekends,
        skippedHolidays: calc.skippedHolidays,
      },
      data: leave,
    });
  } catch (err) {
    logger.error('Apply Leave Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * GET /api/leaves/balances/me?year=YYYY
 */
exports.getMyBalances = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const policy = await getOrCreatePolicy(clinicId);
    const currentYear = Number(formatDateInTimezone(new Date(), policy.timezone).slice(0, 4));
    const year = req.query.year === undefined ? currentYear : Number(req.query.year);
    if (!Number.isInteger(year) || year < 2020 || year > 2100) {
      return res.status(400).json({ success: false, message: 'Invalid year' });
    }
    const bal = await getOrCreateLeaveBalance({ clinicId, staffId: req.user._id, year, policy });
    return res.json({
      success: true,
      year,
      balances: formatBalanceSummary(bal),
    });
  } catch (err) {
    logger.error('Get My Leave Balances Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * GET /api/leaves/me
 */
exports.getMyLeaves = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const query = { clinicId, staffId: req.user._id };
    if (req.query.status !== undefined) {
      if (typeof req.query.status !== 'string' || !LEAVE_STATUSES.includes(req.query.status)) {
        return res.status(400).json({ success: false, message: 'Invalid leave status filter' });
      }
      query.status = req.query.status;
    }
    if (req.query.leaveType !== undefined) {
      if (typeof req.query.leaveType !== 'string' || !LEAVE_TYPES.includes(req.query.leaveType)) {
        return res.status(400).json({ success: false, message: 'Invalid leaveType filter' });
      }
      query.leaveType = req.query.leaveType;
    }
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const [data, count] = await Promise.all([
      LeaveRequest.find(query)
        .populate('reviewedBy', 'staffname email role')
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      LeaveRequest.countDocuments(query),
    ]);
    return res.json({ success: true, page, limit, count, totalPages: Math.ceil(count / limit), data });
  } catch (err) {
    logger.error('Get My Leaves Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * PUT /api/leaves/:id
 * Edit own PENDING leave request
 */
exports.editLeave = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid leave request ID' });
    }
    const existing = await LeaveRequest.findOne({ _id: req.params.id, clinicId, staffId: req.user._id });
    if (!existing) return res.status(404).json({ success: false, message: 'Leave request not found' });
    if (existing.status !== 'PENDING') {
      return res.status(409).json({ success: false, message: 'Only PENDING leave requests can be edited' });
    }

    const policy = await getOrCreatePolicy(clinicId);
    const leaveType = req.body.leaveType ?? existing.leaveType;
    const durationMode = req.body.durationMode ?? existing.durationMode;
    const halfDaySession = durationMode === 'HALF_DAY' ? (req.body.halfDaySession ?? existing.halfDaySession) : null;
    const startDate = req.body.startDate ?? existing.startDate;
    const endDate = durationMode === 'MULTI_DAY' ? (req.body.endDate ?? existing.endDate) : startDate;
    const reason = req.body.reason ?? existing.reason;

    if (typeof leaveType !== 'string' || !LEAVE_TYPES.includes(leaveType)) {
      return res.status(400).json({ success: false, message: 'Invalid leaveType' });
    }
    if (typeof durationMode !== 'string' || !DURATION_MODES.includes(durationMode)) {
      return res.status(400).json({ success: false, message: 'Invalid durationMode' });
    }
    if (durationMode === 'HALF_DAY' && !HALF_DAY_SESSIONS.includes(halfDaySession)) {
      return res.status(400).json({ success: false, message: 'halfDaySession must be FIRST_HALF or SECOND_HALF' });
    }
    if (!isValidDateString(startDate) || !isValidDateString(endDate)) {
      return res.status(400).json({ success: false, message: 'Valid startDate and endDate are required' });
    }
    if (typeof reason !== 'string' || !reason.trim()) {
      return res.status(400).json({ success: false, message: 'reason is required' });
    }

    const calc = await calculateLeaveWorkingDates({
      clinicId, startDate, endDate, durationMode, user: req.user, policy,
    });
    if (calc.error) return res.status(400).json({ success: false, message: calc.error });
    if (calc.billableDays <= 0 || !calc.workingDates.length) {
      return res.status(400).json({ success: false, message: 'Selected dates contain no working days' });
    }

    const candidates = await LeaveRequest.find({
      _id: { $ne: existing._id },
      clinicId,
      staffId: req.user._id,
      status: { $in: ['PENDING', 'APPROVED'] },
      startDate: { $lte: endDate },
      endDate: { $gte: startDate },
    }).lean();
    const candidateReq = { durationMode, halfDaySession, workingDates: calc.workingDates };
    if (candidates.some((c) => hasDateOverlap(candidateReq, c))) {
      return res.status(409).json({ success: false, message: 'Updated dates overlap another leave request' });
    }
    if (durationMode !== 'HALF_DAY') {
      const punchedAttendance = await Attendance.findOne({
        clinicId,
        staffId: req.user._id,
        date: { $in: calc.workingDates },
        clockIn: { $ne: null },
      }).lean();
      if (punchedAttendance) {
        return res.status(409).json({
          success: false,
          message: `Attendance already clocked in on ${punchedAttendance.date}; cannot apply full-day leave`,
        });
      }
    }

    const oldByYear = groupDaysByYear(existing.workingDates, existing.durationMode);
    const newByYear = groupDaysByYear(calc.workingDates, durationMode);

    await releasePendingBalance({ clinicId, staffId: req.user._id, leaveType: existing.leaveType, byYear: oldByYear });
    const reserve = await reservePendingBalance({ clinicId, staffId: req.user._id, leaveType, byYear: newByYear, policy });
    if (!reserve.ok) {
      await reservePendingBalance({ clinicId, staffId: req.user._id, leaveType: existing.leaveType, byYear: oldByYear, policy });
      return res.status(400).json({ success: false, message: `Insufficient ${leaveType} leave balance` });
    }

    const beforeState = {
      leaveType: existing.leaveType,
      startDate: existing.startDate,
      endDate: existing.endDate,
      billableDays: existing.billableDays,
    };
    existing.leaveType = leaveType;
    existing.durationMode = durationMode;
    existing.halfDaySession = halfDaySession;
    existing.startDate = startDate;
    existing.endDate = endDate;
    existing.billableDays = calc.billableDays;
    existing.workingDates = calc.workingDates;
    existing.reason = reason.trim();
    await existing.save();

    await recordAuditLog({
      clinicId,
      entityType: 'LEAVE_REQUEST',
      entityId: existing._id,
      targetUserId: req.user._id,
      actorUserId: req.user._id,
      action: 'LEAVE_EDITED',
      beforeState,
      afterState: { leaveType, startDate, endDate, billableDays: calc.billableDays },
    });

    return res.json({ success: true, message: 'Leave request updated', data: existing });
  } catch (err) {
    logger.error('Edit Leave Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * DELETE /api/leaves/:id
 * Withdraw own PENDING leave OR cancel future APPROVED leave
 */
exports.cancelLeave = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid leave request ID' });
    }
    const existing = await LeaveRequest.findOne({ _id: req.params.id, clinicId });
    if (!existing) return res.status(404).json({ success: false, message: 'Leave request not found' });

    const policy = await getOrCreatePolicy(clinicId);
    const caps = computeCapabilities(req.user, policy);
    const isOwner = String(existing.staffId) === String(req.user._id);
    if (!isOwner && !caps.isAdmin) {
      return res.status(403).json({ success: false, message: 'Not authorized to cancel this leave request' });
    }

    if (existing.status === 'PENDING') {
      const updated = await LeaveRequest.findOneAndUpdate(
        { _id: existing._id, clinicId, status: 'PENDING' },
        { $set: { status: 'CANCELLED', reviewedBy: req.user._id, reviewedAt: new Date() } },
        { returnDocument: 'after' }
      );
      if (!updated) return res.status(409).json({ success: false, message: 'Leave request status changed' });

      const byYear = groupDaysByYear(existing.workingDates, existing.durationMode);
      await releasePendingBalance({ clinicId, staffId: existing.staffId, leaveType: existing.leaveType, byYear });

      await recordAuditLog({
        clinicId,
        entityType: 'LEAVE_REQUEST',
        entityId: existing._id,
        targetUserId: existing.staffId,
        actorUserId: req.user._id,
        action: 'LEAVE_WITHDRAWN',
        beforeState: { status: 'PENDING' },
        afterState: { status: 'CANCELLED' },
      });

      return res.json({ success: true, message: 'Leave request withdrawn', data: updated });
    }

    if (existing.status === 'APPROVED') {
      const today = formatDateInTimezone(new Date(), policy.timezone);
      if (existing.startDate < today) {
        return res.status(409).json({ success: false, message: 'Cannot cancel an approved leave that has already started' });
      }
      const updated = await LeaveRequest.findOneAndUpdate(
        { _id: existing._id, clinicId, status: 'APPROVED' },
        { $set: { status: 'CANCELLED', reviewedBy: req.user._id, reviewedAt: new Date() } },
        { returnDocument: 'after' }
      );
      if (!updated) return res.status(409).json({ success: false, message: 'Leave request status changed' });

      const byYear = groupDaysByYear(existing.workingDates, existing.durationMode);
      for (const [year, days] of byYear.entries()) {
        await LeaveBalance.updateOne(
          { clinicId, staffId: existing.staffId, year },
          { $inc: { [`used.${existing.leaveType}`]: -days } }
        );
      }

      // Clean up un-punched ON_LEAVE placeholders and detach half-day references
      await Attendance.deleteMany({
        clinicId,
        staffId: existing.staffId,
        leaveRequestId: existing._id,
        clockIn: null,
      });
      await Attendance.updateMany(
        { clinicId, staffId: existing.staffId, leaveRequestId: existing._id },
        { $set: { leaveRequestId: null, leavePortion: 'NONE' } }
      );

      await createNotifications([{
        clinicId,
        userId: existing.staffId,
        type: 'LEAVE_CANCELLED',
        title: 'Approved leave cancelled',
        message: `Your ${existing.leaveType} leave (${existing.startDate}) was cancelled and balance restored.`,
        entityType: 'LEAVE_REQUEST',
        entityId: existing._id,
      }]);

      await recordAuditLog({
        clinicId,
        entityType: 'LEAVE_REQUEST',
        entityId: existing._id,
        targetUserId: existing.staffId,
        actorUserId: req.user._id,
        action: 'APPROVED_LEAVE_CANCELLED',
        beforeState: { status: 'APPROVED' },
        afterState: { status: 'CANCELLED' },
      });

      return res.json({ success: true, message: 'Approved leave cancelled and balance restored', data: updated });
    }

    return res.status(409).json({ success: false, message: `Cannot cancel a ${existing.status} leave request` });
  } catch (err) {
    logger.error('Cancel Leave Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * GET /api/leaves
 * Management approval queue with pending count, balances, and overlap/shortage warnings
 */
exports.listLeaves = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const policy = await getOrCreatePolicy(clinicId);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canApproveLeave && !caps.canViewTeamAttendance) {
      return res.status(403).json({ success: false, message: 'Not authorized to review team leave requests' });
    }

    const query = { clinicId };
    if (req.query.status !== undefined) {
      if (typeof req.query.status !== 'string' || !LEAVE_STATUSES.includes(req.query.status)) {
        return res.status(400).json({ success: false, message: 'Invalid leave status filter' });
      }
      query.status = req.query.status;
    }
    if (req.query.leaveType !== undefined) {
      if (typeof req.query.leaveType !== 'string' || !LEAVE_TYPES.includes(req.query.leaveType)) {
        return res.status(400).json({ success: false, message: 'Invalid leaveType filter' });
      }
      query.leaveType = req.query.leaveType;
    }
    if (req.query.staffId) {
      if (!mongoose.isValidObjectId(req.query.staffId)) return res.status(400).json({ success: false, message: 'Invalid staffId' });
      query.staffId = req.query.staffId;
    }

    // Permitted Doctors only see STAFF requests (not ADMIN/DOCTOR requests)
    if (!caps.isAdmin) {
      const staffIds = await User.distinct('_id', { clinicId, role: 'STAFF', isDeleted: { $ne: true } });
      query.staffId = query.staffId
        ? (staffIds.some((id) => String(id) === String(query.staffId)) ? query.staffId : new mongoose.Types.ObjectId())
        : { $in: staffIds };
    }

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);

    const [requests, count, pendingCount, totalActiveTeam, activeLeaves] = await Promise.all([
      LeaveRequest.find(query)
        .populate('staffId', 'staffname firstName lastName email role department')
        .populate('reviewedBy', 'staffname email role')
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      LeaveRequest.countDocuments(query),
      LeaveRequest.countDocuments({ ...query, status: 'PENDING' }),
      User.countDocuments({
        clinicId,
        role: { $in: ['DOCTOR', 'STAFF'] },
        isActive: true,
        isDeleted: { $ne: true },
      }),
      LeaveRequest.find({ clinicId, status: { $in: ['PENDING', 'APPROVED'] } })
        .select('_id staffId workingDates status')
        .lean(),
    ]);

    const enriched = requests.map((r) => {
      const sid = String(r.staffId?._id || r.staffId);
      const overlapStaff = new Set();
      let maxOutOnDay = 1;
      for (const d of r.workingDates || []) {
        let outOnDay = 1;
        for (const other of activeLeaves) {
          if (String(other._id) === String(r._id)) continue;
          if (Array.isArray(other.workingDates) && other.workingDates.includes(d)) {
            outOnDay += 1;
            if (String(other.staffId) !== sid) overlapStaff.add(String(other.staffId));
          }
        }
        if (outOnDay > maxOutOnDay) maxOutOnDay = outOnDay;
      }
      const coveragePercent = totalActiveTeam > 0
        ? Math.max(0, Math.round(((totalActiveTeam - maxOutOnDay) / totalActiveTeam) * 100))
        : 100;
      const shortageWarning = coveragePercent < (policy.minCoveragePercent ?? 50);

      return {
        ...r,
        conflictSummary: {
          overlappingPeers: overlapStaff.size,
          projectedCoveragePercent: coveragePercent,
          shortageWarning,
        },
      };
    });

    return res.json({
      success: true,
      page,
      limit,
      count,
      totalPages: Math.ceil(count / limit),
      pendingCount,
      data: enriched,
    });
  } catch (err) {
    logger.error('List Leaves Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * POST /api/leaves/:id/approve & POST /api/leaves/:id/reject
 */
async function processLeaveDecision(req, res, decision) {
  try {
    const clinicId = req.clinicId;
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid leave request ID' });
    }
    const policy = await getOrCreatePolicy(clinicId);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canApproveLeave) {
      return res.status(403).json({ success: false, message: 'Not authorized to approve or reject leave requests' });
    }

    const existing = await LeaveRequest.findOne({ _id: req.params.id, clinicId });
    if (!existing) return res.status(404).json({ success: false, message: 'Leave request not found' });

    // Strict self-approval prevention
    if (String(existing.staffId) === String(req.user._id)) {
      return res.status(403).json({ success: false, message: 'You cannot approve or reject your own leave request' });
    }

    // Permitted Doctors can only approve/reject STAFF requests
    if (!caps.isAdmin) {
      const targetUser = await User.findOne({ _id: existing.staffId, clinicId }).select('role').lean();
      if (!targetUser || targetUser.role !== 'STAFF') {
        return res.status(403).json({ success: false, message: 'Doctors can only review staff leave requests' });
      }
    }

    const commentRaw = req.body.comment ?? req.body.reason ?? '';
    if (commentRaw !== undefined && typeof commentRaw !== 'string') {
      return res.status(400).json({ success: false, message: 'comment must be a string' });
    }
    const reviewComment = commentRaw.trim();
    if (decision === 'REJECTED' && !reviewComment) {
      return res.status(400).json({ success: false, message: 'Rejection reason is required' });
    }

    // Atomic transition from PENDING to APPROVED/REJECTED
    const updated = await LeaveRequest.findOneAndUpdate(
      { _id: existing._id, clinicId, status: 'PENDING' },
      {
        $set: {
          status: decision,
          reviewedBy: req.user._id,
          reviewedAt: new Date(),
          reviewComment,
        },
      },
      { returnDocument: 'after' }
    );
    if (!updated) {
      return res.status(409).json({ success: false, message: 'Leave request has already been processed' });
    }

    const byYear = groupDaysByYear(existing.workingDates, existing.durationMode);
    if (decision === 'APPROVED') {
      for (const [year, days] of byYear.entries()) {
        await getOrCreateLeaveBalance({ clinicId, staffId: existing.staffId, year, policy });
        await LeaveBalance.updateOne(
          { clinicId, staffId: existing.staffId, year },
          {
            $inc: {
              [`pending.${existing.leaveType}`]: -days,
              [`used.${existing.leaveType}`]: days,
            },
          }
        );
      }

      // Sync Attendance records for approved working dates
      const portion = existing.durationMode === 'HALF_DAY' ? existing.halfDaySession : 'FULL';
      for (const dateStr of existing.workingDates) {
        const dayAtt = await Attendance.findOne({ clinicId, staffId: existing.staffId, date: dateStr });
        if (dayAtt && dayAtt.clockIn && portion !== 'FULL') {
          dayAtt.leaveRequestId = existing._id;
          dayAtt.leavePortion = portion;
          dayAtt.status = 'HALF_DAY';
          await dayAtt.save();
        } else {
          await Attendance.findOneAndUpdate(
            { clinicId, staffId: existing.staffId, date: dateStr },
            {
              $set: {
                status: 'ON_LEAVE',
                leaveRequestId: existing._id,
                leavePortion: portion,
                clockIn: null,
                clockOut: null,
                durationMinutes: null,
                missedCheckoutFlag: false,
                shiftTimezone: policy.timezone,
                note: `Approved ${existing.leaveType} leave`,
              },
            },
            { upsert: true, runValidators: true }
          );
        }
      }
    } else {
      await releasePendingBalance({ clinicId, staffId: existing.staffId, leaveType: existing.leaveType, byYear });
    }

    await createNotifications([{
      clinicId,
      userId: existing.staffId,
      type: decision === 'APPROVED' ? 'LEAVE_APPROVED' : 'LEAVE_REJECTED',
      title: `Leave ${decision === 'APPROVED' ? 'approved' : 'rejected'}`,
      message: decision === 'APPROVED'
        ? `Your ${existing.leaveType} leave (${existing.startDate}) was approved.`
        : `Your ${existing.leaveType} leave (${existing.startDate}) was rejected: ${reviewComment}`,
      entityType: 'LEAVE_REQUEST',
      entityId: existing._id,
    }]);

    await recordAuditLog({
      clinicId,
      entityType: 'LEAVE_REQUEST',
      entityId: existing._id,
      targetUserId: existing.staffId,
      actorUserId: req.user._id,
      action: `LEAVE_${decision}`,
      beforeState: { status: 'PENDING' },
      afterState: { status: decision, reviewComment },
      reason: reviewComment,
    });

    return res.json({
      success: true,
      message: `Leave request ${decision.toLowerCase()} successfully`,
      data: updated,
    });
  } catch (err) {
    logger.error(`Leave ${decision} Error`, { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
}

exports.approveLeave = (req, res) => processLeaveDecision(req, res, 'APPROVED');
exports.rejectLeave = (req, res) => processLeaveDecision(req, res, 'REJECTED');

/**
 * GET /api/leaves/calendar?month=YYYY-MM
 */
exports.getLeaveCalendar = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const policy = await getOrCreatePolicy(clinicId);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canViewTeamAttendance && !caps.canApproveLeave) {
      return res.status(403).json({ success: false, message: 'Not authorized to view team leave calendar' });
    }

    const defaultMonth = formatDateInTimezone(new Date(), policy.timezone).slice(0, 7);
    const monthStr = req.query.month || defaultMonth;
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(monthStr)) {
      return res.status(400).json({ success: false, message: 'month must be in YYYY-MM format' });
    }
    const [year, month] = monthStr.split('-').map(Number);
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const from = `${monthStr}-01`;
    const to = `${monthStr}-${String(lastDay).padStart(2, '0')}`;

    const [leaves, holidays, totalTeam] = await Promise.all([
      LeaveRequest.find({
        clinicId,
        status: { $in: ['APPROVED', 'PENDING'] },
        startDate: { $lte: to },
        endDate: { $gte: from },
      })
        .populate('staffId', 'staffname email role department')
        .lean(),
      Holiday.find({ clinicId, isActive: true, date: { $gte: from, $lte: to } }).lean(),
      User.countDocuments({
        clinicId,
        role: { $in: ['DOCTOR', 'STAFF'] },
        isActive: true,
        isDeleted: { $ne: true },
      }),
    ]);

    const days = {};
    for (let d = 1; d <= lastDay; d += 1) {
      const dateStr = `${monthStr}-${String(d).padStart(2, '0')}`;
      const dayLeaves = leaves.filter((l) => Array.isArray(l.workingDates) && l.workingDates.includes(dateStr));
      const approvedCount = dayLeaves.filter((l) => l.status === 'APPROVED').length;
      const availableCount = Math.max(0, totalTeam - approvedCount);
      const coveragePercent = totalTeam > 0 ? Math.round((availableCount / totalTeam) * 100) : 100;
      days[dateStr] = {
        totalTeam,
        approvedOnLeave: approvedCount,
        pendingCount: dayLeaves.filter((l) => l.status === 'PENDING').length,
        availableCount,
        coveragePercent,
        shortageWarning: coveragePercent < (policy.minCoveragePercent ?? 50),
        leaves: dayLeaves,
      };
    }

    return res.json({
      success: true,
      month: monthStr,
      totalTeam,
      holidays,
      days,
    });
  } catch (err) {
    logger.error('Leave Calendar Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * GET /api/leaves/reports?year=YYYY
 */
exports.getLeaveReports = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const policy = await getOrCreatePolicy(clinicId);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canExportReports) {
      return res.status(403).json({ success: false, message: 'Not authorized to view leave reports' });
    }
    const defaultYear = Number(formatDateInTimezone(new Date(), policy.timezone).slice(0, 4));
    const year = req.query.year === undefined ? defaultYear : Number(req.query.year);
    if (!Number.isInteger(year) || year < 2020 || year > 2100) {
      return res.status(400).json({ success: false, message: 'Invalid year' });
    }

    const balances = await LeaveBalance.find({ clinicId, year })
      .populate('staffId', 'staffname email role department')
      .lean();
    const data = balances.map((b) => ({
      staffId: b.staffId?._id || b.staffId,
      staffname: b.staffId?.staffname || b.staffId?.email || 'Staff',
      role: b.staffId?.role || '',
      department: b.staffId?.department || '',
      balances: formatBalanceSummary(b),
    }));

    return res.json({ success: true, year, count: data.length, data });
  } catch (err) {
    logger.error('Leave Reports Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * GET /api/leaves/export?format=csv|xlsx&status=
 */
exports.exportLeaves = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const policy = await getOrCreatePolicy(clinicId);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canExportReports) {
      return res.status(403).json({ success: false, message: 'Not authorized to export leave reports' });
    }

    const format = String(req.query.format || 'csv').toLowerCase();
    if (!['csv', 'xlsx'].includes(format)) {
      return res.status(400).json({ success: false, message: 'format must be csv or xlsx' });
    }

    const query = { clinicId };
    if (req.query.status) {
      if (!LEAVE_STATUSES.includes(req.query.status)) {
        return res.status(400).json({ success: false, message: 'Invalid leave status filter' });
      }
      query.status = req.query.status;
    }

    const rowsData = await LeaveRequest.find(query)
      .populate('staffId', 'staffname email role department')
      .populate('reviewedBy', 'staffname email')
      .sort({ createdAt: -1 })
      .limit(5000)
      .lean();

    const headers = ['Staff Name', 'Email', 'Department', 'Type', 'Mode', 'Start Date', 'End Date', 'Days', 'Status', 'Reason', 'Reviewed By', 'Comment'];
    const rows = rowsData.map((r) => [
      safeExportCell(r.staffId?.staffname || ''),
      safeExportCell(r.staffId?.email || ''),
      safeExportCell(r.staffId?.department || ''),
      safeExportCell(r.leaveType),
      safeExportCell(r.durationMode),
      safeExportCell(r.startDate),
      safeExportCell(r.endDate),
      r.billableDays,
      safeExportCell(r.status),
      safeExportCell(r.reason),
      safeExportCell(r.reviewedBy?.staffname || ''),
      safeExportCell(r.reviewComment || ''),
    ]);

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
    XLSX.utils.book_append_sheet(wb, ws, 'Leaves');
    res.set('Cache-Control', 'no-store');

    if (format === 'xlsx') {
      const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
      return res
        .attachment('leave-report.xlsx')
        .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        .send(buffer);
    }

    return res.attachment('leave-report.csv').type('text/csv').send(XLSX.utils.sheet_to_csv(ws));
  } catch (err) {
    logger.error('Export Leaves Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};
