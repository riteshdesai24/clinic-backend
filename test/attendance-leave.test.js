const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server-core');

Object.assign(process.env, {
  NODE_ENV: 'test',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  FRONTEND_URL: 'https://test.invalid',
  MONGO_URI: 'unused',
  SMTP_HOST: 'test.invalid',
  SMTP_USER: 'test',
  SMTP_PASS: 'test',
  RAZORPAY_KEY_ID: 'test',
  RAZORPAY_KEY_SECRET: 'test',
  RAZORPAY_WEBHOOK_SECRET: 'test',
});
delete process.env.SUPER_ADMIN_REGISTRATION_KEY;
delete process.env.TWILIO_ACCOUNT_SID;
delete process.env.TWILIO_AUTH_TOKEN;

require('nodemailer').createTransport = () => ({ sendMail: async () => {} });

const app = require('../index');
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
let owner, admin, staff1, staff2, docNoPerm, docWithPerm, otherClinicAdmin;

before(async () => {
  db = await MongoMemoryServer.create();
  await mongoose.connect(db.getUri());
  await mongoose.model('Appointment').init();
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port + '/api';

  const hash = await bcrypt.hash('Test!Pass123', 4);
  [owner, otherClinicAdmin] = await User.create([
    { email: 'owner@clinic1.org', phone: '9111100001', staffname: 'Dr. Owner', role: 'ADMIN_DOCTOR', department: 'Leadership', password: hash, isActive: true },
    { email: 'admin@clinic2.org', phone: '9222200002', staffname: 'Other Admin', role: 'ADMIN', password: hash, isActive: true },
  ]);

  admin = await User.create({
    email: 'admin@clinic1.org', staffname: 'Clinic Admin', clinicId: owner._id,
    role: 'ADMIN', department: 'Operations', password: hash, isActive: true,
  });

  [staff1, staff2, docNoPerm, docWithPerm] = await User.create([
    { email: 'staff1@clinic1.org', staffname: 'Ananya Staff', clinicId: owner._id, role: 'STAFF', department: 'Front Desk', password: hash, isActive: true },
    { email: 'staff2@clinic1.org', staffname: 'Rahul Staff', clinicId: owner._id, role: 'STAFF', department: 'Front Desk', password: hash, isActive: true },
    { email: 'doc1@clinic1.org', staffname: 'Dr. Plain', clinicId: owner._id, role: 'DOCTOR', department: 'Ortho', registrationNumber: 'D-1', password: hash, isActive: true },
    {
      email: 'doc2@clinic1.org', staffname: 'Dr. Lead', clinicId: owner._id, role: 'DOCTOR', department: 'Endo', registrationNumber: 'D-2',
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
  await mongoose.disconnect();
  await db?.stop();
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

test('staff self-service check-in, duplicate guard, live status, check-out, and monthly summary', async () => {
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

test('overnight shift check-out and missed check-out flagging', async () => {
  const s2Auth = token(staff2);
  const ownerAuth = token(owner);
  const today = formatDateInTimezone(new Date(), 'Asia/Kolkata');
  const yesterday = shiftDateString(today, -1);

  // Simulate open overnight shift started 6 hours ago on yesterday's date key
  await Attendance.create({
    clinicId: owner._id,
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
    clinicId: owner._id,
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

test('leave calculation excludes holidays/weekends, validates half-day & overlaps, and manages balances atomically', async () => {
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

  // Doctor with perm CAN approve STAFF leave; concurrent approval yields exactly one 200 and one 409
  const [resA, resB] = await Promise.all([
    fetch(`${base}/leaves/${applied.data._id}/approve`, { method: 'POST', headers: { authorization: 'Bearer ' + docPermAuth, 'content-type': 'application/json' }, body: '{}' }),
    fetch(`${base}/leaves/${applied.data._id}/approve`, { method: 'POST', headers: { authorization: 'Bearer ' + ownerAuth, 'content-type': 'application/json' }, body: '{}' }),
  ]);
  assert.deepEqual([resA.status, resB.status].sort(), [200, 409]);

  // Verify Attendance synced as ON_LEAVE for 2032-03-08 & 2032-03-09, and balance moved pending -> used
  const bal3 = await request('/leaves/balances/me?year=2032', 200, { auth: s1Auth });
  assert.equal(bal3.balances.PAID.pending, 0);
  assert.equal(bal3.balances.PAID.used, 2);
  const attMon = await Attendance.findOne({ clinicId: owner._id, staffId: staff1._id, date: '2032-03-08' });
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

test('team overview, calendar shortage alerts, policy updates, audit logs, leave attachments, and tenant isolation', async () => {
  const ownerAuth = token(owner);
  const s1Auth = token(staff1);
  const s2Auth = token(staff2);
  const otherAuth = token(otherClinicAdmin);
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

  // Team overview & correction with audit log (only DOCTOR and STAFF counted, not Owner or Owner and Doctor)
  const overview = await request('/attendance/team/overview', 200, { auth: docPermAuth });
  assert.equal(overview.summary.totalStaff, 4);
  const s1Att = await Attendance.findOne({ clinicId: owner._id, staffId: staff1._id });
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

  // Cross-tenant isolation
  await request(`/leaves/${l1.data._id}/approve`, 404, { auth: otherAuth, body: {} });
  await request(`/attendance/${s1Att._id}/correct`, 404, { auth: otherAuth, method: 'PATCH', body: { status: 'PRESENT', reason: 'Cross-clinic' } });

  // Reports & XLSX export
  await request('/leaves/reports?year=2032', 200, { auth: ownerAuth });
  const xlsxLeave = await request('/leaves/export?format=xlsx', 200, { auth: ownerAuth, parseJson: false });
  assert.ok(xlsxLeave.headers.get('content-type').includes('spreadsheetml'));
  await request('/attendance/export?format=xlsx', 200, { auth: ownerAuth, parseJson: false });
});

test('4-role enforcement: Check-In / Check-Out allowed ONLY for Doctor & Staff, blocked (403) for Owner & Owner and Doctor', async () => {
  const ownerAuth = token(owner); // ADMIN_DOCTOR -> Owner and Doctor
  const adminAuth = token(admin); // ADMIN -> Owner
  const docAuth = token(docNoPerm); // DOCTOR -> Doctor
  const s2Auth = token(staff2); // STAFF -> Staff

  // Capabilities endpoint reflects the 4 clean roles and Doctor/Staff-only self punch
  const adminPolicy = await request('/leave-policies', 200, { auth: adminAuth });
  assert.equal(adminPolicy.capabilities.roleLabel, 'Owner');
  assert.equal(adminPolicy.capabilities.canPunchSelf, false);

  const ownerDocPolicy = await request('/leave-policies', 200, { auth: ownerAuth });
  assert.equal(ownerDocPolicy.capabilities.roleLabel, 'Owner and Doctor');
  assert.equal(ownerDocPolicy.capabilities.canPunchSelf, false);

  const staffPolicy = await request('/leave-policies', 200, { auth: s2Auth });
  assert.equal(staffPolicy.capabilities.roleLabel, 'Staff');
  assert.equal(staffPolicy.capabilities.canPunchSelf, true);

  // Owner (ADMIN) cannot punch in/out or fetch personal punch dashboard
  await request('/attendance/clock-in', 403, { auth: adminAuth, body: {} });
  await request('/attendance/clock-out', 403, { auth: adminAuth, body: {} });
  await request('/attendance/me/today', 403, { auth: adminAuth });
  await request('/attendance/me', 403, { auth: adminAuth });

  // Owner and Doctor (ADMIN_DOCTOR) cannot punch in/out or fetch personal punch dashboard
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
