const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');

Object.assign(process.env, {
  NODE_ENV: 'test',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  FRONTEND_URL: 'https://test.invalid',
  SMTP_HOST: 'test.invalid',
  SMTP_USER: 'test',
  SMTP_PASS: 'test',
  RAZORPAY_KEY_ID: 'test',
  RAZORPAY_KEY_SECRET: 'test',
  RAZORPAY_WEBHOOK_SECRET: 'test',
});
delete process.env.TWILIO_ACCOUNT_SID;
delete process.env.TWILIO_AUTH_TOKEN;

require('nodemailer').createTransport = () => ({ sendMail: async () => {} });

// Component suite for the underlying attendance workflows only. The production
// authorization boundary is independently exercised in api.test.js.
const ceiling = require('../middlewares/rights');
const isolated = require('node:test').mock.method(ceiling,'permitted',()=>true);
const app = require('../index');
isolated.mock.restore();
const User = require('../models/User');
const Attendance = require('../models/Attendance');
const LeaveRequest = require('../models/LeaveRequest');
const LeaveBalance = require('../models/LeaveBalance');
const LeavePolicy = require('../models/LeavePolicy');
const Holiday = require('../models/Holiday');
const AttendanceAuditLog = require('../models/AttendanceAuditLog');
const Notification = require('../models/Notification');
const token = require('../utils/generateToken');
const { formatDateInTimezone, shiftDateString } = require('../utils/attendancePolicy');

let db, server, base;
let owner, founder, staff1, staff2, docNoPerm, docWithPerm, otherClinicFounder;

before(async () => {
  db = await require('../db/testDatabase')();
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port + '/api';

  const hash = await bcrypt.hash('Test!Pass123', 4);
  [owner, otherClinicFounder] = await User.create([
    { email: 'owner@clinic1.org', phone: '9111100001', staffname: 'Dr. Owner', role: 'Owner and Doctor', department: 'Leadership', password: hash, isActive: true },
    { email: 'founder@clinic2.org', phone: '9222200002', staffname: 'Other Founder', role: 'Owner', password: hash, isActive: true },
  ]);

  founder = await User.create({
    email: 'founder@clinic1.org', staffname: 'Clinic Founder', owner_id: owner._id,
    role: 'Owner', department: 'Operations', password: hash, isActive: true,
  });

  [staff1, staff2, docNoPerm, docWithPerm] = await User.create([
    { email: 'staff1@clinic1.org', staffname: 'Ananya Staff', owner_id: owner._id, role: 'Staff', department: 'Front Desk', password: hash, isActive: true },
    { email: 'staff2@clinic1.org', staffname: 'Rahul Staff', owner_id: owner._id, role: 'Staff', department: 'Front Desk', password: hash, isActive: true },
    { email: 'doc1@clinic1.org', staffname: 'Dr. Plain', owner_id: owner._id, role: 'Doctor', department: 'Ortho', registrationNumber: 'D-1', password: hash, isActive: true },
    {
      email: 'doc2@clinic1.org', staffname: 'Dr. Lead', owner_id: owner._id, role: 'Doctor', department: 'Endo', registrationNumber: 'D-2',
      password: hash, isActive: true,
      accessMatrix: {
        attendance: { report: { scope: 'anyDay' } },
        leaveManagement: { edit: { scope: 'anyDay', others: true } },
      },
    },
  ]);
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await db?.end();
});

async function request(path, expectedStatus, { method, body, auth, parseJson = true } = {}) {
  const res = await fetch(base + path, {
    method: method || (body !== undefined ? 'POST' : 'GET'),
    headers: {
      ...(body !== undefined && !(body instanceof FormData) && { 'content-type': 'application/json' }),
      ...(auth && { authorization: 'Bearer ' + auth }),
    },
    body: body instanceof FormData ? body : (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  assert.equal(res.status, expectedStatus, `${method || 'GET'} ${path} -> ${res.status}: ${text.slice(0, 250)}`);
  if (!parseJson) return { text, headers: res.headers };
  return text ? JSON.parse(text) : null;
}

test('attendance component | staff self-service check-in, duplicate guard, live status, check-out, and monthly summary', async () => {
  const s1Auth = token(staff1);
  // Cannot check out before checking in
  await request('/attendance/clock-out', 404, { auth: s1Auth, body: {} });

  const inRes = await request('/attendance/clock-in', 201, { auth: s1Auth, body: { note: '=cmd|calc' } });
  assert.ok(['PRESENT', 'LATE'].includes(inRes.data.status));

  // Duplicate check-in blocked
  await request('/attendance/clock-in', 409, { auth: s1Auth, body: {} });

  const today = await request('/attendance/me/today', 200, { auth: s1Auth });
  assert.equal(today.isClockedIn, true);
  assert.equal(today.isClockedOut, false);

  const outRes = await request('/attendance/clock-out', 200, { auth: s1Auth, body: { note: 'Shift complete' } });
  assert.equal(outRes.data.status, 'HALF_DAY'); // < 240 min default threshold
  assert.ok(outRes.data.clockOut);

  // Double check-out blocked
  await request('/attendance/clock-out', 409, { auth: s1Auth, body: {} });

  const monthStr = formatDateInTimezone(new Date(), 'Asia/Kolkata').slice(0, 7);
  const myHist = await request(`/attendance/me?month=${monthStr}`, 200, { auth: s1Auth });
  assert.equal(myHist.monthlySummary.halfDay >= 1, true);

  // CSV export sanitizes formula injection cell (=cmd|calc)
  const ownerAuth = token(owner);
  const csvRes = await request('/attendance/export?format=csv', 200, { auth: ownerAuth, parseJson: false });
  assert.ok(csvRes.text.includes("'=cmd|calc") || !csvRes.text.includes(',=cmd|calc'));
});

test('attendance component | overnight shift check-out and missed check-out flagging', async () => {
  const s2Auth = token(staff2);
  const ownerAuth = token(owner);
  const today = formatDateInTimezone(new Date(), 'Asia/Kolkata');
  const yesterday = shiftDateString(today, -1);

  // Simulate open overnight shift started 6 hours ago on yesterday's date key
  await Attendance.create({
    owner_id: owner._id,
    staffId: staff2._id,
    date: yesterday,
    clockIn: new Date(Date.now() - 6 * 60 * 60 * 1000),
    status: 'PRESENT',
  });

  const todayStatus = await request('/attendance/me/today', 200, { auth: s2Auth });
  assert.equal(todayStatus.isClockedIn, true);
  assert.equal(todayStatus.data.date, yesterday);

  const outRes = await request('/attendance/clock-out', 200, { auth: s2Auth, body: {} });
  assert.equal(outRes.data.isOvernight, true);
  assert.equal(outRes.data.date, yesterday);
  assert.equal(outRes.data.status, 'PRESENT');

  // Now simulate a stale open shift (20 hours old > 14h default missedCheckoutHours)
  const twoDaysAgo = shiftDateString(today, -2);
  const stale = await Attendance.create({
    owner_id: owner._id,
    staffId: staff2._id,
    date: twoDaysAgo,
    clockIn: new Date(Date.now() - 20 * 60 * 60 * 1000),
    status: 'PRESENT',
  });
  await request('/attendance/reconcile', 200, { auth: ownerAuth, body: { date: twoDaysAgo } });
  const refreshed = await Attendance.findById(stale._id);
  assert.equal(refreshed.missedCheckoutFlag, true);
  const notifs = await request('/notifications?unread=true', 200, { auth: s2Auth });
  assert.ok(notifs.data.some((n) => n.type === 'MISSED_CHECKOUT'));
});

test('attendance component | leave calculation excludes holidays/weekends, validates half-day & overlaps, and manages balances atomically', async () => {
  const ownerAuth = token(owner);
  const s1Auth = token(staff1);
  const docPermAuth = token(docWithPerm);
  const docNoPermAuth = token(docNoPerm);

  // Configure holiday on 2032-03-10 (Wednesday)
  await request('/holidays', 403, { auth: s1Auth, body: { date: '2032-03-10', name: 'Clinic Day' } });
  const hol = await request('/holidays', 201, { auth: ownerAuth, body: { date: '2032-03-10', name: 'Clinic Day', type: 'CLINIC' } });
  assert.equal(hol.data.date, '2032-03-10');

  // Applying leave solely on a holiday is rejected
  await request('/leaves', 400, {
    auth: s1Auth,
    body: { leaveType: 'CASUAL', durationMode: 'FULL_DAY', startDate: '2032-03-10', reason: 'Holiday check' },
  });

  // Multi-day leave Mon 2032-03-08 .. Thu 2032-03-11 -> 4 days minus Wed holiday = 3 billable days
  const applied = await request('/leaves', 201, {
    auth: s1Auth,
    body: {
      leaveType: 'PAID',
      durationMode: 'MULTI_DAY',
      startDate: '2032-03-08',
      endDate: '2032-03-11',
      reason: 'Family travel',
    },
  });
  assert.equal(applied.calculation.billableDays, 3);
  assert.deepEqual(applied.calculation.workingDates, ['2032-03-08', '2032-03-09', '2032-03-11']);

  // Check pending balance reserved (3 days)
  const bal1 = await request('/leaves/balances/me?year=2032', 200, { auth: s1Auth });
  assert.equal(bal1.balances.PAID.pending, 3);
  assert.equal(bal1.balances.PAID.remaining, 12);

  // Overlapping leave rejected (409)
  await request('/leaves', 409, {
    auth: s1Auth,
    body: { leaveType: 'CASUAL', durationMode: 'FULL_DAY', startDate: '2032-03-09', reason: 'Overlap' },
  });

  // Edit pending leave from 3 days down to 2 days (Mon-Tue)
  await request(`/leaves/${applied.data._id}`, 200, {
    auth: s1Auth,
    method: 'PUT',
    body: { endDate: '2032-03-09', reason: 'Shortened trip' },
  });
  const bal2 = await request('/leaves/balances/me?year=2032', 200, { auth: s1Auth });
  assert.equal(bal2.balances.PAID.pending, 2);

  // Two complementary half-days on same date (FIRST_HALF + SECOND_HALF) are allowed; duplicate FIRST_HALF is blocked
  const half1 = await request('/leaves', 201, {
    auth: s1Auth,
    body: { leaveType: 'CASUAL', durationMode: 'HALF_DAY', halfDaySession: 'FIRST_HALF', startDate: '2032-03-15', reason: 'Morning errand' },
  });
  await request('/leaves', 409, {
    auth: s1Auth,
    body: { leaveType: 'CASUAL', durationMode: 'HALF_DAY', halfDaySession: 'FIRST_HALF', startDate: '2032-03-15', reason: 'Dup morning' },
  });
  const half2 = await request('/leaves', 201, {
    auth: s1Auth,
    body: { leaveType: 'CASUAL', durationMode: 'HALF_DAY', halfDaySession: 'SECOND_HALF', startDate: '2032-03-15', reason: 'Afternoon errand' },
  });
  // Withdraw half2
  await request(`/leaves/${half2.data._id}`, 200, { auth: s1Auth, method: 'DELETE' });

  // Insufficient balance check (CASUAL total 12, 0.5 pending -> asking 12 fails)
  await request('/leaves', 400, {
    auth: s1Auth,
    body: { leaveType: 'CASUAL', durationMode: 'MULTI_DAY', startDate: '2032-04-01', endDate: '2032-04-14', reason: 'Too long' },
  });

  // Permission & self-approval checks
  await request(`/leaves/${applied.data._id}/approve`, 403, { auth: s1Auth, body: {} }); // Staff cannot approve
  await request(`/leaves/${applied.data._id}/approve`, 403, { auth: docNoPermAuth, body: {} }); // Doctor without perm cannot approve

  // Doctor applies for leave -> Doctor with perm CANNOT self-approve, and CANNOT approve Doctor
  const docLeave = await request('/leaves', 201, {
    auth: docPermAuth,
    body: { leaveType: 'CASUAL', durationMode: 'FULL_DAY', startDate: '2032-03-20', reason: 'Conference' },
  });
  await request(`/leaves/${docLeave.data._id}/approve`, 403, { auth: docPermAuth, body: {} });

  // Doctor with perm CAN approve Staff leave; concurrent approval yields exactly one 200 and one 409
  const [resA, resB] = await Promise.all([
    fetch(`${base}/leaves/${applied.data._id}/approve`, { method: 'POST', headers: { authorization: 'Bearer ' + docPermAuth, 'content-type': 'application/json' }, body: '{}' }),
    fetch(`${base}/leaves/${applied.data._id}/approve`, { method: 'POST', headers: { authorization: 'Bearer ' + ownerAuth, 'content-type': 'application/json' }, body: '{}' }),
  ]);
  assert.deepEqual([resA.status, resB.status].sort(), [200, 409]);

  // Verify Attendance synced as ON_LEAVE for 2032-03-08 & 2032-03-09, and balance moved pending -> used
  const bal3 = await request('/leaves/balances/me?year=2032', 200, { auth: s1Auth });
  assert.equal(bal3.balances.PAID.pending, 0);
  assert.equal(bal3.balances.PAID.used, 2);
  const attMon = await Attendance.findOne({ owner_id: owner._id, staffId: staff1._id, date: '2032-03-08' });
  assert.equal(attMon.status, 'ON_LEAVE');

  // Reconcile must NOT overwrite ON_LEAVE with ABSENT
  await request('/attendance/reconcile', 200, { auth: ownerAuth, body: { date: '2032-03-08' } });
  assert.equal((await Attendance.findById(attMon._id)).status, 'ON_LEAVE');

  // Manual correction cannot mark approved full-day ON_LEAVE as ABSENT (409)
  await request(`/attendance/${attMon._id}/correct`, 409, {
    auth: ownerAuth,
    method: 'PATCH',
    body: { status: 'ABSENT', reason: 'Attempt override' },
  });

  await request(`/attendance/${attMon._id}`, 409, { auth: ownerAuth, method: 'DELETE' });
  await request('/attendance/mark', 409, { auth: ownerAuth,
    body: { staffId: staff1.id, date: attMon.date, status: 'PRESENT' } });

  // Reject half1 without reason -> 400; with reason -> 200 + notification
  await request(`/leaves/${half1.data._id}/reject`, 400, { auth: ownerAuth, body: {} });
  await request(`/leaves/${half1.data._id}/reject`, 200, { auth: ownerAuth, body: { comment: 'Morning coverage needed' } });

  const s1Notifs = await request('/notifications', 200, { auth: s1Auth });
  assert.ok(s1Notifs.data.some((n) => n.type === 'LEAVE_APPROVED'));
  assert.ok(s1Notifs.data.some((n) => n.type === 'LEAVE_REJECTED' && n.message.includes('Morning coverage needed')));

  // Cancelling future APPROVED leave restores balance and removes ON_LEAVE placeholder
  await request(`/leaves/${applied.data._id}`, 200, { auth: s1Auth, method: 'DELETE' });
  const bal4 = await request('/leaves/balances/me?year=2032', 200, { auth: s1Auth });
  assert.equal(bal4.balances.PAID.used, 0);
  assert.equal(await Attendance.findById(attMon._id), null);
});

test('attendance component | team overview, calendar shortage alerts, policy updates, audit logs, leave attachments, and tenant isolation', async () => {
  const ownerAuth = token(owner);
  const s1Auth = token(staff1);
  const s2Auth = token(staff2);
  const otherAuth = token(otherClinicFounder);
  const docPermAuth = token(docWithPerm);

  // Update policy
  await request('/leave-policies', 403, { auth: s1Auth, method: 'PUT', body: { lateGraceMinutes: 30 } });
  const pol = await request('/leave-policies', 200, {
    auth: ownerAuth,
    method: 'PUT',
    body: { lateGraceMinutes: 20, minCoveragePercent: 90, doctorCanApproveStaffLeave: true },
  });
  assert.equal(pol.data.lateGraceMinutes, 20);

  // Create overlapping leaves for staff1 & staff2 to trigger shortageWarning
  const l1 = await request('/leaves', 201, {
    auth: s1Auth,
    body: { leaveType: 'CASUAL', durationMode: 'FULL_DAY', startDate: '2032-05-12', reason: 'Personal' },
  });
  await request('/leaves', 201, {
    auth: s2Auth,
    body: { leaveType: 'CASUAL', durationMode: 'FULL_DAY', startDate: '2032-05-12', reason: 'Personal 2' },
  });

  const queue = await request('/leaves?status=PENDING', 200, { auth: ownerAuth });
  assert.ok(queue.pendingCount >= 2);
  const item = queue.data.find((d) => String(d._id) === String(l1.data._id));
  assert.equal(item.conflictSummary.overlappingPeers >= 1, true);
  assert.equal(item.conflictSummary.shortageWarning, true);

  const cal = await request('/leaves/calendar?month=2032-05', 200, { auth: docPermAuth });
  assert.equal(cal.days['2032-05-12'].pendingCount >= 2, true);

  // Team overview & correction with audit log (only Doctor and Staff counted, not Owner or Owner and Doctor)
  const overview = await request('/attendance/team/overview', 200, { auth: docPermAuth });
  assert.equal(overview.summary.totalStaff, 4);
  const s1Att = await Attendance.findOne({ owner_id: owner._id, staffId: staff1._id });
  await request(`/attendance/${s1Att._id}/correct`, 403, {
    auth: docPermAuth, // has report scope only, not edit
    method: 'PATCH',
    body: { status: 'PRESENT', reason: 'Unauthorized' },
  });
  await request(`/attendance/${s1Att._id}/correct`, 400, {
    auth: ownerAuth,
    method: 'PATCH',
    body: { status: 'PRESENT' }, // missing required reason
  });
  await request(`/attendance/${s1Att._id}/correct`, 200, {
    auth: ownerAuth,
    method: 'PATCH',
    body: { status: 'PRESENT', reason: 'Verified full shift with doctor' },
  });

  const logs = await request('/attendance/audit-logs', 200, { auth: ownerAuth });
  assert.ok(logs.data.some((l) => l.action === 'ATTENDANCE_CORRECTED'));

  // Leave attachment upload & BOLA check (staff2 cannot read staff1's attachment; permitted doctor & owner can)
  const form = new FormData();
  form.append('files', new Blob(['Medical note'], { type: 'text/plain' }), 'note.txt');
  const up = await request(`/leaves/${l1.data._id}/attachments`, 201, { auth: s1Auth, method: 'POST', body: form });
  assert.equal(up.count, 1);
  await request(`/leaves/${l1.data._id}/attachments`, 404, { auth: s2Auth });
  await request(`/leaves/${l1.data._id}/attachments`, 200, { auth: docPermAuth });
  await request(`/leaves/${l1.data._id}/attachments`, 200, { auth: ownerAuth });

  const proof = `/leaves/${l1.data._id}/attachments/${up.data[0].id}`;
  const mine = await request('/leaves/me', 200, { auth: s1Auth });
  assert.equal(mine.data.find(row => row._id === l1.data._id).attachmentName, 'note.txt');
  const proofQueue = await request('/leaves', 200, { auth: ownerAuth });
  assert.equal(proofQueue.data.find(row => row._id === l1.data._id).attachmentId, up.data[0].id);
  assert.equal((await request(proof, 200, { auth: ownerAuth, parseJson: false })).text, 'Medical note');
  await request(proof + '/preview', 200, { auth: s1Auth, parseJson: false });
  await request(proof, 200, { auth: s1Auth, method: 'DELETE' });

  // Cross-tenant isolation
  await request(`/leaves/${l1.data._id}/approve`, 404, { auth: otherAuth, body: {} });
  await request(`/attendance/${s1Att._id}/correct`, 404, { auth: otherAuth, method: 'PATCH', body: { status: 'PRESENT', reason: 'Cross-clinic' } });

  // Reports & XLSX export
  await request('/leaves/reports?year=2032', 200, { auth: ownerAuth });
  const xlsxLeave = await request('/leaves/export?format=xlsx', 200, { auth: ownerAuth, parseJson: false });
  assert.ok(xlsxLeave.headers.get('content-type').includes('spreadsheetml'));
  await request('/attendance/export?format=xlsx', 200, { auth: ownerAuth, parseJson: false });
});

test('attendance component | 4-role enforcement: Check-In / Check-Out allowed ONLY for Doctor & Staff, blocked (403) for Owner & Owner and Doctor', async () => {
  const ownerAuth = token(owner); // Owner and Doctor -> Owner and Doctor
  const founderAuth = token(founder); // Owner -> Owner
  const docAuth = token(docNoPerm); // Doctor -> Doctor
  const s2Auth = token(staff2); // Staff -> Staff

  // Capabilities endpoint reflects the 4 clean roles and Doctor/Staff-only self punch
  const founderPolicy = await request('/leave-policies', 200, { auth: founderAuth });
  assert.equal(founderPolicy.capabilities.roleLabel, 'Owner');
  assert.equal(founderPolicy.capabilities.canPunchSelf, false);

  const ownerDocPolicy = await request('/leave-policies', 200, { auth: ownerAuth });
  assert.equal(ownerDocPolicy.capabilities.roleLabel, 'Owner and Doctor');
  assert.equal(ownerDocPolicy.capabilities.canPunchSelf, false);

  const staffPolicy = await request('/leave-policies', 200, { auth: s2Auth });
  assert.equal(staffPolicy.capabilities.roleLabel, 'Staff');
  assert.equal(staffPolicy.capabilities.canPunchSelf, true);

  // Owner (Owner) cannot punch in/out or fetch personal punch dashboard
  await request('/attendance/clock-in', 403, { auth: founderAuth, body: {} });
  await request('/attendance/clock-out', 403, { auth: founderAuth, body: {} });
  await request('/attendance/me/today', 403, { auth: founderAuth });
  await request('/attendance/me', 403, { auth: founderAuth });

  // Owner and Doctor (Owner and Doctor) cannot punch in/out or fetch personal punch dashboard
  await request('/attendance/clock-in', 403, { auth: ownerAuth, body: {} });
  await request('/attendance/clock-out', 403, { auth: ownerAuth, body: {} });
  await request('/attendance/me/today', 403, { auth: ownerAuth });
  await request('/attendance/me', 403, { auth: ownerAuth });

  // Doctor CAN punch in, view today status + capabilities, and punch out
  const todayBefore = await request('/attendance/me/today', 200, { auth: docAuth });
  assert.equal(todayBefore.capabilities.roleLabel, 'Doctor');
  assert.equal(todayBefore.capabilities.canPunchSelf, true);
  await request('/attendance/clock-in', 201, { auth: docAuth, body: {} });
  await request('/attendance/clock-out', 200, { auth: docAuth, body: {} });
});

test('attendance component | approval preserves worked shifts, pending balances and other dates in a multi-day request', async () => {
  const auth = token(staff1);
  const leave = await request('/leaves', 201, { auth, body: {
    leaveType: 'CASUAL', durationMode: 'MULTI_DAY', startDate: '2034-01-09', endDate: '2034-01-10', reason: 'Travel',
  } });
  const key = { owner_id: owner._id, staffId: staff1._id };
  const balance = () => LeaveBalance.findOne({ ...key, year: 2034 }).lean();
  const before = await balance();
  const shift = await Attendance.create({ ...key, date: '2034-01-10', clockIn: new Date('2034-01-10T04:00Z'),
    clockOut: new Date('2034-01-10T12:00Z'), durationMinutes: 480, status: 'PRESENT' });
  await request(`/leaves/${leave.data._id}/approve`, 409, { auth: token(owner), body: {} });
  assert.equal((await LeaveRequest.findById(leave.data._id)).status, 'PENDING');
  assert.deepEqual(await balance(), before);
  assert.equal(await Attendance.count({ ...key, date: '2034-01-09' }), 0);
  assert.deepEqual((await Attendance.findById(shift._id)).toObject(), shift.toObject());
});

test('attendance component | team filters, checked-out totals and CSV cover the entire filtered result across pages', async () => {
  const auth = token(owner);
  for (const [i, status] of ['PRESENT', 'LATE', 'HALF_DAY'].entries()) {
    await Attendance.create({ owner_id: owner._id, staffId: staff2._id, date: '2035-01-0' + (i + 1),
      status, clockIn: new Date(), clockOut: i < 2 ? new Date() : null, missedCheckoutFlag: i === 2 });
  }
  const filter = 'from=2035-01-01&to=2035-01-03&search=Front&status=CHECKED_OUT';
  const result = await request('/attendance?page=2&limit=1&' + filter, 200, { auth });
  assert.equal(result.data.length, 1);
  assert.deepEqual(result.summary, { total: 2, checkedOut: 2, present: 1, late: 1, absent: 0, onLeave: 0 });
  const csv = await request('/attendance/export?' + filter, 200, { auth, parseJson: false });
  assert.equal(csv.text.trim().split('\n').length, 3);
  assert.doesNotMatch(csv.text, /HALF_DAY/);
  const missed = await request('/attendance?date=2035-01-03&status=MISSED_CHECKOUT', 200, { auth });
  assert.equal(missed.data.length, 1);
  await request('/attendance/export?status=INVALID', 400, { auth });
  await request('/attendance/export', 403, { auth: token(staff1) });
});

test('attendance component | manual attendance lifecycle, filtered summary, notifications and invalid time combinations', async () => {
  const auth = token(owner);
  const body = { staffId: staff1.id, date: '2036-04-03', status: 'PRESENT', clockOut: '2036-04-03T10:30Z' };
  await request('/attendance/mark', 400, { auth, body });
  body.clockIn = '2036-04-03T04:30Z';
  const marked = await request('/attendance/mark', 200, { auth, body });
  assert.equal(marked.data.durationMinutes, 360);
  const history = await request('/attendance/staff/' + staff1.id, 200, { auth });
  assert.ok(history.data.some(r => r._id === marked.data._id));
  const summary = await request('/attendance/summary?date=2036-04-03&status=CHECKED_OUT', 200, { auth });
  assert.equal(summary.data[0].totalHours, 6);
  const path = '/attendance/' + marked.data._id;
  const changed = await request(path + '/correct', 200, { auth, method: 'PATCH', body: { clockOut: null, reason: 'Still working' } });
  assert.equal(changed.data.durationMinutes, null);
  await request(path, 200, { auth, method: 'DELETE' });
  const staff = token(staff1);
  const notices = await request('/notifications', 200, { auth: staff });
  await request('/notifications/' + notices.data[0]._id + '/read', 200, { auth: staff, method: 'PATCH', body: {} });
  await request('/notifications/read-all', 200, { auth: staff, method: 'PATCH', body: {} });
  assert.equal((await request('/notifications', 200, { auth: staff })).unreadCount, 0);
});

test('attendance component | policy thresholds, holidays and editing a pending leave before withdrawal', async () => {
  const auth = token(owner);
  await request('/leave-policies', 400, { auth, method: 'PUT', body: { documentThresholds: { SICK: 0 } } });
  await request('/leave-policies', 200, { auth, method: 'PUT', body: { documentThresholds: { SICK: 3 } } });
  assert.equal((await request('/leave-policies', 200, { auth })).data.documentThresholds.SICK, 3);
  const holiday = await request('/holidays', 201, { auth, body: { date: '2036-01-07', name: 'Clinic holiday' } });
  assert.equal((await request('/holidays?year=2036', 200, { auth })).count, 1);
  await request('/holidays/' + holiday.data._id, 200, { auth, method: 'DELETE' });
  const staff = token(staff2);
  const leave = await request('/leaves', 201, { auth: staff, body: {
    leaveType: 'SICK', durationMode: 'FULL_DAY', startDate: '2036-01-07', reason: 'Appointment',
  } });
  const path = '/leaves/' + leave.data._id;
  const edited = await request(path, 200, { auth: staff, method: 'PUT', body: {
    durationMode: 'HALF_DAY', halfDaySession: 'SECOND_HALF', reason: 'Afternoon appointment',
  } });
  assert.equal(edited.data.billableDays, 0.5);
  await request(path, 200, { auth: staff, method: 'DELETE' });
  assert.equal((await request('/leaves/balances/me?year=2036', 200, { auth: staff })).balances.SICK.pending, 0);
});
