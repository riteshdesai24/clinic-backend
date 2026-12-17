const LeavePolicy = require('../models/LeavePolicy');
const { LEAVE_TYPES } = require('../models/LeavePolicy');
const Holiday = require('../models/Holiday');
const LeaveBalance = require('../models/LeaveBalance');
const AttendanceAuditLog = require('../models/AttendanceAuditLog');
const Notification = require('../models/Notification');
const { isClinicAdminRole } = require('./clinicAdminRoles');
const logger = require('./logger');

const DATE_STRING_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const WEEKDAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function isValidDateString(value) {
  if (typeof value !== 'string' || !DATE_STRING_REGEX.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isValidTimezone(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz.trim() }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function formatDateInTimezone(date = new Date(), timeZone = 'Asia/Kolkata') {
  const safeTz = isValidTimezone(timeZone) ? timeZone : 'Asia/Kolkata';
  // en-CA formats reliably as YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function getTimeMinutesInTimezone(date = new Date(), timeZone = 'Asia/Kolkata') {
  const safeTz = isValidTimezone(timeZone) ? timeZone : 'Asia/Kolkata';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: safeTz,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0) % 24;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return hour * 60 + minute;
}

function shiftDateString(dateStr, deltaDays) {
  const dt = new Date(`${dateStr}T00:00:00.000Z`);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

function getWeekdayKey(dateStr) {
  const dt = new Date(`${dateStr}T00:00:00.000Z`);
  return WEEKDAY_KEYS[dt.getUTCDay()];
}

function parseHHMM(hhmm, fallback = 9 * 60) {
  if (typeof hhmm !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(hhmm)) return fallback;
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

async function getOrCreatePolicy(clinicId) {
  return LeavePolicy.findOneAndUpdate(
    { clinicId },
    { $setOnInsert: { clinicId } },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
  );
}

function computeAttendanceStatus({ clockInDate, user, policy }) {
  const tz = policy?.timezone || 'Asia/Kolkata';
  const dateStr = formatDateInTimezone(clockInDate, tz);
  const weekday = getWeekdayKey(dateStr);
  const userOpening = user?.workingHours?.[weekday]?.working
    ? user.workingHours[weekday].openingTime
    : null;
  const shiftStartMinutes = parseHHMM(userOpening || policy?.defaultShiftStart, 9 * 60);
  const grace = Number.isFinite(policy?.lateGraceMinutes) ? policy.lateGraceMinutes : 15;
  const actualMinutes = getTimeMinutesInTimezone(clockInDate, tz);
  return actualMinutes > shiftStartMinutes + grace ? 'LATE' : 'PRESENT';
}

async function calculateLeaveWorkingDates({ clinicId, startDate, endDate, durationMode, user, policy }) {
  const startMs = Date.parse(`${startDate}T00:00:00.000Z`);
  const endMs = Date.parse(`${endDate}T00:00:00.000Z`);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) {
    return { error: 'endDate must be on or after startDate' };
  }
  const calendarDays = Math.floor((endMs - startMs) / (24 * 60 * 60 * 1000)) + 1;
  if (calendarDays > 90) {
    return { error: 'A single leave request cannot exceed 90 calendar days' };
  }

  const holidays = await Holiday.find({
    clinicId,
    isActive: true,
    date: { $gte: startDate, $lte: endDate },
  }).lean();
  const holidayByDate = new Map(holidays.map((h) => [h.date, h.name]));
  const weekendSet = new Set(policy?.weekendDays || ['sun']);

  const workingDates = [];
  const skippedWeekends = [];
  const skippedHolidays = [];

  for (let i = 0; i < calendarDays; i += 1) {
    const dateStr = shiftDateString(startDate, i);
    const weekday = getWeekdayKey(dateStr);
    const userDay = user?.workingHours?.[weekday];
    const isNonWorkingUserDay = userDay && userDay.working === false;
    if (weekendSet.has(weekday) || isNonWorkingUserDay) {
      skippedWeekends.push(dateStr);
      continue;
    }
    if (holidayByDate.has(dateStr)) {
      skippedHolidays.push({ date: dateStr, name: holidayByDate.get(dateStr) });
      continue;
    }
    workingDates.push(dateStr);
  }

  const billableDays = durationMode === 'HALF_DAY'
    ? (workingDates.length ? 0.5 : 0)
    : workingDates.length;

  return { workingDates, billableDays, skippedWeekends, skippedHolidays };
}

function groupDaysByYear(workingDates, durationMode) {
  const byYear = new Map();
  const increment = durationMode === 'HALF_DAY' ? 0.5 : 1;
  for (const dateStr of workingDates) {
    const year = Number(dateStr.slice(0, 4));
    byYear.set(year, (byYear.get(year) || 0) + increment);
  }
  return byYear;
}

async function getOrCreateLeaveBalance({ clinicId, staffId, year, policy }) {
  const resolvedPolicy = policy || (await getOrCreatePolicy(clinicId));
  const allowances = {};
  for (const type of LEAVE_TYPES) {
    allowances[type] = resolvedPolicy.annualAllowances?.[type] ?? 0;
  }
  return LeaveBalance.findOneAndUpdate(
    { clinicId, staffId, year },
    { $setOnInsert: { clinicId, staffId, year, allowances } },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
  );
}

function formatBalanceSummary(balanceDoc) {
  const result = {};
  for (const type of LEAVE_TYPES) {
    const total = Number(balanceDoc?.allowances?.[type] ?? 0);
    const used = Number(balanceDoc?.used?.[type] ?? 0);
    const pending = Number(balanceDoc?.pending?.[type] ?? 0);
    result[type] = {
      total,
      used,
      pending,
      remaining: Math.max(0, Number((total - used - pending).toFixed(2))),
    };
  }
  return result;
}

function hasMatrixScope(matrix, moduleName, action) {
  const scope = matrix?.[moduleName]?.[action]?.scope;
  return Boolean(scope && !['none', 'inherit'].includes(scope));
}

const ROLE_LABELS = {
  ADMIN: 'Owner',
  ADMIN_DOCTOR: 'Owner and Doctor',
  DOCTOR: 'Doctor',
  STAFF: 'Staff',
};

function computeCapabilities(user, policy) {
  const isOwnerRole = isClinicAdminRole(user?.role); // ADMIN (Owner) or ADMIN_DOCTOR (Owner and Doctor)
  const isDoctor = user?.role === 'DOCTOR';
  const isStaff = user?.role === 'STAFF';
  const matrix = user?.accessMatrix || {};

  return {
    roleLabel: ROLE_LABELS[user?.role] || user?.role || '',
    isAdmin: isOwnerRole,
    isOwnerOrOwnerDoctor: isOwnerRole,
    isDoctor,
    isStaff,
    // Check-in / check-out is strictly for Doctor and Staff (never Owner or Owner and Doctor)
    canPunchSelf: isDoctor || isStaff,
    canViewTeamAttendance: isOwnerRole || (isDoctor && hasMatrixScope(matrix, 'attendance', 'report')),
    canCorrectAttendance: isOwnerRole || hasMatrixScope(matrix, 'attendance', 'edit'),
    canApproveLeave:
      isOwnerRole ||
      (isDoctor &&
        (hasMatrixScope(matrix, 'leaveManagement', 'edit') || Boolean(policy?.doctorCanApproveStaffLeave))),
    canConfigurePolicies: isOwnerRole || hasMatrixScope(matrix, 'leaveManagement', 'entry'),
    canExportReports: isOwnerRole || (isDoctor && hasMatrixScope(matrix, 'attendance', 'report')),
  };
}

async function recordAuditLog({ clinicId, entityType, entityId, targetUserId = null, actorUserId, action, beforeState = null, afterState = null, reason = '' }) {
  try {
    await AttendanceAuditLog.create({
      clinicId,
      entityType,
      entityId,
      targetUserId,
      actorUserId,
      action,
      beforeState,
      afterState,
      reason: String(reason || '').slice(0, 1000),
    });
  } catch (err) {
    logger.error('Failed to write AttendanceAuditLog', { error: err.message, action });
  }
}

async function createNotifications(items) {
  if (!Array.isArray(items) || !items.length) return;
  try {
    await Notification.insertMany(items);
  } catch (err) {
    logger.error('Failed to create notifications', { error: err.message });
  }
}

function safeExportCell(value) {
  const str = value === null || value === undefined ? '' : String(value);
  return /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
}

module.exports = {
  DATE_STRING_REGEX,
  WEEKDAY_KEYS,
  isValidDateString,
  isValidTimezone,
  formatDateInTimezone,
  getTimeMinutesInTimezone,
  shiftDateString,
  getWeekdayKey,
  getOrCreatePolicy,
  computeAttendanceStatus,
  calculateLeaveWorkingDates,
  groupDaysByYear,
  getOrCreateLeaveBalance,
  formatBalanceSummary,
  computeCapabilities,
  recordAuditLog,
  createNotifications,
  safeExportCell,
};
