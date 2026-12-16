const Attendance = require('../models/Attendance');
const User = require('../models/User');
const mongoose = require('mongoose');
const logger = require('../utils/logger');

const DATE_STRING_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const ALLOWED_STATUSES = ['PRESENT', 'ABSENT', 'HALF_DAY', 'LATE'];
const isValidDateString = (value) => {
  if (typeof value !== 'string' || !DATE_STRING_REGEX.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

// Helper: return today's date as YYYY-MM-DD in local time
function todayString() {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

// Helper: compute status based on clockIn time
function computeStatus(clockIn) {
  const hour = clockIn.getHours();
  const minute = clockIn.getMinutes();
  const totalMinutes = hour * 60 + minute;
  // Example rule: late if clocked in after 09:15
  if (totalMinutes > 9 * 60 + 15) return 'LATE';
  return 'PRESENT';
}


/**
 * ============================
 * CLOCK IN
 * POST /api/attendance/clock-in
 * Staff clocks themselves in (role: STAFF / DOCTOR)
 * ============================
 */
exports.clockIn = async (req, res) => {
  try {
    const staffId = req.user.id;
    const clinicId = req.clinicId;
    const date = todayString();
    if (req.body.note !== undefined && typeof req.body.note !== 'string') {
      return res.status(400).json({ success: false, message: 'note must be a string' });
    }

    // Prevent duplicate clock-in on the same day
    const existing = await Attendance.findOne({ clinicId, staffId, date });

    if (existing) {
      return res.status(409).json({
        success: false,
        message: existing.clockIn
          ? 'Already clocked in today'
          : 'Attendance record already exists for today'
      });
    }

    const clockIn = new Date();
    const status = computeStatus(clockIn);

    const attendance = await Attendance.create({
      clinicId,
      staffId,
      date,
      clockIn,
      status,
      note: req.body.note?.trim() || ''
    });

    return res.status(201).json({
      success: true,
      message: 'Clocked in successfully',
      data: attendance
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
 * ============================
 * CLOCK OUT
 * POST /api/attendance/clock-out
 * Staff clocks themselves out (role: STAFF / DOCTOR)
 * ============================
 */
exports.clockOut = async (req, res) => {
  try {
    const staffId = req.user.id;
    const clinicId = req.clinicId;
    const date = todayString();
    if (req.body.note !== undefined && typeof req.body.note !== 'string') {
      return res.status(400).json({ success: false, message: 'note must be a string' });
    }

    const attendance = await Attendance.findOne({ clinicId, staffId, date });

    if (!attendance) {
      return res.status(404).json({
        success: false,
        message: 'No clock-in record found for today. Please clock in first.'
      });
    }

    if (attendance.clockOut) {
      return res.status(409).json({
        success: false,
        message: 'Already clocked out today'
      });
    }

    const clockOut = new Date();
    const durationMinutes = Math.round(
      (clockOut - attendance.clockIn) / (1000 * 60)
    );

    // Mark HALF_DAY if worked less than 4 hours
    let status = attendance.status;
    if (durationMinutes < 4 * 60) {
      status = 'HALF_DAY';
    }

    attendance.clockOut = clockOut;
    attendance.durationMinutes = durationMinutes;
    attendance.status = status;
    if (req.body.note) attendance.note = req.body.note.trim();

    await attendance.save();

    return res.json({
      success: true,
      message: 'Clocked out successfully',
      data: attendance
    });

  } catch (err) {
    logger.error('Clock Out Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};


/**
 * ============================
 * GET MY ATTENDANCE
 * GET /api/attendance/me
 * Staff views their own attendance history
 * ============================
 */
exports.getMyAttendance = async (req, res) => {
  try {
    const staffId = req.user.id;
    const clinicId = req.clinicId;

    const { from, to, cursor, limit = 20 } = req.query;

    const query = { clinicId, staffId };

    if (from !== undefined && !isValidDateString(from)) {
      return res.status(400).json({ success: false, message: 'from must be a valid YYYY-MM-DD date' });
    }
    if (to !== undefined && !isValidDateString(to)) {
      return res.status(400).json({ success: false, message: 'to must be a valid YYYY-MM-DD date' });
    }
    if (from || to) {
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
        .sort({ date: -1, _id: -1 })
        .skip(page === null ? 0 : (page - 1) * pageLimit)
        .limit(pageLimit + 1),
      page === null ? null : Attendance.countDocuments(query)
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
      data: records
    });

  } catch (err) {
    console.error('Get My Attendance Error:', err);
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};


/**
 * ============================
 * GET TODAY STATUS (self)
 * GET /api/attendance/me/today
 * ============================
 */
exports.getTodayStatus = async (req, res) => {
  try {
    const staffId = req.user.id;
    const clinicId = req.clinicId;

    const record = await Attendance.findOne({
      clinicId,
      staffId,
      date: todayString()
    });

    return res.json({
      success: true,
      data: record || null,
      isClockedIn: !!(record && record.clockIn && !record.clockOut),
      isClockedOut: !!(record && record.clockOut)
    });

  } catch (err) {
    console.error('Today Status Error:', err);
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};


/**
 * ============================
 * ADMIN: LIST ATTENDANCE (all staff)
 * GET /api/attendance
 * Query: staffId, date, from, to, status, cursor, limit
 * ============================
 */
exports.listAttendance = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const { staffId, date, from, to, status, cursor, limit = 20 } = req.query;

    const query = { clinicId };

    if (staffId) {
      if (!mongoose.isValidObjectId(staffId)) return res.status(400).json({ success: false, message: 'Invalid staffId' });
      query.staffId = staffId;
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
        .populate('staffId', 'staffname email role')
        .sort({ date: -1, _id: -1 })
        .skip(page === null ? 0 : (page - 1) * pageLimit)
        .limit(pageLimit + 1),
      page === null ? null : Attendance.countDocuments(query)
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
      data: records
    });

  } catch (err) {
    console.error('List Attendance Error:', err);
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};


/**
 * ============================
 * ADMIN: MARK ATTENDANCE MANUALLY
 * POST /api/attendance/mark
 * Mark a staff member as ABSENT or override a record
 * ============================
 */
exports.markAttendance = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const { staffId, date, status, note, clockIn, clockOut } = req.body;

    if (!staffId || !date || !status) {
      return res.status(400).json({
        success: false,
        message: 'staffId, date, and status are required'
      });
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
      return res.status(400).json({
        success: false,
        message: `Status must be one of: ${ALLOWED_STATUSES.join(', ')}`
      });
    }

    // Verify staff belongs to this clinic
    const staff = await User.findOne({ _id: staffId, clinicId, isDeleted: { $ne: true } });
    if (!staff) {
      return res.status(404).json({ success: false, message: 'Staff not found' });
    }

    const updateData = { status, note: note?.trim() || '' };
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
      if (updateData.clockIn) {
        if (parsedClockOut < updateData.clockIn) {
          return res.status(400).json({ success: false, message: 'clockOut must be after clockIn' });
        }
        updateData.durationMinutes = Math.round(
          (parsedClockOut - updateData.clockIn) / (1000 * 60)
        );
      }
    }

    const attendance = await Attendance.findOneAndUpdate(
      { clinicId, staffId, date },
      { $set: updateData },
      { returnDocument: 'after', upsert: true, runValidators: true }
    );

    return res.json({
      success: true,
      message: 'Attendance marked successfully',
      data: attendance
    });

  } catch (err) {
    logger.error('Mark Attendance Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};


/**
 * ============================
 * ADMIN: GET ATTENDANCE SUMMARY
 * GET /api/attendance/summary
 * Query: staffId (optional), from, to
 * Returns per-staff totals: present, absent, half_day, late, totalHours
 * ============================
 */
exports.getAttendanceSummary = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const { staffId, from, to } = req.query;

    const matchStage = {
      clinicId: new mongoose.Types.ObjectId(clinicId)
    };

    if (staffId) {
      if (!mongoose.isValidObjectId(staffId)) return res.status(400).json({ success: false, message: 'Invalid staffId' });
      matchStage.staffId = new mongoose.Types.ObjectId(staffId);
    }

    if (from !== undefined && !isValidDateString(from)) return res.status(400).json({ success: false, message: 'from must be a valid YYYY-MM-DD date' });
    if (to !== undefined && !isValidDateString(to)) return res.status(400).json({ success: false, message: 'to must be a valid YYYY-MM-DD date' });
    if (from || to) {
      matchStage.date = {};
      if (from) matchStage.date.$gte = from;
      if (to) matchStage.date.$lte = to;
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
          totalMinutes: { $sum: { $ifNull: ['$durationMinutes', 0] } }
        }
      },
      {
        $lookup: {
          from: 'users',
          localField: '_id',
          foreignField: '_id',
          as: 'staff'
        }
      },
      { $unwind: '$staff' },
      {
        $project: {
          staffId: '$_id',
          staffname: '$staff.staffname',
          email: '$staff.email',
          role: '$staff.role',
          present: 1,
          absent: 1,
          half_day: 1,
          late: 1,
          totalHours: { $round: [{ $divide: ['$totalMinutes', 60] }, 2] }
        }
      },
      { $sort: { staffname: 1 } }
    ]);

    return res.json({
      success: true,
      count: summary.length,
      data: summary
    });

  } catch (err) {
    console.error('Summary Error:', err);
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};


/**
 * ============================
 * ADMIN: DELETE ATTENDANCE RECORD
 * DELETE /api/attendance/:id
 * ============================
 */
exports.deleteAttendance = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid attendance ID' });
    }
    const record = await Attendance.findOneAndDelete({
      _id: req.params.id,
      clinicId: req.clinicId
    });

    if (!record) {
      return res.status(404).json({ success: false, message: 'Record not found' });
    }

    return res.json({ success: true, message: 'Attendance record deleted' });

  } catch (err) {
    logger.error('Delete Attendance Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};
