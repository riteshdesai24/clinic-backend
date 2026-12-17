const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const XLSX = require('xlsx');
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
  RAZORPAY_WEBHOOK_SECRET: 'test'
});
delete process.env.SUPER_ADMIN_REGISTRATION_KEY;
delete process.env.TWILIO_ACCOUNT_SID;
delete process.env.TWILIO_AUTH_TOKEN;

const emails = [];
require('nodemailer').createTransport = () => ({ sendMail: async message => emails.push(message) });

const app = require('../index');
const User = require('../models/User');
const Patient = require('../models/Patient');
const Appointment = require('../models/Appointment');
const Treatment = require('../models/Treatment');
const TreatmentCategory = require('../models/TreatmentCategory');
const TreatmentType = require('../models/TreatmentType');
const Insurance = require('../models/Insurance');
const Plan = require('../models/Plan');
const Clinic = require('../models/Clinic');
const SuperAdmin = require('../super-admin/models/SuperAdmin');
const token = require('../utils/generateToken');

let db, server, base;
let admin1, admin2, doc1, doc2, staff1, adminDoctor, patient1, patient2, superAdminToken;
const password = 'Test!Pass123';

before(async () => {
  db = await MongoMemoryServer.create();
  await mongoose.connect(db.getUri());
  await mongoose.model('Appointment').init();
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port + '/api';

  const hash = await bcrypt.hash(password, 4);
  [admin1, admin2] = await User.create([
    { email: 'admin1@example.org', phone: '9111111111', role: 'ADMIN', clinicName: 'Clinic One', password: hash, isActive: true },
    { email: 'admin2@example.org', phone: '9222222222', role: 'ADMIN', clinicName: 'Clinic Two', password: hash, isActive: true }
  ]);
  [doc1, doc2, staff1] = await User.create([
    { email: 'doc1@example.org', staffname: 'Doc One', role: 'DOCTOR', clinicId: admin1._id, registrationNumber: 'REG-1', password: hash, isActive: true },
    { email: 'doc2@example.org', staffname: 'Doc Two', role: 'DOCTOR', clinicId: admin1._id, registrationNumber: 'REG-2', password: hash, isActive: true },
    { email: 'staff1@example.org', staffname: 'Staff One', role: 'STAFF', clinicId: admin1._id, password: hash, isActive: true }
  ]);
  adminDoctor = await User.create({
    email: 'admindoc@example.org', phone: '9333333333', staffname: 'Admin Doc',
    role: 'ADMIN_DOCTOR', password: hash, isActive: true
  });
  await Clinic.create({ ownerUserId: adminDoctor._id, name: 'AdminDoc Clinic', email: 'clinicdoc@example.org' });

  [patient1, patient2] = await Patient.create([
    { clinicId: admin1._id, firstName: 'Alice', lastName: 'Smith', phone: '9000000001' },
    { clinicId: admin2._id, firstName: 'Bob', lastName: 'Jones', phone: '9000000002' }
  ]);

  const sa = await SuperAdmin.create({ name: 'SA', email: 'sa@example.org', password: hash, isActive: true });
  superAdminToken = jwt.sign({ userId: sa._id, role: 'SUPER_ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  await db?.stop();
});

async function request(path, expectedStatus, { method, body, auth, headers } = {}) {
  const res = await fetch(base + path, {
    method: method || (body !== undefined ? 'POST' : 'GET'),
    headers: {
      ...(body !== undefined && !(body instanceof FormData) && { 'content-type': 'application/json' }),
      ...(auth && { authorization: 'Bearer ' + auth }),
      ...headers
    },
    body: body instanceof FormData ? body : (typeof body === 'string' ? body : body !== undefined ? JSON.stringify(body) : undefined)
  });
  const text = await res.text();
  assert.equal(res.status, expectedStatus, `${method || 'GET'} ${path} -> ${res.status}: ${text.slice(0, 240)}`);
  return text ? JSON.parse(text) : null;
}

test('rejects top-level JSON array bodies with 400', async () => {
  await request('/auth/login', 400, { body: [] });
  await request('/patients', 400, { auth: token(admin1), body: [] });
  await request('/plans', 400, { auth: superAdminToken, body: [] });
});

test('non-string and invalid field types return 400 rather than 500 across resources', async () => {
  const auth = token(admin1);
  await request('/patients', 400, { auth, body: { firstName: 123, lastName: 'Valid', phone: '9888888881' } });
  await request('/patients', 400, { auth, body: { firstName: 'Valid', lastName: ['Bad'], phone: '9888888881' } });
  await request('/doctors', 400, { auth, body: { staffname: ['Arr'], email: 'd@example.org', registrationNumber: 'R1' } });
  await request('/staff', 400, { auth, body: { staffname: 'S', email: ['a'], phone: '9999999999' } });
  await request('/conditions', 400, { auth, body: { name: 123, type: 'MEDICAL' } });
  await request('/conditions?status=INVALID', 400, { auth });
  await request('/conditions/' + patient1._id, 400, { auth, method: 'PUT', body: { name: '' } });
  await request('/attendance?staffId=bad-id', 400, { auth });
  await request('/attendance/summary?staffId=bad-id', 400, { auth });
  await request('/attendance/bad-id', 400, { auth, method: 'DELETE' });
  await request('/attendance/mark', 400, { auth, body: { staffId: doc1.id, date: 'bad-date', status: 'PRESENT' } });
  await request('/attendance/mark', 400, {
    auth,
    body: { staffId: doc1.id, date: '2030-01-01', status: 'PRESENT', clockIn: '2030-01-01T12:00:00Z', clockOut: '2030-01-01T09:00:00Z' }
  });
  await request('/insurances/not-an-id', 400, { auth });
  await request('/insurances/not-an-id', 400, { auth, method: 'PUT', body: { companyName: 'Test' } });
  await request('/insurances/not-an-id', 400, { auth, method: 'DELETE' });
  await request('/plans/not-an-id', 400);
  await request('/plans', 400, { auth: superAdminToken, body: { name: 123, price: 10 } });
  await request('/admin/not-an-id', 400, { auth });
  await request('/super-admin/login', 400, { body: { email: ['a'], password } });
});

test('mass assignment protections on doctors, plans, clinic, and super-admin', async () => {
  const auth = token(admin1);
  // Doctor update cannot overwrite tokenVersion or isDeleted or role
  const beforeDoc = await User.findById(doc1._id).select('+tokenVersion');
  await request('/doctors/' + doc1._id, 200, {
    auth,
    method: 'PUT',
    body: { staffname: 'Doc One Updated', isDeleted: true, tokenVersion: 999, role: 'ADMIN' }
  });
  const afterDoc = await User.findById(doc1._id).select('+tokenVersion');
  assert.equal(afterDoc.staffname, 'Doc One Updated');
  assert.equal(afterDoc.isDeleted, false);
  assert.equal(afterDoc.tokenVersion, beforeDoc.tokenVersion);
  assert.equal(afterDoc.role, 'DOCTOR');

  // Clinic controller updateCurrent allowlists address subfields and rejects invalid subfield types
  const clinicController = require('../controllers/clinic.controller');
  const mockRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (payload) => { res.body = payload; return res; };
    return res;
  };
  const badClinicRes = mockRes();
  await clinicController.updateCurrent({ user: adminDoctor, body: { address: { street: 123 } } }, badClinicRes);
  assert.equal(badClinicRes.statusCode, 400);

  const okClinicRes = mockRes();
  await clinicController.updateCurrent({
    user: adminDoctor,
    body: { address: { street: '10 Main St', maliciousField: 'ignored' } }
  }, okClinicRes);
  assert.equal(okClinicRes.statusCode, 200);
  const updatedClinic = await Clinic.findOne({ ownerUserId: adminDoctor._id }).lean();
  assert.equal(updatedClinic.address.street, '10 Main St');
  assert.equal(updatedClinic.address.maliciousField, undefined);

  // Super-admin lab create rejects unknown fields / mass assignment and non-string name
  await request('/super-admin/labs', 400, { auth: superAdminToken, body: { name: 123 } });
  const lab = await request('/super-admin/labs', 201, {
    auth: superAdminToken,
    body: { name: 'Alpha Lab', extraEvilField: 'ignored' }
  });
  assert.equal(lab.data.extraEvilField, undefined);
  await request('/super-admin/labs/' + lab.data._id, 200, { auth: superAdminToken, method: 'DELETE' });

  // Plan create/update validates IDs and fields cleanly
  const createdPlan = await request('/plans', 201, {
    auth: superAdminToken,
    body: { name: 'enterprise_test', price: 1000, durationMonths: 1 }
  });
  assert.equal(createdPlan.data.name, 'ENTERPRISE_TEST');
  await request('/plans/' + createdPlan.data._id, 400, {
    auth: superAdminToken,
    method: 'PUT',
    body: { features: [123] }
  });
  await request('/plans/' + createdPlan.data._id, 200, {
    auth: superAdminToken,
    method: 'DELETE'
  });
});

test('doctor BOLA isolation on appointments and treatments', async () => {
  const adminAuth = token(admin1);
  const doc1Auth = token(doc1);
  const doc2Auth = token(doc2);

  const appt = await request('/appointments', 201, {
    auth: adminAuth,
    body: { doctorId: doc1.id, patientId: patient1.id, date: '2031-05-10', time: '10:00' }
  });

  // doc2 cannot view or modify doc1's appointment
  await request('/appointments/' + appt.data._id, 404, { auth: doc2Auth });
  await request('/appointments/' + appt.data._id, 404, { auth: doc2Auth, method: 'PUT', body: { notes: 'hijack' } });
  // doc1 cannot reassign own appointment to doc2
  await request('/appointments/' + appt.data._id, 403, { auth: doc1Auth, method: 'PUT', body: { doctorId: doc2.id } });
  // doc1 can view own appointment
  await request('/appointments/' + appt.data._id, 200, { auth: doc1Auth });

  // ISO date string in appointment list filter should not 500
  const listed = await request('/appointments?date=2031-05-10T14:00:00.000Z', 200, { auth: adminAuth });
  assert.equal(listed.count, 1);

  // Create treatment for doc1's appointment
  const tr = await request('/treatments', 201, {
    auth: doc1Auth,
    body: { appointmentId: appt.data._id, diagnosis: 'Cavity', medicines: [{ name: 'Ibuprofen' }] }
  });

  // doc2 cannot see doc1's treatment in list (even with ?doctorId=doc1), detail, update, or delete
  const doc2List = await request('/treatments?doctorId=' + doc1.id, 200, { auth: doc2Auth });
  assert.equal(doc2List.data.length, 0);
  await request('/treatments/' + tr.data._id, 404, { auth: doc2Auth });
  await request('/treatments/' + tr.data._id, 404, { auth: doc2Auth, method: 'PUT', body: { diagnosis: 'Tampered' } });
  await request('/treatments/' + tr.data._id, 404, { auth: doc2Auth, method: 'DELETE' });

  // doc2 cannot list or access attachments on doc1's appointment or treatment
  await request('/appointments/' + appt.data._id + '/attachments', 404, { auth: doc2Auth });
  await request('/treatments/' + tr.data._id + '/attachments', 404, { auth: doc2Auth });
  // doc1 can list attachments on own appointment and treatment
  await request('/appointments/' + appt.data._id + '/attachments', 200, { auth: doc1Auth });
  await request('/treatments/' + tr.data._id + '/attachments', 200, { auth: doc1Auth });

  // Invalid medicines payload returns 400
  await request('/treatments/' + tr.data._id, 400, {
    auth: doc1Auth,
    method: 'PUT',
    body: { medicines: [{ dosage: '500mg' }] }
  });
});

test('regex safety on doctor specialization and treatment search', async () => {
  const auth = token(admin1);
  // Unescaped regex metacharacters like '[' would throw Mongo regex error / 500 if unescaped
  await request('/doctors?specialization=' + encodeURIComponent('[unclosed('), 200, { auth });
  await request('/treatments?search=' + encodeURIComponent('[unclosed('), 200, { auth });
  await request('/doctors?specialization=a&specialization=b', 400, { auth });
});

test('insurance cross-tenant patientId rejection and Excel import bug fix', async () => {
  const auth = token(admin1);
  // Cross-tenant patientId is rejected
  await request('/insurances', 404, {
    auth,
    body: { companyName: 'Acme Health', patientId: patient2.id }
  });

  // Create one existing insurance without policyNumber
  await request('/insurances', 201, {
    auth,
    body: { insuranceCompany: 'Existing Insurer', holderName: 'Original Holder' }
  });

  // Import workbook with 1 blank row and 2 rows without policy numbers
  const wb = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet([
    ['Insurance Company', 'Holder Name'],
    ['Imported One', 'Holder One'],
    ['', ''],
    ['Imported Two', 'Holder Two']
  ]);
  XLSX.utils.book_append_sheet(wb, sheet, 'Sheet1');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

  const form = new FormData();
  form.append('file', new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'insurances.xlsx');
  const importRes = await request('/insurances/import', 200, { auth, method: 'POST', body: form });
  assert.equal(importRes.data.created, 2);
  assert.equal(importRes.data.updated, 0);
  assert.equal(importRes.data.skipped, 1);

  const original = await Insurance.findOne({ clinicId: admin1._id, holderName: 'Original Holder' });
  assert.ok(original, 'Original insurance record must not be overwritten by rows without policy identifiers');
});

test('attachment upload rejects SVG to prevent stored XSS', async () => {
  const auth = token(admin1);
  const form = new FormData();
  form.append('files', new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], { type: 'image/svg+xml' }), 'xss.svg');
  await request('/patients/' + patient1.id + '/attachments', 400, { auth, method: 'POST', body: form });
});

test('invoice rejects blank/null treatmentPrice and non-string reference', async () => {
  const auth = token(admin1);
  const appt = await request('/appointments', 201, {
    auth,
    body: { doctorId: doc1.id, patientId: patient1.id, date: '2031-06-15', time: '11:00' }
  });
  await request('/treatments', 201, {
    auth,
    body: { appointmentId: appt.data._id, diagnosis: 'Cleaning' }
  });

  await request('/invoices', 400, {
    auth,
    body: { appointmentId: appt.data._id, treatmentPrice: '' }
  });
  await request('/invoices', 400, {
    auth,
    body: { appointmentId: appt.data._id, treatmentPrice: null }
  });
  const inv = await request('/invoices', 201, {
    auth,
    body: { appointmentId: appt.data._id, treatmentPrice: 500 }
  });
  await request('/invoices/' + inv.data._id + '/payments', 400, {
    auth,
    body: { amount: 100, reference: { bad: true } }
  });
  await request('/invoices/public/' + inv.data._id + '/pdf?token=bad', 401);
});

test('attendance duplicate clock-in returns 409 and invalid note returns 400', async () => {
  const staffAuth = token(staff1);
  await request('/attendance/clock-in', 400, { auth: staffAuth, body: { note: { bad: 1 } } });
  await request('/attendance/clock-in', 201, { auth: staffAuth, body: { note: 'On time' } });
  await request('/attendance/clock-in', 409, { auth: staffAuth, body: { note: 'Again' } });
});

test('super-admin middleware rejects purpose-scoped tokens and forgot-password skips disabled users', async () => {
  const purposeToken = jwt.sign(
    { userId: admin1._id, role: 'SUPER_ADMIN', purpose: 'invoice-whatsapp' },
    process.env.JWT_SECRET,
    { expiresIn: '10m' }
  );
  await request('/super-admin/clinics', 403, { auth: purposeToken });

  const emailCountBefore = emails.length;
  await User.updateOne({ _id: admin2._id }, { loginEnabled: false });
  await request('/auth/forgot-password', 200, { body: { email: admin2.email } });
  assert.equal(emails.length, emailCountBefore);

  // Forgot-password for active staff sends valid /#/reset-password/<token> link and completes full login
  const beforeStaffReset = emails.length;
  await request('/auth/forgot-password', 200, { body: { email: staff1.email } });
  assert.equal(emails.length, beforeStaffReset + 1);
  const resetEmail = emails[emails.length - 1];
  const resetMatch = resetEmail.html.match(/https:\/\/test\.invalid\/#\/reset-password\/([a-f0-9]{64})/);
  assert.ok(resetMatch, 'forgot-password email must link to /#/reset-password/<token>');
  const updatedPassword = 'Reset!Pass456';
  await request('/auth/reset-password/' + resetMatch[1], 200, { method: 'PUT', body: { newPassword: updatedPassword } });
  const staffLogin = await request('/auth/login', 200, { body: { email: staff1.email, password: updatedPassword } });
  assert.ok(staffLogin.token);

  // Deactivating profile revokes active token immediately via tokenVersion
  const adToken = token(adminDoctor);
  await request('/profile', 200, { auth: adToken, method: 'DELETE' });
  await request('/patients', 401, { auth: adToken });
});
