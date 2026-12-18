const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const User = require('../models/User');
const Patient = require('../models/Patient');
const Invoice = require('../models/Invoice');
const Appointment = require('../models/Appointment');
const reports = require('../db/reports');
const { newId } = require('../db/id');
let db, owner, patient;
before(async () => {
  db = await require('../db/testDatabase')();
  owner = await User.create({ role: 'Owner', password: 'unused', email: 'sql@example.invalid' });
  patient = await Patient.create({
    owner_id: owner.id,
    firstName: 'Jan',
    lastName: 'Doe',
    phone: '9211111111',
    medicalConditions: ['Example']
  });
});
after(async () => db?.end());

test('MySQL stores typed columns and separate roles without serialized records', async () => {
  const [columns] = await db.pool.query(
    'SELECT TABLE_NAME tbl,COLUMN_NAME col FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()'
  );
  assert(!columns.some((c) => c.col === 'payload'));
  for (const [tbl, col] of [
    ['users', 'email'],
    ['patients', 'firstName'],
    ['appointments', 'doctorId'],
    ['rights', 'scope'],
    ['invoice_items', 'unitPrice'],
    ['invoice_payments', 'paidAt']
  ]) {
    assert(columns.some((c) => c.tbl === tbl && c.col === col));
  }
  const [[account]]=await db.pool.execute('SELECT role FROM users WHERE _id=?',[owner.id]);
  assert.equal(account.role,'Owner');
});

test('payment rows, totals and concurrent edits use one SQL transaction', async () => {
  const visit=await Appointment.create({owner_id:owner.id,doctorId:owner.id,patientId:patient.id,date:new Date(),time:'08:30'});
  const invoice = await Invoice.create({
    owner_id: owner.id,
    doctorId: owner.id,
    patientId: patient.id,
    invoiceNumber: 'SQL-A',
    appointmentId: visit.id,
    items: [{ description: 'Test', quantity: 1, amount: 75.25, unitPrice: 75.25 }],
    subtotal: 75.25,
    totalAmount: 75.25
  });
  const a = await Invoice.findById(invoice.id);
  const b = await Invoice.findById(invoice.id);
  for (const item of [a, b]) {
    item.payments.push({ paidAt: new Date(), amount: 20.15, method: 'CASH' });
    item.amountPaid = 20.15;
    item.status = 'PARTIALLY_PAID';
  }
  await a.save();
  await assert.rejects(b.save(), { name: 'VersionError' });
  const [row] = await reports.invoices({ owner_id: owner.id });
  assert.equal(row.outstandingAmount, 55.1);
  const [payment] = await reports.payments({ owner_id: owner.id }, new Date(0), new Date(Date.now() + 1000));
  assert.equal(payment.paidAmount, 20.15);
  assert.equal(payment.paymentCount, 1);
  assert.equal(await Invoice.count({ owner_id: owner.id, EXPR: 'partial' }), 1);
  const read = await Invoice.findById(invoice.id).include('patientId', 'firstName lastName');
  assert.equal(read.patientId.name, 'Jan Doe');
  assert.equal(read.items[0].unitPrice, 75.25);
  await Invoice.deleteOne({ _id: invoice.id });
  const [[remaining]] = await db.pool.execute('SELECT COUNT(*) n FROM invoice_payments WHERE invoice_id=?', [
    invoice.id
  ]);
  assert.equal(remaining.n, 0);
});

test('SQL search handles conditions, names and literal special characters', async () => {
  assert.equal(await Patient.count({ medicalConditions: { IN: [/^example$/i] } }), 1);
  assert.equal(await Patient.count({ EXPR: { fullName: 'jan\\s+doe' } }), 1);
  assert.equal(await Patient.count({ firstName: "' OR 1=1 -- " }), 0);
  await assert.rejects(async () => await Patient.find({ badColumn: 'x' }), /Unknown filter/);
  await assert.rejects(async () => await User.find().sort({ 'email DESC;': 1 }), /Invalid ordering/);
});

test('generated SQL unique key allows rebooking after cancellation', async () => {
  const data = {
    owner_id: owner.id,
    doctorId: owner.id,
    patientId: patient.id,
    date: new Date('2030-01-01'),
    time: '12:00'
  };
  const appointment = await Appointment.create(data);
  await assert.rejects(Appointment.create(data), { code: 11000 });
  await Appointment.updateOne({ _id: appointment.id }, { status: 'CANCELLED' });
  await Appointment.create(data);
  assert.equal(await Appointment.count(data), 2);
});
