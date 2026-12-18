const { validId, newId } = require('../db/id');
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

const Attachment = require('../models/Attachment');

async function includeProof(rows, req) {
  // Match the attachment controller's owner, founder and doctor visibility rules.
  const ids = rows.filter(row => ['Owner', 'Owner and Doctor'].includes(req.user.role) ||
    String(row.staffId?._id || row.staffId) === String(req.user._id) ||
    (req.user.role === 'Doctor' && row.staffId?.role === 'Staff')).map(row => row._id);
  if (!ids.length) return;
  const proofs = await Attachment.find({ owner_id: req.owner_id, recordType: 'leave', recordId: { IN: ids } })
    .select('recordId originalName').sort({ createdAt: 1 }).lean();
  const latest = new Map(proofs.map(file => [String(file.recordId), file]));
  for (const row of rows) {
    const proof = latest.get(String(row._id));
    if (proof) {
      row.attachmentName = proof.originalName;
      row.attachmentId = proof._id;
    }
  }
}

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

async function reservePendingBalance({ owner_id, staffId, leaveType, byYear, policy }) {
  const applied = [];
  for (const [year, days] of byYear.entries()) {
    await getOrCreateLeaveBalance({ owner_id, staffId, year, policy });
    const updated = await LeaveBalance.findOneAndUpdate(
      {
        owner_id,
        staffId,
        year,
        EXPR: { availableLeave: leaveType, days },
      },
      { INCREMENT: { [`pending.${leaveType}`]: days } },
      { returnDocument: 'after' }
    );
    if (!updated) {
      for (const rollback of applied) {
        await LeaveBalance.updateOne(
          { owner_id, staffId, year: rollback.year },
          { INCREMENT: { [`pending.${leaveType}`]: -rollback.days } }
        );
      }
      return { ok: false, year, requested: days };
    }
    applied.push({ year, days });
  }
  return { ok: true };
}

async function releasePendingBalance({ owner_id, staffId, leaveType, byYear }) {
  for (const [year, days] of byYear.entries()) {
    await LeaveBalance.updateOne(
      { owner_id, staffId, year },
      { INCREMENT: { [`pending.${leaveType}`]: -days } }
    );
  }
}

/**
 * POST /api/leaves
 * Staff / Doctor / Founder / Owner applies for leave
 */
exports.applyLeave = async (req, res) => {
  try {
    const owner_id = req.owner_id;
    const staffId = req.user._id;
    const policy = await getOrCreatePolicy(owner_id);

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
      owner_id,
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
      owner_id,
      staffId,
      status: { IN: ['PENDING', 'APPROVED'] },
      startDate: { LTE: effectiveEndDate },
      endDate: { GTE: startDate },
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
        owner_id,
        staffId,
        date: { IN: calc.workingDates },
        clockIn: { NE: null },
      }).lean();
      if (punchedAttendance) {
        return res.status(409).json({
          success: false,
          message: `Attendance already clocked in on ${punchedAttendance.date}; cannot apply full-day leave`,
        });
      }
    }

    const byYear = groupDaysByYear(calc.workingDates, durationMode);
    const reserve = await reservePendingBalance({ owner_id, staffId, leaveType, byYear, policy });
    if (!reserve.ok) {
      return res.status(400).json({
        success: false,
        message: `Insufficient ${leaveType} leave balance for ${reserve.year}`,
      });
    }

    let leave;
    try {
      leave = await LeaveRequest.create({
        owner_id,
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
      await releasePendingBalance({ owner_id, staffId, leaveType, byYear });
      throw createErr;
    }

    // Notify clinic approvers
    const approverRoles = policy.doctorCanApproveStaffLeave && req.user.role === 'Staff'
      ? ['Owner', 'Owner and Doctor', 'Doctor']
      : ['Owner', 'Owner and Doctor'];
    const approvers = await User.find({
      OR: [
        { owner_id, role: { IN: approverRoles }, isActive: true, isDeleted: { NE: true } },
        { _id: owner_id, role: { IN: ['Owner', 'Owner and Doctor'] }, isActive: true, isDeleted: { NE: true } },
      ],
      _id: { NE: staffId },
    }).select('_id').lean();

    await createNotifications(approvers.map((a) => ({
      owner_id,
      userId: a._id,
      type: 'LEAVE_SUBMITTED',
      title: 'New leave request',
      message: `${req.user.staffname || req.user.email} requested ${calc.billableDays} day(s) of ${leaveType} leave (${startDate}).`,
      entityType: 'LEAVE_REQUEST',
      entityId: leave._id,
    })));

    await recordAuditLog({
      owner_id,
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
    const owner_id = req.owner_id;
    const policy = await getOrCreatePolicy(owner_id);
    const currentYear = Number(formatDateInTimezone(new Date(), policy.timezone).slice(0, 4));
    const year = req.query.year === undefined ? currentYear : Number(req.query.year);
    if (!Number.isInteger(year) || year < 2020 || year > 2100) {
      return res.status(400).json({ success: false, message: 'Invalid year' });
    }
    const bal = await getOrCreateLeaveBalance({ owner_id, staffId: req.user._id, year, policy });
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
    const owner_id = req.owner_id;
    const query = { owner_id, staffId: req.user._id };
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
        .include('reviewedBy', 'staffname email role')
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit).lean(),
      LeaveRequest.count(query),
    ]);
    await includeProof(data, req);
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
    const owner_id = req.owner_id;
    if (!validId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid leave request ID' });
    }
    const existing = await LeaveRequest.findOne({ _id: req.params.id, owner_id, staffId: req.user._id });
    if (!existing) return res.status(404).json({ success: false, message: 'Leave request not found' });
    if (existing.status !== 'PENDING') {
      return res.status(409).json({ success: false, message: 'Only PENDING leave requests can be edited' });
    }

    const policy = await getOrCreatePolicy(owner_id);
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
      owner_id, startDate, endDate, durationMode, user: req.user, policy,
    });
    if (calc.error) return res.status(400).json({ success: false, message: calc.error });
    if (calc.billableDays <= 0 || !calc.workingDates.length) {
      return res.status(400).json({ success: false, message: 'Selected dates contain no working days' });
    }

    const candidates = await LeaveRequest.find({
      _id: { NE: existing._id },
      owner_id,
      staffId: req.user._id,
      status: { IN: ['PENDING', 'APPROVED'] },
      startDate: { LTE: endDate },
      endDate: { GTE: startDate },
    }).lean();
    const candidateReq = { durationMode, halfDaySession, workingDates: calc.workingDates };
    if (candidates.some((c) => hasDateOverlap(candidateReq, c))) {
      return res.status(409).json({ success: false, message: 'Updated dates overlap another leave request' });
    }
    if (durationMode !== 'HALF_DAY') {
      const punchedAttendance = await Attendance.findOne({
        owner_id,
        staffId: req.user._id,
        date: { IN: calc.workingDates },
        clockIn: { NE: null },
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

    await releasePendingBalance({ owner_id, staffId: req.user._id, leaveType: existing.leaveType, byYear: oldByYear });
    const reserve = await reservePendingBalance({ owner_id, staffId: req.user._id, leaveType, byYear: newByYear, policy });
    if (!reserve.ok) {
      await reservePendingBalance({ owner_id, staffId: req.user._id, leaveType: existing.leaveType, byYear: oldByYear, policy });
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
      owner_id,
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
    const owner_id = req.owner_id;
    if (!validId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid leave request ID' });
    }
    const existing = await LeaveRequest.findOne({ _id: req.params.id, owner_id });
    if (!existing) return res.status(404).json({ success: false, message: 'Leave request not found' });

    const policy = await getOrCreatePolicy(owner_id);
    const caps = computeCapabilities(req.user, policy);
    const isOwner = String(existing.staffId) === String(req.user._id);
    if (!isOwner && !caps.isFounder) {
      return res.status(403).json({ success: false, message: 'Not authorized to cancel this leave request' });
    }

    if (existing.status === 'PENDING') {
      const updated = await LeaveRequest.findOneAndUpdate(
        { _id: existing._id, owner_id, status: 'PENDING' },
        { SET: { status: 'CANCELLED', reviewedBy: req.user._id, reviewedAt: new Date() } },
        { returnDocument: 'after' }
      );
      if (!updated) return res.status(409).json({ success: false, message: 'Leave request status changed' });

      const byYear = groupDaysByYear(existing.workingDates, existing.durationMode);
      await releasePendingBalance({ owner_id, staffId: existing.staffId, leaveType: existing.leaveType, byYear });

      await recordAuditLog({
        owner_id,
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
        { _id: existing._id, owner_id, status: 'APPROVED' },
        { SET: { status: 'CANCELLED', reviewedBy: req.user._id, reviewedAt: new Date() } },
        { returnDocument: 'after' }
      );
      if (!updated) return res.status(409).json({ success: false, message: 'Leave request status changed' });

      const byYear = groupDaysByYear(existing.workingDates, existing.durationMode);
      for (const [year, days] of byYear.entries()) {
        await LeaveBalance.updateOne(
          { owner_id, staffId: existing.staffId, year },
          { INCREMENT: { [`used.${existing.leaveType}`]: -days } }
        );
      }

      // Clean up un-punched ON_LEAVE placeholders and detach half-day references
      await Attendance.deleteMany({
        owner_id,
        staffId: existing.staffId,
        leaveRequestId: existing._id,
        clockIn: null,
      });
      await Attendance.updateMany(
        { owner_id, staffId: existing.staffId, leaveRequestId: existing._id },
        { SET: { leaveRequestId: null, leavePortion: 'NONE' } }
      );

      await createNotifications([{
        owner_id,
        userId: existing.staffId,
        type: 'LEAVE_CANCELLED',
        title: 'Approved leave cancelled',
        message: `Your ${existing.leaveType} leave (${existing.startDate}) was cancelled and balance restored.`,
        entityType: 'LEAVE_REQUEST',
        entityId: existing._id,
      }]);

      await recordAuditLog({
        owner_id,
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
    const owner_id = req.owner_id;
    const policy = await getOrCreatePolicy(owner_id);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canApproveLeave && !caps.canViewTeamAttendance) {
      return res.status(403).json({ success: false, message: 'Not authorized to review team leave requests' });
    }

    const query = { owner_id };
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
      if (!validId(req.query.staffId)) return res.status(400).json({ success: false, message: 'Invalid staffId' });
      query.staffId = req.query.staffId;
    }

    // Permitted Doctors only see Staff requests (not Owner/Doctor requests)
    if (!caps.isFounder) {
      const staffIds = await User.distinct('_id', { owner_id, role: 'Staff', isDeleted: { NE: true } });
      query.staffId = query.staffId
        ? (staffIds.some((id) => String(id) === String(query.staffId)) ? query.staffId : newId())
        : { IN: staffIds };
    }

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);

    const [requests, count, pendingCount, totalActiveTeam, activeLeaves] = await Promise.all([
      LeaveRequest.find(query)
        .include('staffId', 'staffname firstName lastName email role department')
        .include('reviewedBy', 'staffname email role')
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      LeaveRequest.count(query),
      LeaveRequest.count({ ...query, status: 'PENDING' }),
      User.count({
        owner_id,
        role: { IN: ['Doctor', 'Staff'] },
        isActive: true,
        isDeleted: { NE: true },
      }),
      LeaveRequest.find({ owner_id, status: { IN: ['PENDING', 'APPROVED'] } })
        .select('_id staffId workingDates status')
        .lean(),
    ]);

    await includeProof(requests, req);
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
    const owner_id = req.owner_id;
    if (!validId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid leave request ID' });
    }
    const policy = await getOrCreatePolicy(owner_id);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canApproveLeave) {
      return res.status(403).json({ success: false, message: 'Not authorized to approve or reject leave requests' });
    }

    const existing = await LeaveRequest.findOne({ _id: req.params.id, owner_id });
    if (!existing) return res.status(404).json({ success: false, message: 'Leave request not found' });

    // Strict self-approval prevention
    if (String(existing.staffId) === String(req.user._id)) {
      return res.status(403).json({ success: false, message: 'You cannot approve or reject your own leave request' });
    }

    // Permitted Doctors can only approve/reject Staff requests
    if (!caps.isFounder) {
      const targetUser = await User.findOne({ _id: existing.staffId, owner_id }).select('role').lean();
      if (!targetUser || targetUser.role !== 'Staff') {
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

    const days = { owner_id, staffId: existing.staffId, date: { IN: existing.workingDates } };
    const fullDay = existing.durationMode !== 'HALF_DAY';
    const conflict = () => res.status(409).json({
      success: false, message: 'Attendance already recorded. Review the worked dates before approving full-day leave.',
    });
    if (decision === 'APPROVED' && fullDay && await Attendance.exists({
      ...days, OR: [{ clockIn: { NE: null } }, { clockOut: { NE: null } }, { durationMinutes: { GT: 0 } }],
    })) return conflict();

    // Atomic transition from PENDING to APPROVED/REJECTED
    const updated = await LeaveRequest.findOneAndUpdate(
      { _id: existing._id, owner_id, status: 'PENDING', updatedAt: existing.updatedAt },
      {
        SET: {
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
      // Claim dates before debiting balances. A concurrent punch must never be overwritten.
      const claimed = [];
      try {
        for (const date of existing.workingDates) {
          const key = { owner_id, staffId: existing.staffId, date };
          const guard = fullDay ? { clockIn: null, clockOut: null, durationMinutes: { IN: [null, 0] } } : {};
          const previous = await Attendance.findOneAndUpdate(
            { ...key, ...guard },
            {
              SET: {
                leaveRequestId: existing._id,
                leavePortion: fullDay ? 'FULL' : existing.halfDaySession,
                status: 'ON_LEAVE',
              },
              ON_INSERT: { shiftTimezone: policy.timezone, note: `Approved ${existing.leaveType} leave` },
            },
            { upsert: true, returnDocument: 'before', runValidators: true }
          ).lean();
          claimed.push({ key, previous });
          if (!fullDay && previous?.clockIn) {
            await Attendance.updateOne({ ...key, leaveRequestId: existing._id }, { SET: { status: 'HALF_DAY' } });
          }
        }
      } catch (err) {
        // The unique clinic/staff/date index rejects an upsert racing a clock-in.
        for (const { key, previous } of claimed) {
          const owned = { ...key, leaveRequestId: existing._id };
          if (!previous) await Attendance.deleteOne({ ...owned, clockIn: null, clockOut: null });
          else await Attendance.updateOne(owned, { SET: {
            status: previous.status, leavePortion: previous.leavePortion, leaveRequestId: previous.leaveRequestId,
          } });
        }
        await LeaveRequest.updateOne({ _id: existing._id, owner_id, status: decision, reviewedAt: updated.reviewedAt },
          { SET: { status: 'PENDING', reviewedBy: null, reviewedAt: null, reviewComment: '' } });
        if (err.code === 11000) return conflict();
        throw err;
      }
      for (const [year, days] of byYear.entries()) {
        await getOrCreateLeaveBalance({ owner_id, staffId: existing.staffId, year, policy });
        await LeaveBalance.updateOne(
          { owner_id, staffId: existing.staffId, year },
          {
            INCREMENT: {
              [`pending.${existing.leaveType}`]: -days,
              [`used.${existing.leaveType}`]: days,
            },
          }
        );
      }

    } else {
      await releasePendingBalance({ owner_id, staffId: existing.staffId, leaveType: existing.leaveType, byYear });
    }

    await createNotifications([{
      owner_id,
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
      owner_id,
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
    const owner_id = req.owner_id;
    const policy = await getOrCreatePolicy(owner_id);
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
        owner_id,
        status: { IN: ['APPROVED', 'PENDING'] },
        startDate: { LTE: to },
        endDate: { GTE: from },
      })
        .include('staffId', 'staffname email role department')
        .lean(),
      Holiday.find({ owner_id, isActive: true, date: { GTE: from, LTE: to } }).lean(),
      User.count({
        owner_id,
        role: { IN: ['Doctor', 'Staff'] },
        isActive: true,
        isDeleted: { NE: true },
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
    const owner_id = req.owner_id;
    const policy = await getOrCreatePolicy(owner_id);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canExportReports) {
      return res.status(403).json({ success: false, message: 'Not authorized to view leave reports' });
    }
    const defaultYear = Number(formatDateInTimezone(new Date(), policy.timezone).slice(0, 4));
    const year = req.query.year === undefined ? defaultYear : Number(req.query.year);
    if (!Number.isInteger(year) || year < 2020 || year > 2100) {
      return res.status(400).json({ success: false, message: 'Invalid year' });
    }

    const balances = await LeaveBalance.find({ owner_id, year })
      .include('staffId', 'staffname email role department')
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
    const owner_id = req.owner_id;
    const policy = await getOrCreatePolicy(owner_id);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canExportReports) {
      return res.status(403).json({ success: false, message: 'Not authorized to export leave reports' });
    }

    const format = String(req.query.format || 'csv').toLowerCase();
    if (!['csv', 'xlsx'].includes(format)) {
      return res.status(400).json({ success: false, message: 'format must be csv or xlsx' });
    }

    const query = { owner_id };
    if (req.query.status) {
      if (!LEAVE_STATUSES.includes(req.query.status)) {
        return res.status(400).json({ success: false, message: 'Invalid leave status filter' });
      }
      query.status = req.query.status;
    }

    const rowsData = await LeaveRequest.find(query)
      .include('staffId', 'staffname email role department')
      .include('reviewedBy', 'staffname email')
      .sort({ createdAt: -1 })
      .limit(5001)
      .lean();
    if (rowsData.length > 5000) {
      return res.status(413).json({ success: false, message: 'More than 5000 records. Narrow the leave filters.' });
    }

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
