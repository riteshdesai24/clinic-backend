const Attendance = require('../models/Attendance');
const LeaveRequest = require('../models/LeaveRequest');
const Holiday = require('../models/Holiday');
const AttendanceAuditLog = require('../models/AttendanceAuditLog');
const User = require('../models/User');
const mongoose = require('mongoose');
const XLSX = require('xlsx');
const logger = require('../utils/logger');
const { parseAutocompleteQuery } = require('../utils/autocomplete');
const {
  isValidDateString,
  formatDateInTimezone,
  shiftDateString,
  getWeekdayKey,
  getOrCreatePolicy,
  computeAttendanceStatus,
  computeCapabilities,
  recordAuditLog,
  createNotifications,
  safeExportCell,
} = require('../utils/attendancePolicy');

const ALLOWED_STATUSES = ['PRESENT', 'ABSENT', 'HALF_DAY', 'LATE', 'ON_LEAVE'];
const MONTH_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;

function buildTeamMemberQuery(clinicId) {
  return {
    clinicId,
    role: { $in: ['DOCTOR', 'STAFF'] },
    isDeleted: { $ne: true },
    isActive: true,
  };
}

function isSelfPunchRole(user) {
  return user?.role === 'DOCTOR' || user?.role === 'STAFF';
}

async function resolveMonthRange(monthStr) {
  if (!MONTH_REGEX.test(monthStr)) return null;
  const [year, month] = monthStr.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    from: `${monthStr}-01`,
    to: `${monthStr}-${String(lastDay).padStart(2, '0')}`,
  };
}

function liveMinutesSince(clockIn, now = new Date()) {
  if (!clockIn) return 0;
  return Math.max(0, Math.round((now.getTime() - new Date(clockIn).getTime()) / (1000 * 60)));
}

/**
 * POST /api/attendance/clock-in
 * Doctor and Staff clock in using server timestamp & clinic timezone (not Owner / Owner and Doctor)
 */
exports.clockIn = async (req, res) => {
  try {
    if (!isSelfPunchRole(req.user)) {
      return res.status(403).json({
        success: false,
        message: 'Check-in is only available to Doctor and Staff',
      });
    }
    const staffId = req.user.id;
    const clinicId = req.clinicId;
    if (req.body.note !== undefined && typeof req.body.note !== 'string') {
      return res.status(400).json({ success: false, message: 'note must be a string' });
    }

    const policy = await getOrCreatePolicy(clinicId);
    const now = new Date();
    const date = formatDateInTimezone(now, policy.timezone);

    // Check for an unclosed previous shift when overnight shifts are enabled
    if (policy.allowOvernightShift) {
      const yesterday = shiftDateString(date, -1);
      const openYesterday = await Attendance.findOne({
        clinicId,
        staffId,
        date: yesterday,
        clockIn: { $ne: null },
        clockOut: null,
      });
      if (openYesterday) {
        const elapsedHours = (now.getTime() - new Date(openYesterday.clockIn).getTime()) / (1000 * 60 * 60);
        if (elapsedHours <= policy.missedCheckoutHours) {
          return res.status(409).json({
            success: false,
            message: 'You have an open overnight shift from yesterday. Please check out first.',
          });
        }
        openYesterday.missedCheckoutFlag = true;
        await openYesterday.save();
      }
    }

    const existing = await Attendance.findOne({ clinicId, staffId, date });
    if (existing) {
      if (existing.status === 'ON_LEAVE' && existing.leavePortion === 'FULL') {
        return res.status(409).json({
          success: false,
          message: 'Cannot check in on an approved full-day leave',
        });
      }
      if (existing.clockIn) {
        return res.status(409).json({
          success: false,
          message: 'Already clocked in today',
        });
      }
      if (existing.status === 'ON_LEAVE' || ['FIRST_HALF', 'SECOND_HALF'].includes(existing.leavePortion)) {
        // Half-day leave day: allow punching in for the working half
        existing.clockIn = now;
        existing.status = 'HALF_DAY';
        existing.shiftTimezone = policy.timezone;
        if (req.body.note?.trim()) existing.note = req.body.note.trim();
        await existing.save();
        return res.status(201).json({
          success: true,
          message: 'Clocked in successfully (half-day leave active)',
          data: existing,
        });
      }
      return res.status(409).json({
        success: false,
        message: 'Attendance record already exists for today',
      });
    }

    const status = computeAttendanceStatus({ clockInDate: now, user: req.user, policy });
    const attendance = await Attendance.create({
      clinicId,
      staffId,
      date,
      clockIn: now,
      status,
      shiftTimezone: policy.timezone,
      note: req.body.note?.trim() || '',
    });

    return res.status(201).json({
      success: true,
      message: 'Clocked in successfully',
      data: attendance,
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ success: false, message: 'Already clocked in today' });
    }
    logger.error('Clock In Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * POST /api/attendance/clock-out
 * Clocks out today's active shift, or yesterday's open overnight shift within missedCheckoutHours
 */
exports.clockOut = async (req, res) => {
  try {
    if (!isSelfPunchRole(req.user)) {
      return res.status(403).json({
        success: false,
        message: 'Check-out is only available to Doctor and Staff',
      });
    }
    const staffId = req.user.id;
    const clinicId = req.clinicId;
    if (req.body.note !== undefined && typeof req.body.note !== 'string') {
      return res.status(400).json({ success: false, message: 'note must be a string' });
    }

    const policy = await getOrCreatePolicy(clinicId);
    const now = new Date();
    const today = formatDateInTimezone(now, policy.timezone);

    let attendance = await Attendance.findOne({ clinicId, staffId, date: today });
    let isOvernight = false;

    if ((!attendance || !attendance.clockIn || attendance.clockOut) && policy.allowOvernightShift) {
      const yesterday = shiftDateString(today, -1);
      const openYesterday = await Attendance.findOne({
        clinicId,
        staffId,
        date: yesterday,
        clockIn: { $ne: null },
        clockOut: null,
      });
      if (openYesterday) {
        const elapsedHours = (now.getTime() - new Date(openYesterday.clockIn).getTime()) / (1000 * 60 * 60);
        if (elapsedHours > policy.missedCheckoutHours) {
          openYesterday.missedCheckoutFlag = true;
          await openYesterday.save();
          return res.status(409).json({
            success: false,
            message: 'Previous shift exceeded missed check-out window; contact clinic admin for correction',
          });
        }
        attendance = openYesterday;
        isOvernight = true;
      }
    }

    if (!attendance || !attendance.clockIn) {
      return res.status(404).json({
        success: false,
        message: 'No clock-in record found for today. Please clock in first.',
      });
    }

    if (attendance.clockOut) {
      return res.status(409).json({
        success: false,
        message: 'Already clocked out today',
      });
    }

    const durationMinutes = Math.max(0, Math.round((now.getTime() - new Date(attendance.clockIn).getTime()) / (1000 * 60)));
    let status = attendance.status;
    if (['FIRST_HALF', 'SECOND_HALF'].includes(attendance.leavePortion) || durationMinutes < policy.halfDayThresholdMinutes) {
      status = 'HALF_DAY';
    }

    attendance.clockOut = now;
    attendance.durationMinutes = durationMinutes;
    attendance.status = status;
    attendance.isOvernight = isOvernight;
    attendance.missedCheckoutFlag = false;
    if (req.body.note?.trim()) attendance.note = req.body.note.trim();

    await attendance.save();

    return res.json({
      success: true,
      message: 'Clocked out successfully',
      data: attendance,
    });
  } catch (err) {
    logger.error('Clock Out Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * GET /api/attendance/me/today
 */
exports.getTodayStatus = async (req, res) => {
  try {
    if (!isSelfPunchRole(req.user)) {
      return res.status(403).json({
        success: false,
        message: 'Attendance check-in status is only available to Doctor and Staff',
      });
    }
    const staffId = req.user.id;
    const clinicId = req.clinicId;
    const policy = await getOrCreatePolicy(clinicId);
    const now = new Date();
    const today = formatDateInTimezone(now, policy.timezone);

    let record = await Attendance.findOne({ clinicId, staffId, date: today });
    if ((!record || !record.clockIn) && policy.allowOvernightShift) {
      const yesterday = shiftDateString(today, -1);
      const openYesterday = await Attendance.findOne({
        clinicId,
        staffId,
        date: yesterday,
        clockIn: { $ne: null },
        clockOut: null,
        missedCheckoutFlag: { $ne: true },
      });
      if (openYesterday) {
        const elapsedHours = (now.getTime() - new Date(openYesterday.clockIn).getTime()) / (1000 * 60 * 60);
        if (elapsedHours <= policy.missedCheckoutHours) {
          record = openYesterday;
        }
      }
    }

    const isClockedIn = Boolean(record && record.clockIn && !record.clockOut);
    const isClockedOut = Boolean(record && record.clockOut);
    const liveDurationMinutes = isClockedIn
      ? liveMinutesSince(record.clockIn, now)
      : (record?.durationMinutes ?? 0);

    return res.json({
      success: true,
      timezone: policy.timezone,
      date: today,
      data: record || null,
      isClockedIn,
      isClockedOut,
      liveDurationMinutes,
      capabilities: computeCapabilities(req.user, policy),
    });
  } catch (err) {
    logger.error('Today Status Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * GET /api/attendance/me
 * Supports ?from=&to=&month=YYYY-MM&cursor=&page=&limit=
 */
exports.getMyAttendance = async (req, res) => {
  try {
    if (!isSelfPunchRole(req.user)) {
      return res.status(403).json({
        success: false,
        message: 'Personal check-in history is only available to Doctor and Staff',
      });
    }
    const staffId = req.user.id;
    const clinicId = req.clinicId;
    const { from, to, month, cursor, limit = 20 } = req.query;

    const query = { clinicId, staffId };
    let rangeFrom = from;
    let rangeTo = to;

    if (month !== undefined) {
      if (typeof month !== 'string' || !MONTH_REGEX.test(month)) {
        return res.status(400).json({ success: false, message: 'month must be in YYYY-MM format' });
      }
      const resolved = await resolveMonthRange(month);
      rangeFrom = resolved.from;
      rangeTo = resolved.to;
    } else {
      if (from !== undefined && !isValidDateString(from)) {
        return res.status(400).json({ success: false, message: 'from must be a valid YYYY-MM-DD date' });
      }
      if (to !== undefined && !isValidDateString(to)) {
        return res.status(400).json({ success: false, message: 'to must be a valid YYYY-MM-DD date' });
      }
    }

    if (rangeFrom || rangeTo) {
      query.date = {};
      if (rangeFrom) query.date.$gte = rangeFrom;
      if (rangeTo) query.date.$lte = rangeTo;
    }

    if (cursor && !mongoose.isValidObjectId(cursor)) {
      return res.status(400).json({ success: false, message: 'Invalid cursor' });
    }
    const listQuery = { ...query };
    if (cursor) {
      listQuery._id = { $lt: new mongoose.Types.ObjectId(cursor) };
    }

    const pageLimit = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
    const page = cursor || req.query.page === undefined ? null : Math.max(parseInt(req.query.page, 10) || 1, 1);

    const [records, totalRecords, aggSummary] = await Promise.all([
      Attendance.find(listQuery)
        .sort({ date: -1, _id: -1 })
        .skip(page === null ? 0 : (page - 1) * pageLimit)
        .limit(pageLimit + 1),
      page === null ? null : Attendance.countDocuments(listQuery),
      Attendance.aggregate([
        { $match: { clinicId: new mongoose.Types.ObjectId(clinicId), staffId: new mongoose.Types.ObjectId(staffId), ...(query.date && { date: query.date }) } },
        {
          $group: {
            _id: null,
            present: { $sum: { $cond: [{ $eq: ['$status', 'PRESENT'] }, 1, 0] } },
            late: { $sum: { $cond: [{ $eq: ['$status', 'LATE'] }, 1, 0] } },
            halfDay: { $sum: { $cond: [{ $eq: ['$status', 'HALF_DAY'] }, 1, 0] } },
            onLeave: { $sum: { $cond: [{ $eq: ['$status', 'ON_LEAVE'] }, 1, 0] } },
            absent: { $sum: { $cond: [{ $eq: ['$status', 'ABSENT'] }, 1, 0] } },
            totalMinutes: { $sum: { $ifNull: ['$durationMinutes', 0] } },
          },
        },
      ]),
    ]);

    const hasNextPage = records.length > pageLimit;
    if (hasNextPage) records.pop();
    const nextCursor = records.length > 0 ? records[records.length - 1]._id : null;
    const s = aggSummary[0] || { present: 0, late: 0, halfDay: 0, onLeave: 0, absent: 0, totalMinutes: 0 };

    return res.json({
      success: true,
      count: totalRecords ?? records.length,
      ...(page !== null && { page, limit: pageLimit, totalPages: Math.ceil(totalRecords / pageLimit) }),
      hasNextPage,
      nextCursor,
      monthlySummary: {
        present: s.present,
        late: s.late,
        halfDay: s.halfDay,
        onLeave: s.onLeave,
        absent: s.absent,
        totalMinutes: s.totalMinutes,
        totalHours: Number((s.totalMinutes / 60).toFixed(2)),
      },
      data: records,
    });
  } catch (err) {
    logger.error('Get My Attendance Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * GET /api/attendance/team/overview
 * Live roster status + 6 KPI summary cards for Admin, Owner, or permitted Doctor
 */
exports.getTeamOverview = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const policy = await getOrCreatePolicy(clinicId);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canViewTeamAttendance) {
      return res.status(403).json({ success: false, message: 'Not authorized to view team attendance' });
    }

    const now = new Date();
    const today = formatDateInTimezone(now, policy.timezone);
    const targetDate = req.query.date || today;
    if (!isValidDateString(targetDate)) {
      return res.status(400).json({ success: false, message: 'date must be a valid YYYY-MM-DD date' });
    }

    const { department, status, search } = req.query;
    if (status !== undefined && (typeof status !== 'string' || !['PRESENT', 'ABSENT', 'LATE', 'ON_LEAVE', 'HALF_DAY', 'CHECKED_OUT'].includes(status))) {
      return res.status(400).json({ success: false, message: 'Invalid status filter' });
    }

    const memberFilter = buildTeamMemberQuery(clinicId);
    if (typeof department === 'string' && department.trim()) {
      memberFilter.department = department.trim();
    }

    const [members, dayRecords, approvedLeaves] = await Promise.all([
      User.find(memberFilter).select('staffname firstName lastName email role profileRole department workingHours').lean(),
      Attendance.find({ clinicId, date: targetDate }).lean(),
      LeaveRequest.find({
        clinicId,
        status: 'APPROVED',
        startDate: { $lte: targetDate },
        endDate: { $gte: targetDate },
      }).lean(),
    ]);

    const attendanceByStaff = new Map(dayRecords.map((r) => [String(r.staffId), r]));
    const leaveByStaff = new Map();
    for (const lv of approvedLeaves) {
      if (Array.isArray(lv.workingDates) && lv.workingDates.includes(targetDate)) {
        leaveByStaff.set(String(lv.staffId), lv);
      }
    }

    const summary = {
      totalStaff: members.length,
      present: 0,
      absent: 0,
      late: 0,
      onLeave: 0,
      checkedOut: 0,
      halfDay: 0,
    };

    const searchTerm = typeof search === 'string' ? search.trim().toLowerCase() : '';
    const rows = [];

    for (const member of members) {
      const sid = String(member._id);
      const name = member.staffname || [member.firstName, member.lastName].filter(Boolean).join(' ') || member.email;
      const att = attendanceByStaff.get(sid);
      const leave = leaveByStaff.get(sid);

      let effectiveStatus = 'ABSENT';
      let clockIn = null;
      let clockOut = null;
      let workingMinutes = 0;

      if (att) {
        clockIn = att.clockIn;
        clockOut = att.clockOut;
        if (att.status === 'ON_LEAVE') {
          effectiveStatus = 'ON_LEAVE';
        } else if (att.clockOut) {
          effectiveStatus = att.status === 'HALF_DAY' ? 'HALF_DAY' : 'CHECKED_OUT';
          workingMinutes = att.durationMinutes || 0;
        } else if (att.clockIn) {
          effectiveStatus = att.status;
          workingMinutes = targetDate === today ? liveMinutesSince(att.clockIn, now) : 0;
        } else {
          effectiveStatus = att.status;
        }
      } else if (leave) {
        effectiveStatus = 'ON_LEAVE';
      }

      if (effectiveStatus === 'PRESENT') summary.present += 1;
      else if (effectiveStatus === 'LATE') summary.late += 1;
      else if (effectiveStatus === 'ON_LEAVE') summary.onLeave += 1;
      else if (effectiveStatus === 'CHECKED_OUT') summary.checkedOut += 1;
      else if (effectiveStatus === 'HALF_DAY') summary.halfDay += 1;
      else summary.absent += 1;

      if (searchTerm && !name.toLowerCase().includes(searchTerm) && !(member.email || '').toLowerCase().includes(searchTerm)) {
        continue;
      }
      if (status && effectiveStatus !== status) continue;

      rows.push({
        staffId: member._id,
        attendanceId: att?._id || null,
        staffname: name,
        email: member.email,
        role: member.role,
        department: member.department || 'General',
        date: targetDate,
        status: effectiveStatus,
        rawStatus: att?.status || (leave ? 'ON_LEAVE' : 'ABSENT'),
        clockIn,
        clockOut,
        workingMinutes,
        missedCheckoutFlag: Boolean(att?.missedCheckoutFlag),
        isOvernight: Boolean(att?.isOvernight),
        leavePortion: att?.leavePortion || (leave ? (leave.durationMode === 'HALF_DAY' ? leave.halfDaySession : 'FULL') : 'NONE'),
        note: att?.note || leave?.reason || '',
      });
    }

    return res.json({
      success: true,
      date: targetDate,
      timezone: policy.timezone,
      summary,
      count: rows.length,
      data: rows,
    });
  } catch (err) {
    logger.error('Team Attendance Overview Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * GET /api/attendance
 */
exports.listAttendance = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const policy = await getOrCreatePolicy(clinicId);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canViewTeamAttendance) {
      return res.status(403).json({ success: false, message: 'Not authorized to list team attendance' });
    }

    const { staffId, date, from, to, status, department, search, cursor, limit = 20 } = req.query;
    const query = { clinicId };

    if (staffId) {
      if (!mongoose.isValidObjectId(staffId)) return res.status(400).json({ success: false, message: 'Invalid staffId' });
      query.staffId = staffId;
    } else if (typeof department === 'string' && department.trim() || typeof search === 'string' && search.trim()) {
      const userFilter = buildTeamMemberQuery(clinicId);
      if (typeof department === 'string' && department.trim()) userFilter.department = department.trim();
      const { term, regex } = parseAutocompleteQuery({ search });
      if (term) userFilter.$and = [{ $or: [{ staffname: regex }, { email: regex }, { firstName: regex }, { lastName: regex }] }];
      const matchingIds = await User.distinct('_id', userFilter);
      query.staffId = { $in: matchingIds };
    }

    if (status) {
      if (typeof status !== 'string' || !ALLOWED_STATUSES.includes(status)) {
        return res.status(400).json({ success: false, message: `Status must be one of: ${ALLOWED_STATUSES.join(', ')}` });
      }
      query.status = status;
    }

    if (date !== undefined) {
      if (!isValidDateString(date)) return res.status(400).json({ success: false, message: 'date must be a valid YYYY-MM-DD date' });
      query.date = date;
    } else if (from !== undefined || to !== undefined) {
      if (from !== undefined && !isValidDateString(from)) return res.status(400).json({ success: false, message: 'from must be a valid YYYY-MM-DD date' });
      if (to !== undefined && !isValidDateString(to)) return res.status(400).json({ success: false, message: 'to must be a valid YYYY-MM-DD date' });
      query.date = {};
      if (from) query.date.$gte = from;
      if (to) query.date.$lte = to;
    }

    if (cursor && !mongoose.isValidObjectId(cursor)) {
      return res.status(400).json({ success: false, message: 'Invalid cursor' });
    }
    if (cursor) {
      query._id = { $lt: new mongoose.Types.ObjectId(cursor) };
    }

    const pageLimit = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
    const page = cursor || req.query.page === undefined ? null : Math.max(parseInt(req.query.page, 10) || 1, 1);

    const [records, totalRecords] = await Promise.all([
      Attendance.find(query)
        .populate('staffId', 'staffname email role department')
        .sort({ date: -1, _id: -1 })
        .skip(page === null ? 0 : (page - 1) * pageLimit)
        .limit(pageLimit + 1),
      page === null ? null : Attendance.countDocuments(query),
    ]);

    const hasNextPage = records.length > pageLimit;
    if (hasNextPage) records.pop();
    const nextCursor = records.length > 0 ? records[records.length - 1]._id : null;

    return res.json({
      success: true,
      count: totalRecords ?? records.length,
      ...(page !== null && { page, limit: pageLimit, totalPages: Math.ceil(totalRecords / pageLimit) }),
      hasNextPage,
      nextCursor,
      data: records,
    });
  } catch (err) {
    logger.error('List Attendance Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * GET /api/attendance/staff/:staffId
 * Individual staff attendance history for Admin / Owner / permitted Doctor
 */
exports.getStaffAttendanceHistory = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const policy = await getOrCreatePolicy(clinicId);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canViewTeamAttendance) {
      return res.status(403).json({ success: false, message: 'Not authorized to view staff attendance history' });
    }
    const { staffId } = req.params;
    if (!mongoose.isValidObjectId(staffId)) {
      return res.status(400).json({ success: false, message: 'Invalid staffId' });
    }
    const member = await User.findOne({ _id: staffId, ...buildTeamMemberQuery(clinicId) })
      .select('staffname email role department')
      .lean();
    if (!member) return res.status(404).json({ success: false, message: 'Staff member not found' });

    const { from, to } = req.query;
    const query = { clinicId, staffId };
    if (from !== undefined && !isValidDateString(from)) return res.status(400).json({ success: false, message: 'Invalid from date' });
    if (to !== undefined && !isValidDateString(to)) return res.status(400).json({ success: false, message: 'Invalid to date' });
    if (from || to) {
      query.date = {};
      if (from) query.date.$gte = from;
      if (to) query.date.$lte = to;
    }

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const [records, count] = await Promise.all([
      Attendance.find(query).sort({ date: -1, _id: -1 }).skip((page - 1) * limit).limit(limit),
      Attendance.countDocuments(query),
    ]);

    return res.json({ success: true, staff: member, page, limit, count, totalPages: Math.ceil(count / limit), data: records });
  } catch (err) {
    logger.error('Staff Attendance History Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * POST /api/attendance/mark
 */
exports.markAttendance = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const policy = await getOrCreatePolicy(clinicId);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canCorrectAttendance) {
      return res.status(403).json({ success: false, message: 'Not authorized to mark or override attendance' });
    }

    const { staffId, date, status, note, clockIn, clockOut } = req.body;
    if (!staffId || !date || !status) {
      return res.status(400).json({ success: false, message: 'staffId, date, and status are required' });
    }
    if (!mongoose.isValidObjectId(staffId)) {
      return res.status(400).json({ success: false, message: 'Invalid staffId' });
    }
    if (!isValidDateString(date)) {
      return res.status(400).json({ success: false, message: 'date must be a valid YYYY-MM-DD date' });
    }
    if (note !== undefined && typeof note !== 'string') {
      return res.status(400).json({ success: false, message: 'note must be a string' });
    }
    if (typeof status !== 'string' || !ALLOWED_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, message: `Status must be one of: ${ALLOWED_STATUSES.join(', ')}` });
    }

    const staff = await User.findOne({ _id: staffId, ...buildTeamMemberQuery(clinicId) });
    if (!staff) {
      return res.status(404).json({ success: false, message: 'Staff not found' });
    }

    if (status === 'ABSENT') {
      const approvedLeave = await LeaveRequest.findOne({
        clinicId,
        staffId,
        status: 'APPROVED',
        durationMode: { $in: ['FULL_DAY', 'MULTI_DAY'] },
        workingDates: date,
      });
      if (approvedLeave) {
        return res.status(409).json({ success: false, message: 'Cannot mark staff ABSENT on an approved leave day' });
      }
    }

    const before = await Attendance.findOne({ clinicId, staffId, date }).lean();
    const updateData = {
      status,
      note: note?.trim() || '',
      correctedBy: req.user._id,
      correctedAt: new Date(),
      missedCheckoutFlag: false,
    };
    if (clockIn !== undefined && clockIn !== null && clockIn !== '') {
      const parsedClockIn = new Date(clockIn);
      if (Number.isNaN(parsedClockIn.getTime())) {
        return res.status(400).json({ success: false, message: 'Invalid clockIn date' });
      }
      updateData.clockIn = parsedClockIn;
    }
    if (clockOut !== undefined && clockOut !== null && clockOut !== '') {
      const parsedClockOut = new Date(clockOut);
      if (Number.isNaN(parsedClockOut.getTime())) {
        return res.status(400).json({ success: false, message: 'Invalid clockOut date' });
      }
      updateData.clockOut = parsedClockOut;
      const effectiveIn = updateData.clockIn || before?.clockIn;
      if (effectiveIn) {
        if (parsedClockOut < new Date(effectiveIn)) {
          return res.status(400).json({ success: false, message: 'clockOut must be after clockIn' });
        }
        updateData.durationMinutes = Math.round((parsedClockOut - new Date(effectiveIn)) / (1000 * 60));
      }
    }

    const attendance = await Attendance.findOneAndUpdate(
      { clinicId, staffId, date },
      { $set: updateData },
      { returnDocument: 'after', upsert: true, runValidators: true }
    );

    await recordAuditLog({
      clinicId,
      entityType: 'ATTENDANCE',
      entityId: attendance._id,
      targetUserId: staffId,
      actorUserId: req.user._id,
      action: before ? 'ATTENDANCE_CORRECTED' : 'ATTENDANCE_MARKED',
      beforeState: before ? { status: before.status, clockIn: before.clockIn, clockOut: before.clockOut } : null,
      afterState: { status: attendance.status, clockIn: attendance.clockIn, clockOut: attendance.clockOut },
      reason: updateData.note,
    });

    return res.json({
      success: true,
      message: 'Attendance marked successfully',
      data: attendance,
    });
  } catch (err) {
    logger.error('Mark Attendance Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * PATCH /api/attendance/:id/correct
 * Permission-based correction requiring an audit reason
 */
exports.correctAttendance = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const policy = await getOrCreatePolicy(clinicId);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canCorrectAttendance) {
      return res.status(403).json({ success: false, message: 'Not authorized to correct attendance' });
    }
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid attendance ID' });
    }

    const { status, clockIn, clockOut, reason, note } = req.body;
    if (typeof reason !== 'string' || !reason.trim()) {
      return res.status(400).json({ success: false, message: 'Correction reason is required for the audit trail' });
    }
    if (status !== undefined && (typeof status !== 'string' || !ALLOWED_STATUSES.includes(status))) {
      return res.status(400).json({ success: false, message: `Status must be one of: ${ALLOWED_STATUSES.join(', ')}` });
    }
    if (note !== undefined && typeof note !== 'string') {
      return res.status(400).json({ success: false, message: 'note must be a string' });
    }

    const record = await Attendance.findOne({ _id: req.params.id, clinicId });
    if (!record) return res.status(404).json({ success: false, message: 'Attendance record not found' });

    if (status === 'ABSENT' && record.leaveRequestId && record.leavePortion === 'FULL') {
      return res.status(409).json({ success: false, message: 'Cannot mark an approved full-day leave record as ABSENT' });
    }

    const beforeState = {
      status: record.status,
      clockIn: record.clockIn,
      clockOut: record.clockOut,
      durationMinutes: record.durationMinutes,
    };

    if (clockIn !== undefined) {
      if (clockIn === null || clockIn === '') record.clockIn = null;
      else {
        const dt = new Date(clockIn);
        if (Number.isNaN(dt.getTime())) return res.status(400).json({ success: false, message: 'Invalid clockIn' });
        record.clockIn = dt;
      }
    }
    if (clockOut !== undefined) {
      if (clockOut === null || clockOut === '') record.clockOut = null;
      else {
        const dt = new Date(clockOut);
        if (Number.isNaN(dt.getTime())) return res.status(400).json({ success: false, message: 'Invalid clockOut' });
        record.clockOut = dt;
      }
    }
    if (record.clockIn && record.clockOut) {
      if (record.clockOut < record.clockIn) {
        return res.status(400).json({ success: false, message: 'clockOut must be after clockIn' });
      }
      record.durationMinutes = Math.round((record.clockOut - record.clockIn) / (1000 * 60));
    }
    if (status) record.status = status;
    if (note !== undefined) record.note = note.trim();
    record.missedCheckoutFlag = false;
    record.correctedBy = req.user._id;
    record.correctedAt = new Date();

    await record.save();

    await recordAuditLog({
      clinicId,
      entityType: 'ATTENDANCE',
      entityId: record._id,
      targetUserId: record.staffId,
      actorUserId: req.user._id,
      action: 'ATTENDANCE_CORRECTED',
      beforeState,
      afterState: {
        status: record.status,
        clockIn: record.clockIn,
        clockOut: record.clockOut,
        durationMinutes: record.durationMinutes,
      },
      reason: reason.trim(),
    });

    await createNotifications([{
      clinicId,
      userId: record.staffId,
      type: 'ATTENDANCE_CORRECTED',
      title: 'Attendance record updated',
      message: `Your attendance for ${record.date} was updated to ${record.status}. Reason: ${reason.trim()}`,
      entityType: 'ATTENDANCE',
      entityId: record._id,
    }]);

    return res.json({ success: true, message: 'Attendance corrected successfully', data: record });
  } catch (err) {
    logger.error('Correct Attendance Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * POST /api/attendance/reconcile
 * Marks missing non-leave working staff as ABSENT & flags missed check-outs
 */
exports.reconcileDay = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const policy = await getOrCreatePolicy(clinicId);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canCorrectAttendance) {
      return res.status(403).json({ success: false, message: 'Not authorized to reconcile attendance' });
    }

    const now = new Date();
    const today = formatDateInTimezone(now, policy.timezone);
    const targetDate = req.body.date || shiftDateString(today, -1);
    if (!isValidDateString(targetDate)) {
      return res.status(400).json({ success: false, message: 'date must be YYYY-MM-DD' });
    }

    const weekday = getWeekdayKey(targetDate);
    const isHoliday = await Holiday.exists({ clinicId, date: targetDate, isActive: true });
    const isWeekend = (policy.weekendDays || ['sun']).includes(weekday);

    const cutoff = new Date(now.getTime() - policy.missedCheckoutHours * 60 * 60 * 1000);
    const staleOpen = await Attendance.find({
      clinicId,
      clockIn: { $lte: cutoff },
      clockOut: null,
      missedCheckoutFlag: { $ne: true },
    });

    for (const rec of staleOpen) {
      rec.missedCheckoutFlag = true;
      await rec.save();
    }
    if (staleOpen.length) {
      await createNotifications(staleOpen.map((rec) => ({
        clinicId,
        userId: rec.staffId,
        type: 'MISSED_CHECKOUT',
        title: 'Missed check-out flagged',
        message: `Your shift on ${rec.date} remained open past ${policy.missedCheckoutHours} hours and needs admin correction.`,
        entityType: 'ATTENDANCE',
        entityId: rec._id,
      })));
    }

    let markedAbsent = 0;
    if (!isHoliday && !isWeekend) {
      const [members, existingAtt, approvedLeaves] = await Promise.all([
        User.find(buildTeamMemberQuery(clinicId)).select('_id workingHours').lean(),
        Attendance.find({ clinicId, date: targetDate }).select('staffId').lean(),
        LeaveRequest.find({
          clinicId,
          status: 'APPROVED',
          startDate: { $lte: targetDate },
          endDate: { $gte: targetDate },
        }).select('staffId workingDates').lean(),
      ]);

      const attSet = new Set(existingAtt.map((a) => String(a.staffId)));
      const leaveSet = new Set(
        approvedLeaves
          .filter((l) => Array.isArray(l.workingDates) && l.workingDates.includes(targetDate))
          .map((l) => String(l.staffId))
      );

      for (const m of members) {
        const sid = String(m._id);
        if (attSet.has(sid) || leaveSet.has(sid)) continue;
        if (m.workingHours?.[weekday]?.working === false) continue;
        try {
          await Attendance.create({
            clinicId,
            staffId: m._id,
            date: targetDate,
            status: 'ABSENT',
            shiftTimezone: policy.timezone,
            note: 'Auto-reconciled: no check-in or approved leave',
          });
          markedAbsent += 1;
        } catch (dupErr) {
          if (dupErr.code !== 11000) throw dupErr;
        }
      }
    }

    return res.json({
      success: true,
      date: targetDate,
      isHoliday: Boolean(isHoliday),
      isWeekend,
      markedAbsent,
      missedCheckoutsFlagged: staleOpen.length,
    });
  } catch (err) {
    logger.error('Reconcile Attendance Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * GET /api/attendance/summary
 */
exports.getAttendanceSummary = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const policy = await getOrCreatePolicy(clinicId);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canViewTeamAttendance) {
      return res.status(403).json({ success: false, message: 'Not authorized to view attendance summary' });
    }

    const { staffId, from, to, month } = req.query;
    const matchStage = { clinicId: new mongoose.Types.ObjectId(clinicId) };

    if (staffId) {
      if (!mongoose.isValidObjectId(staffId)) return res.status(400).json({ success: false, message: 'Invalid staffId' });
      matchStage.staffId = new mongoose.Types.ObjectId(staffId);
    }

    let rangeFrom = from;
    let rangeTo = to;
    if (month !== undefined) {
      if (typeof month !== 'string' || !MONTH_REGEX.test(month)) {
        return res.status(400).json({ success: false, message: 'month must be in YYYY-MM format' });
      }
      const resolved = await resolveMonthRange(month);
      rangeFrom = resolved.from;
      rangeTo = resolved.to;
    } else {
      if (from !== undefined && !isValidDateString(from)) return res.status(400).json({ success: false, message: 'from must be a valid YYYY-MM-DD date' });
      if (to !== undefined && !isValidDateString(to)) return res.status(400).json({ success: false, message: 'to must be a valid YYYY-MM-DD date' });
    }

    if (rangeFrom || rangeTo) {
      matchStage.date = {};
      if (rangeFrom) matchStage.date.$gte = rangeFrom;
      if (rangeTo) matchStage.date.$lte = rangeTo;
    }

    const summary = await Attendance.aggregate([
      { $match: matchStage },
      {
        $group: {
          _id: '$staffId',
          present: { $sum: { $cond: [{ $eq: ['$status', 'PRESENT'] }, 1, 0] } },
          absent: { $sum: { $cond: [{ $eq: ['$status', 'ABSENT'] }, 1, 0] } },
          half_day: { $sum: { $cond: [{ $eq: ['$status', 'HALF_DAY'] }, 1, 0] } },
          late: { $sum: { $cond: [{ $eq: ['$status', 'LATE'] }, 1, 0] } },
          on_leave: { $sum: { $cond: [{ $eq: ['$status', 'ON_LEAVE'] }, 1, 0] } },
          totalMinutes: { $sum: { $ifNull: ['$durationMinutes', 0] } },
        },
      },
      {
        $lookup: {
          from: 'users',
          localField: '_id',
          foreignField: '_id',
          as: 'staff',
        },
      },
      { $unwind: '$staff' },
      {
        $project: {
          staffId: '$_id',
          staffname: '$staff.staffname',
          email: '$staff.email',
          role: '$staff.role',
          department: '$staff.department',
          present: 1,
          absent: 1,
          half_day: 1,
          late: 1,
          on_leave: 1,
          totalHours: { $round: [{ $divide: ['$totalMinutes', 60] }, 2] },
        },
      },
      { $sort: { staffname: 1 } },
    ]);

    return res.json({ success: true, count: summary.length, data: summary });
  } catch (err) {
    logger.error('Summary Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * GET /api/attendance/audit-logs
 */
exports.getAuditLogs = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const policy = await getOrCreatePolicy(clinicId);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canViewTeamAttendance) {
      return res.status(403).json({ success: false, message: 'Not authorized to view audit logs' });
    }

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const query = { clinicId };
    if (req.query.entityType && ['ATTENDANCE', 'LEAVE_REQUEST', 'LEAVE_POLICY', 'HOLIDAY'].includes(req.query.entityType)) {
      query.entityType = req.query.entityType;
    }

    const [data, count] = await Promise.all([
      AttendanceAuditLog.find(query)
        .populate('actorUserId', 'staffname email role')
        .populate('targetUserId', 'staffname email role')
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      AttendanceAuditLog.countDocuments(query),
    ]);

    return res.json({ success: true, page, limit, count, totalPages: Math.ceil(count / limit), data });
  } catch (err) {
    logger.error('Audit Logs Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * GET /api/attendance/export?format=csv|xlsx&from=&to=&staffId=
 */
exports.exportAttendance = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const policy = await getOrCreatePolicy(clinicId);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canExportReports) {
      return res.status(403).json({ success: false, message: 'Not authorized to export attendance reports' });
    }

    const { format = 'csv', from, to, staffId } = req.query;
    if (!['csv', 'xlsx'].includes(String(format).toLowerCase())) {
      return res.status(400).json({ success: false, message: 'format must be csv or xlsx' });
    }
    const query = { clinicId };
    if (staffId) {
      if (!mongoose.isValidObjectId(staffId)) return res.status(400).json({ success: false, message: 'Invalid staffId' });
      query.staffId = staffId;
    }
    if (from !== undefined && !isValidDateString(from)) return res.status(400).json({ success: false, message: 'Invalid from date' });
    if (to !== undefined && !isValidDateString(to)) return res.status(400).json({ success: false, message: 'Invalid to date' });
    if (from || to) {
      query.date = {};
      if (from) query.date.$gte = from;
      if (to) query.date.$lte = to;
    }

    const records = await Attendance.find(query)
      .populate('staffId', 'staffname email role department')
      .sort({ date: -1, _id: -1 })
      .limit(5000)
      .lean();

    const headers = ['Date', 'Staff Name', 'Email', 'Role', 'Department', 'Status', 'Leave Portion', 'Clock In', 'Clock Out', 'Duration (min)', 'Note'];
    const rows = records.map((r) => [
      safeExportCell(r.date),
      safeExportCell(r.staffId?.staffname || ''),
      safeExportCell(r.staffId?.email || ''),
      safeExportCell(r.staffId?.role || ''),
      safeExportCell(r.staffId?.department || ''),
      safeExportCell(r.status),
      safeExportCell(r.leavePortion || 'NONE'),
      safeExportCell(r.clockIn ? new Date(r.clockIn).toISOString() : ''),
      safeExportCell(r.clockOut ? new Date(r.clockOut).toISOString() : ''),
      r.durationMinutes ?? 0,
      safeExportCell(r.note || ''),
    ]);

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
    XLSX.utils.book_append_sheet(wb, ws, 'Attendance');
    res.set('Cache-Control', 'no-store');

    if (String(format).toLowerCase() === 'xlsx') {
      const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
      return res
        .attachment('attendance-report.xlsx')
        .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        .send(buffer);
    }

    const csv = XLSX.utils.sheet_to_csv(ws);
    return res.attachment('attendance-report.csv').type('text/csv').send(csv);
  } catch (err) {
    logger.error('Export Attendance Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * DELETE /api/attendance/:id
 */
exports.deleteAttendance = async (req, res) => {
  try {
    const policy = await getOrCreatePolicy(req.clinicId);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canCorrectAttendance) {
      return res.status(403).json({ success: false, message: 'Not authorized to delete attendance records' });
    }
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid attendance ID' });
    }
    const record = await Attendance.findOneAndDelete({
      _id: req.params.id,
      clinicId: req.clinicId,
    });

    if (!record) {
      return res.status(404).json({ success: false, message: 'Record not found' });
    }

    await recordAuditLog({
      clinicId: req.clinicId,
      entityType: 'ATTENDANCE',
      entityId: record._id,
      targetUserId: record.staffId,
      actorUserId: req.user._id,
      action: 'ATTENDANCE_DELETED',
      beforeState: { date: record.date, status: record.status },
      reason: 'Deleted by clinic admin',
    });

    return res.json({ success: true, message: 'Attendance record deleted' });
  } catch (err) {
    logger.error('Delete Attendance Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};
