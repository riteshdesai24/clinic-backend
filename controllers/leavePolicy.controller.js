const mongoose = require('mongoose');
const LeavePolicy = require('../models/LeavePolicy');
const { LEAVE_TYPES, WEEKDAYS } = require('../models/LeavePolicy');
const Holiday = require('../models/Holiday');
const LeaveBalance = require('../models/LeaveBalance');
const logger = require('../utils/logger');
const {
  isValidDateString,
  isValidTimezone,
  formatDateInTimezone,
  getOrCreatePolicy,
  computeCapabilities,
  recordAuditLog,
} = require('../utils/attendancePolicy');

exports.getPolicy = async (req, res) => {
  try {
    const policy = await getOrCreatePolicy(req.clinicId);
    return res.json({
      success: true,
      data: policy,
      capabilities: computeCapabilities(req.user, policy),
    });
  } catch (err) {
    logger.error('Get Leave Policy Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

exports.updatePolicy = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const current = await getOrCreatePolicy(clinicId);
    const caps = computeCapabilities(req.user, current);
    if (!caps.canConfigurePolicies) {
      return res.status(403).json({ success: false, message: 'Not authorized to update clinic leave policies' });
    }

    const beforeState = current.toObject();
    const updates = {};
    const body = req.body || {};

    if (Object.hasOwn(body, 'timezone')) {
      if (!isValidTimezone(body.timezone)) {
        return res.status(400).json({ success: false, message: 'Invalid IANA timezone' });
      }
      updates.timezone = body.timezone.trim();
    }
    if (Object.hasOwn(body, 'defaultShiftStart')) {
      if (typeof body.defaultShiftStart !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(body.defaultShiftStart)) {
        return res.status(400).json({ success: false, message: 'defaultShiftStart must be in HH:MM format' });
      }
      updates.defaultShiftStart = body.defaultShiftStart;
    }
    for (const [field, min, max] of [
      ['lateGraceMinutes', 0, 240],
      ['halfDayThresholdMinutes', 30, 720],
      ['missedCheckoutHours', 4, 48],
      ['minCoveragePercent', 0, 100],
    ]) {
      if (!Object.hasOwn(body, field)) continue;
      if (typeof body[field] !== 'number' || !Number.isInteger(body[field]) || body[field] < min || body[field] > max) {
        return res.status(400).json({ success: false, message: `${field} must be an integer between ${min} and ${max}` });
      }
      updates[field] = body[field];
    }
    for (const boolField of ['allowOvernightShift', 'doctorCanApproveStaffLeave']) {
      if (!Object.hasOwn(body, boolField)) continue;
      if (typeof body[boolField] !== 'boolean') {
        return res.status(400).json({ success: false, message: `${boolField} must be a boolean` });
      }
      updates[boolField] = body[boolField];
    }
    if (Object.hasOwn(body, 'weekendDays')) {
      if (!Array.isArray(body.weekendDays) || body.weekendDays.some((d) => typeof d !== 'string' || !WEEKDAYS.includes(d))) {
        return res.status(400).json({ success: false, message: 'weekendDays must be an array of valid weekday codes' });
      }
      updates.weekendDays = [...new Set(body.weekendDays)];
    }
    if (Object.hasOwn(body, 'enabledLeaveTypes')) {
      if (!Array.isArray(body.enabledLeaveTypes) || !body.enabledLeaveTypes.length || body.enabledLeaveTypes.some((t) => !LEAVE_TYPES.includes(t))) {
        return res.status(400).json({ success: false, message: 'enabledLeaveTypes must be a non-empty array of valid leave types' });
      }
      updates.enabledLeaveTypes = [...new Set(body.enabledLeaveTypes)];
    }
    if (Object.hasOwn(body, 'annualAllowances')) {
      if (!body.annualAllowances || typeof body.annualAllowances !== 'object' || Array.isArray(body.annualAllowances)) {
        return res.status(400).json({ success: false, message: 'annualAllowances must be an object' });
      }
      const nextAllowances = { ...(current.annualAllowances?.toObject?.() || current.annualAllowances || {}) };
      for (const [k, v] of Object.entries(body.annualAllowances)) {
        if (!LEAVE_TYPES.includes(k)) {
          return res.status(400).json({ success: false, message: `Unsupported leave type allowance: ${k}` });
        }
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 365) {
          return res.status(400).json({ success: false, message: `Allowance for ${k} must be between 0 and 365` });
        }
        nextAllowances[k] = v;
      }
      updates.annualAllowances = nextAllowances;
    }

    if (!Object.keys(updates).length) {
      return res.status(400).json({ success: false, message: 'No updatable policy fields provided' });
    }

    const updated = await LeavePolicy.findOneAndUpdate(
      { clinicId },
      { $set: updates },
      { returnDocument: 'after', runValidators: true }
    );

    if (updates.annualAllowances) {
      const currentYear = Number(formatDateInTimezone(new Date(), updated.timezone).slice(0, 4));
      await LeaveBalance.updateMany(
        { clinicId, year: currentYear },
        { $set: { allowances: updated.annualAllowances } }
      );
    }

    await recordAuditLog({
      clinicId,
      entityType: 'LEAVE_POLICY',
      entityId: updated._id,
      actorUserId: req.user._id,
      action: 'POLICY_UPDATED',
      beforeState,
      afterState: updates,
    });

    return res.json({ success: true, message: 'Leave policy updated', data: updated });
  } catch (err) {
    logger.error('Update Leave Policy Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

exports.listHolidays = async (req, res) => {
  try {
    const query = { clinicId: req.clinicId, isActive: true };
    if (req.query.year !== undefined) {
      if (!/^\d{4}$/.test(String(req.query.year))) {
        return res.status(400).json({ success: false, message: 'year must be 4 digits' });
      }
      query.date = { $gte: `${req.query.year}-01-01`, $lte: `${req.query.year}-12-31` };
    }
    const holidays = await Holiday.find(query).sort({ date: 1 }).lean();
    return res.json({ success: true, count: holidays.length, data: holidays });
  } catch (err) {
    logger.error('List Holidays Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

exports.createHoliday = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const policy = await getOrCreatePolicy(clinicId);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canConfigurePolicies) {
      return res.status(403).json({ success: false, message: 'Not authorized to manage clinic holidays' });
    }

    const { date, name, type = 'CLINIC' } = req.body;
    if (!isValidDateString(date)) {
      return res.status(400).json({ success: false, message: 'date must be a valid YYYY-MM-DD date' });
    }
    if (typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ success: false, message: 'Holiday name is required' });
    }
    if (typeof type !== 'string' || !['PUBLIC', 'NATIONAL', 'CLINIC'].includes(type)) {
      return res.status(400).json({ success: false, message: 'Invalid holiday type' });
    }

    const holiday = await Holiday.create({
      clinicId,
      date,
      name: name.trim(),
      type,
      isActive: true,
    });

    await recordAuditLog({
      clinicId,
      entityType: 'HOLIDAY',
      entityId: holiday._id,
      actorUserId: req.user._id,
      action: 'HOLIDAY_CREATED',
      afterState: { date: holiday.date, name: holiday.name, type: holiday.type },
    });

    return res.status(201).json({ success: true, message: 'Holiday created', data: holiday });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ success: false, message: 'A holiday already exists on this date' });
    }
    logger.error('Create Holiday Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

exports.deleteHoliday = async (req, res) => {
  try {
    const clinicId = req.clinicId;
    const policy = await getOrCreatePolicy(clinicId);
    const caps = computeCapabilities(req.user, policy);
    if (!caps.canConfigurePolicies) {
      return res.status(403).json({ success: false, message: 'Not authorized to manage clinic holidays' });
    }
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid holiday ID' });
    }
    const holiday = await Holiday.findOneAndDelete({ _id: req.params.id, clinicId });
    if (!holiday) return res.status(404).json({ success: false, message: 'Holiday not found' });

    await recordAuditLog({
      clinicId,
      entityType: 'HOLIDAY',
      entityId: holiday._id,
      actorUserId: req.user._id,
      action: 'HOLIDAY_DELETED',
      beforeState: { date: holiday.date, name: holiday.name },
    });

    return res.json({ success: true, message: 'Holiday deleted' });
  } catch (err) {
    logger.error('Delete Holiday Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};
