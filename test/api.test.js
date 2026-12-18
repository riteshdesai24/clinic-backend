const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');

Object.assign(process.env, {
  NODE_ENV: 'test', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  FRONTEND_URL: 'https://test.invalid',
  SMTP_HOST: 'test.invalid', SMTP_USER: 'test', SMTP_PASS: 'test',
  RAZORPAY_KEY_ID: 'test', RAZORPAY_KEY_SECRET: 'test', RAZORPAY_WEBHOOK_SECRET: 'test'
});
delete process.env.TWILIO_AUTH_TOKEN;
const emails = [];
require('nodemailer').createTransport = () => ({ sendMail: async message => emails.push(message) });
// Invalid optional WhatsApp settings must not prevent startup.
process.env.TWILIO_ACCOUNT_SID = 'invalid';
const app = require('../index');
delete process.env.TWILIO_ACCOUNT_SID;
const User = require('../models/User');
const Patient = require('../models/Patient');
const Payment = require('../models/Payment');
const token = require('../utils/generateToken');
let db, server, base, owner, other, patient;
const password = 'Test!Pass123';

before(async () => {
  db = await require('../db/testDatabase')();
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port + '/api';
  const hash = await bcrypt.hash(password, 4);
  [owner, other] = await User.create(['one', 'two'].map(name => ({
    email: name + '@example.org', role: 'Owner', password: hash, isActive: true
  })));
  patient = await Patient.create({ owner_id: owner._id, firstName: 'Test', lastName: 'Person', phone: '9876543210' });
});
after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await db?.end();
});

async function request(path, status, { method, body, auth, headers } = {}) {
  const res = await fetch(base + path, {
    method: method || (body ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(auth && { authorization: 'Bearer ' + auth }), ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
  const data = await res.text();
  assert.equal(res.status, status, path + ' ' + data.slice(0, 180));
  return data && JSON.parse(data);
}

test('health, missing route, malformed JSON, invalid fields and operator keys', async () => {
  await request('', 200);
  await request('/missing', 404);
  await request('/auth/login', 400, { body: '{' });
  await request('/auth/login', 400, { body: { email: [], password } });
  await request('/auth/login', 400, { body: { email: { $eq: owner.email }, password } });
});

test('protected endpoints reject anonymous requests', async t => {
  let checked = 0;
  const source = require('node:fs').readFileSync(require.resolve('../index'), 'utf8');
  const mounts = Array.from(source.matchAll(/app\.use\('\/api([^']+)',\s*require\('([^']+)'\)/g));
  mounts.push([null, '/treatmentmaster/categories', './routes/treatmentCategory.routes']);
  for (const [, prefix, file] of mounts) {
    for (const { route } of require('.' + file).stack) {
      if (!route) continue;
      for (const verb of Object.keys(route.methods)) {
        const path = prefix + route.path.replace(/:type\([^)]+\)/g, 'countries').replace(/:\w+/g, String(patient._id));
        if (/^\/(auth\/(login|forgot-password|reset-password)|founder\/register)/.test(path)
            || (prefix === '/plans' && verb === 'get')) continue;
        await request(path, 401, { method: verb.toUpperCase() });
        checked++;
      }
    }
  }
  t.diagnostic(checked + ' protected routes checked');
  assert.ok(checked > 100);
});

test('clinic isolation and disabled accounts', async () => {
  const path = '/patients/' + patient.id;
  await request(path, 200, { auth: token(owner) });
  await request(path, 404, { auth: token(other) });
  await request(path, 404, { auth: token(other), method: 'DELETE' });
  const staff = await User.create({ role: 'Staff', owner_id: owner._id, password: 'unused', isActive: true });
  const auth = token(staff);
  await request(path, 403, { auth, method: 'DELETE' });
  for (const route of ['/staff', '/users', '/doctors/import']) {
    await request(route, 403, { auth, body: {} });
  }
  await User.updateOne({ _id: staff.id }, { loginEnabled: false });
  await request(path, 403, { auth });
  await User.updateOne({ _id: staff.id }, { loginEnabled: true, INCREMENT:{tokenVersion:1} });
  await request(path, 401, { auth });
});

test('webhook idempotency and replay validates order amount and rejects malformed signatures', async () => {
  const payment = await Payment.create({ owner_id: owner.id, plan: 'FREE', amount: 500, orderId: 'order_test', status: 'CREATED' });
  const send = async (amount, status, suffix = '') => {
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: {
      order_id: payment.orderId, id: 'pay_test', amount, currency: 'INR'
    } } } }, null, 2);
    const sig = crypto.createHmac('sha256', 'test').update(body).digest('hex');
    await request('/webhooks/razorpay', status, { body, headers: { 'x-razorpay-signature': sig + suffix } });
  };
  await send(500, 401, 'z');
  await send(1, 400);
  assert.equal((await Payment.findById(payment.id)).status, 'CREATED');
  await send(500, 200);
  const prior=await Payment.findById(payment.id);
  await send(500,200);
  const replay=await Payment.findById(payment.id);
  assert.equal(prior.__v,replay.__v);
  assert.equal(+prior.expiresAt,+replay.expiresAt);
  const [[count]]=await db.pool.execute('SELECT COUNT(*) n FROM webhook_events WHERE order_id=?',[payment.orderId]);
  assert.equal(count.n,1);
  assert.equal((await Payment.findById(payment.id)).status, 'SUCCESS');
});

test('password reset consumes token once and revokes existing sessions', async () => {
  const auth = token(other);
  const raw = 'a'.repeat(64);
  await User.updateOne({ _id: other.id }, {
    resetPasswordToken: crypto.createHash('sha256').update(raw).digest('hex'),
    resetPasswordExpire: new Date(Date.now() + 60000)
  });
  const newPassword = 'New!Pass123';
  const reset = status => request('/auth/reset-password/' + raw, status, { method: 'PUT', body: { newPassword } });
  await reset(200);
  await reset(400);
  await request('/patients', 401, { auth });
  const login = await request('/auth/login', 200, { body: { email: other.email, password: newPassword } });
  await request('/patients', 200, { auth: login.token });
});

test('team onboarding sends only the member a single-use hash-route link and allows login after password setup', async () => {
  const prevFrontendUrl = process.env.FRONTEND_URL;
  process.env.FRONTEND_URL = 'https://test.invalid/';
  try {
    const body = { staffname: 'New Member', email: 'new@example.org', phone: '9988776655' };
    const created = await request('/staff', 201, { auth: token(owner), body });
    assert.equal(created.data.password, undefined);
    assert.equal(created.data.resetPasswordToken, undefined);
    assert.equal(emails.length, 1);
    assert.equal(emails[0].to, body.email);
    const match = emails[0].html.match(/https:\/\/test\.invalid\/#\/reset-password\/([a-f0-9]{64})/);
    assert.ok(match, 'onboarding email must contain Angular hash link /#/reset-password/<token>');
    const raw = match[1];
    const member = await User.findOne({ email: body.email }).select('+resetPasswordToken');
    assert.equal(member.resetPasswordToken, crypto.createHash('sha256').update(raw).digest('hex'));
    await request('/auth/reset-password/' + raw, 200, { method: 'PUT', body: { newPassword: password } });
    const loggedIn = await request('/auth/login', 200, { body: { email: body.email, password } });
    assert.ok(loggedIn.token);
  } finally {
    process.env.FRONTEND_URL = prevFrontendUrl;
  }
});

test('patient creation, duplicate protection, update and tenant scope', async () => {
  const auth = token(owner);
  const body = { firstName: 'Sample', lastName: 'Patient', phone: '9123456789', owner_id: other.id };
  await request('/patients', 201, { auth, body });
  await request('/patients', 409, { auth, body });
  const record = await Patient.findOne({ phone: body.phone });
  assert.equal(String(record.owner_id), owner.id);
  await request('/patients/' + record.id, 200, { auth, method: 'PUT', body: { lastName: 'Changed' } });
  assert.equal((await Patient.findById(record.id)).lastName, 'Changed');
});

test('simultaneous bookings and doctor reassignment respect occupied slots', async () => {
  const auth = token(owner);
  const docs = await User.create(['First', 'Second'].map(staffname => ({
    staffname, owner_id: owner.id, role: 'Doctor', password: 'unused', isActive: true
  })));
  const body = { patientId: patient.id, doctorId: docs[0].id, date: '2030-01-02', time: '11:00' };
  const book = () => fetch(base + '/appointments', {
    method: 'POST', headers: { authorization: 'Bearer ' + auth, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const results = await Promise.all([book(), book()]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
  const second = await request('/appointments', 201, { auth, body: { ...body, doctorId: docs[1].id } });
  assert.equal(second.data.patientName, 'Test Person');
  await request('/appointments/' + second.data._id, 409, { auth, method: 'PUT', body: { doctorId: docs[0].id } });
});

for (const path of [
  '/founder/profile', '/profile', '/users/me', '/users', '/staff', '/doctors', '/patients',
  '/appointments', '/appointments/calendar?year=2030&month=1', '/invoices',
  '/dashboard/appointments', '/attendance', '/treatments', '/treatmentmaster',
  '/treatmentmaster/categories', '/conditions', '/plans', '/insurances', '/payments/history',
  '/locations/countries'
]) {
  test('founder read ' + path, async () => {
    const result = await request(path, 200, { auth: token(owner) });
    assert.doesNotMatch(JSON.stringify(result), /"(password|resetPasswordToken|resetPasswordExpire)":/);
  });
}

test('CORS allows configured frontend and excludes unknown origins', async () => {
  for (const origin of ['https://test.invalid', 'https://unknown.invalid']) {
    const res = await fetch(base, { headers: { origin } });
    assert.equal(res.headers.get('access-control-allow-origin'), origin === process.env.FRONTEND_URL ? origin : null);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    await res.text();
  }
});

test('password change invalidates the old session', async () => {
  const auth = token(owner);
  await request('/auth/change-password', 200, { auth, body: { oldPassword: password, newPassword: 'Updated!Pass23' } });
  await request('/patients', 401, { auth });
});

const { newTrial, expireTrial } = require('../utils/trial');
const activateMembership = require('../utils/activateMembership');

test('one calendar month clamps January 31 to the last day of February', () => {
  for (const [year, day] of [[2024, 29], [2025, 28]]) {
    const trial = newTrial('a', 'b', new Date(year, 0, 31, 12));
    assert.deepEqual(trial.planExpiresAt, new Date(year, 1, day, 12));
  }
});

test('concurrent registration grants one trial, persists on login and expires for the clinic', async () => {
  const body = {
    firstName: 'Test', lastName: 'Owner', clinicName: 'Trial Clinic',
    email: 'trial@example.org', phone: '+919876540987', password, confirmPassword: password,
    plan: 'GOLD', trialState: 'EXPIRED'
  };
  const register = () => fetch(base + '/founder/register', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  const results = await Promise.all([register(), register()]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
  const result = await results.find(r => r.ok).json();
  const { membership, token: auth, user } = result;
  assert.equal(membership.plan, 'PLATINUM');
  assert.equal(membership.isTrial, true);
  assert.equal(membership.trialUsed, true);
  assert.ok(membership.remainingDays >= 28 && membership.remainingDays <= 31);
  assert.equal(JSON.stringify(result).includes('trialKeys'), false);
  assert.equal(await Payment.count({ owner_id: user._id }), 0);
  const login = await request('/auth/login', 200, { body: { email: body.email, password } });
  assert.deepEqual(login.membership, membership);
  assert.equal(user.role, 'Owner and Doctor');
  assert.equal(login.user.role, user.role);
  assert.equal(login.user.rights.patient.edit.scope, 'inherit');
  const [staff, doctor] = await User.create(['Staff', 'Doctor'].map(role => ({
    role, owner_id: user._id, password: 'unused'
  })));
  assert.deepEqual((await request('/users/me', 200, { auth: token(doctor) })).membership, membership);
  await User.updateOne({ _id: user._id }, { planExpiresAt: new Date(0) });
  for (const session of [auth, token(staff), token(doctor)]) {
    const denied = await request('/patients', 403, { auth: session });
    assert.equal(denied.code, 'TRIAL_EXPIRED');
  }
  await request('/payments/history', 200, { auth });
  const expired = await request('/users/me', 200, { auth: token(staff) });
  assert.equal(expired.membership.status, 'EXPIRED');
  assert.equal(expired.membership.remainingDays, 0);
  assert.equal(expired.clinic.plan, 'FREE');
  assert.equal((await request('/users/me', 200, { auth })).user.plan, 'FREE');
  const payment = await Payment.create({ owner_id: user._id, plan: 'GOLD', amount: 100, orderId: 'after_expiry' });
  await activateMembership(payment, 'paid');
  const paid = await request('/users/me', 200, { auth });
  await request('/patients', 200, { auth });
  assert.equal(paid.membership.plan, 'GOLD');
  assert.equal(paid.membership.isTrial, false);
  assert.equal(paid.membership.trialUsed, true);
  await User.updateOne({ _id: user._id }, { email: 'changed@example.org', phone: '9876540988' });
  await request('/founder/register', 409, { body: { ...body, phone: '9876540987', email: 'new@example.org' } });
});

test('paid PLATINUM survives stale trial expiry and replayed callbacks cannot undo upgrades', async () => {
  const account = await User.create({ role: 'Owner', password: 'unused', ...newTrial('x', 'y') });
  const buy = (plan, orderId) => Payment.create({ owner_id: account.id, plan, orderId, amount: 100 });
  const first = await buy('PLATINUM', 'early');
  await activateMembership(first, 'one');
  account.planExpiresAt = new Date(0);
  await expireTrial(account);
  assert.equal(account.plan, 'PLATINUM');
  assert.equal(account.trialState, undefined);
  const second = await buy('SILVER', 'later');
  await activateMembership(second, 'two', new Date(first.activatedAt.getTime() + 1000));
  await activateMembership(first, 'one');
  const current = await User.findById(account.id);
  assert.equal(current.plan, 'SILVER');
  assert.deepEqual(current.planExpiresAt, second.expiresAt);
});

test('owner can revoke rights during a session and team members cannot grant themselves rights', async () => {
  const owner = await User.create({role:'Owner',password:'unused',email:'rights-owner@example.org'});
  const member = await User.create({role:'Staff',owner_id:owner._id,staffname:'Rights test',password:'unused'});
  const auth = token(member);
  const body = { accessMatrix:{ patient:{ report:{scope:'NO'} } } };
  await request('/patients',200,{auth});
  await request('/users/'+member.id,403,{auth,method:'PUT',body});
  await request('/users/'+member.id,200,{auth:token(owner),method:'PUT',body});
  await request('/patients',403,{auth});
  const me = await request('/users/me',200,{auth});
  assert.equal(me.user.rights.patient.report.scope,'none');
  if (db.pool) {
    const [rows] = await db.pool.query("SELECT scope FROM rights WHERE user_id=? AND module_name='patient' AND action_name='report'",[member.id]);
    assert.equal(rows[0].scope,'none');
  }
  body.accessMatrix.patient.report.scope = 'AD';
  await request('/users/'+member.id,200,{auth:token(owner),method:'PUT',body});
  await request('/patients',200,{auth});
});

test('Doctor cannot delete even with an explicit grant', async () => {
  const clinic = await User.create({role:'Owner',password:'unused',email:'scopes@example.org'});
  const doctor = await User.create({role:'Doctor',owner_id:clinic._id,password:'unused',
    accessMatrix:{patient:{delete:{scope:'sameDay',others:false}}}});
  const auth = token(doctor);
  const makePatient = (phone, enteredBy, createdAt = new Date()) => Patient.create({
    firstName:'Sample',lastName:'Patient',owner_id:clinic._id,enteredBy,phone,createdAt
  });
  const own = await makePatient('9800000001',doctor._id);
  const someoneElse = await makePatient('9800000002',clinic._id);
  const old = await makePatient('9800000003',doctor._id,new Date('2020-01-01'));
  for (const record of [someoneElse,old,patient]) {
    await request('/patients/'+record.id,403,{method:'DELETE',auth});
  }
  await request('/patients/'+own.id,403,{method:'DELETE',auth});
  assert.ok(await Patient.findById(own.id));
  assert.ok(await Patient.findById(someoneElse.id));
});

test('role ceiling on every DELETE, billing and completion',async t=>{
 const [staff,doctor]=await User.create(['Staff','Doctor'].map(role=>({role,owner_id:other.id,password:'unused',isActive:true})));
 const source=require('node:fs').readFileSync(require.resolve('../index'),'utf8');
 const mounts=[...source.matchAll(/app\.use\('\/api([^']+)',\s*require\('([^']+)'\)/g)];
 mounts.push([null,'/treatmentmaster/categories','./routes/treatmentCategory.routes']);
 for(const member of [staff,doctor]){
   const auth=token(member);
   let deletes=0,billing=0;
   for(const [,prefix,file] of mounts)for(const {route} of require('.'+file).stack){
     if(!route)continue;
     for(const method of Object.keys(route.methods)){
       if(method!=='delete'&&!['/payments','/invoices'].includes(prefix))continue;
       const path=prefix+route.path.replace(/:type\([^)]+\)/g,'countries').replace(/:\w+/g,patient.id);
       await request(path,403,{auth,method:method.toUpperCase()});
       if(method==='delete')deletes++;else billing++;
     }
   }
   await request('/webhooks/razorpay',403,{auth,body:{}});
   assert.ok(deletes&&billing);
   t.diagnostic(member.role+' DELETE='+deletes+' billing='+billing+' webhook=1 all 403');
 }
 const p=await Patient.create({owner_id:other.id,firstName:'Test',lastName:'Case',phone:'9988776655'});
 const a=await require('../models/Appointment').create({owner_id:other.id,doctorId:doctor.id,patientId:p.id,date:new Date(),time:'09:00',status:'CONFIRMED'});
 const change=(status,code)=>request('/appointments/'+a.id,code,{method:'PATCH',auth:token(doctor),body:{status}});
 await change('cancelled',403);
 await change('completed',200);
 await change('completed',409);
 t.diagnostic('Doctor cancelled=403 completed=200 repeated=409');
});
test('cross-tenant patient denial is audited',async t=>{
 const actor=await User.create({role:'Owner',password:'unused',isActive:true});
 await request('/patients/'+patient.id,404,{auth:token(actor)});
 const [[row]]=await db.pool.execute('SELECT COUNT(*) n FROM audit_logs WHERE owner_id=? AND actor_id=? AND target_id=? AND status=404',[actor.id,actor.id,patient.id]);
 assert.equal(row.n,1);t.diagnostic('patient=404 audit_logs='+row.n);
});
test('registration failure after user insert rolls back',async t=>{
 const Clinic=require('../models/Clinic'), original=Clinic.create;
 const email='rollback@example.org';
 let id;
 try{
   Clinic.create=async data=>{id=data.ownerUserId;throw Error('injected failure')};
   await request('/founder/register',500,{body:{firstName:'Test',lastName:'Case',clinicName:'Test Clinic',email,phone:'9876540132',password,confirmPassword:password}});
 }finally{Clinic.create=original;}
 assert.ok(id);
 const [[row]]=await db.pool.execute('SELECT (SELECT COUNT(*) FROM users WHERE _id=?)+(SELECT COUNT(*) FROM clinics WHERE ownerUserId=?)+(SELECT COUNT(*) FROM rights WHERE user_id=?) n',[id,id,id]);
 assert.equal(row.n,0);t.diagnostic('registration orphans='+row.n);
});
test('local MySQL query plans',async t=>{
 try{await db.pool.query('EXPLAIN (ANALYZE, BUFFERS) SELECT _id FROM patients LIMIT 10')}catch(e){t.diagnostic('EXPLAIN (ANALYZE, BUFFERS) '+e.code)}
 for(const [sql,args] of [
 ['EXPLAIN ANALYZE SELECT _id FROM patients WHERE owner_id=? ORDER BY createdAt DESC LIMIT 20',[owner.id]],
 ['EXPLAIN ANALYZE SELECT _id FROM appointments WHERE owner_id=? AND doctorId=? ORDER BY date,time LIMIT 20',[other.id,other.id]]]){
 const [rows]=await db.pool.execute(sql,args);t.diagnostic(rows[0].EXPLAIN);
 }
});

test('session roles cannot grant attendance or leave access',async()=>{
 for(const role of ['Doctor','Staff']){
  const member=await User.create({role,owner_id:other.id,password:'unused',isActive:true,accessMatrix:{attendance:{report:{scope:'anyDay'}}}});
  for(const path of ['/attendance','/attendance/me','/leave-policies','/leaves'])await request(path,403,{auth:token(member)});
  await request('/attendance/clock-in',403,{auth:token(member),body:{}});
 }
});
