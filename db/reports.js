const { transaction, quote } = require('./mysql');
const { models } = require('./model');
const where = require('./where');

async function report(model, filter, columns, suffix = '', join = '', params = [], page = []) {
  const { table } = models.get(model);
  const { sql, args } = where(table, filter);
  const statement =
    'SELECT ' + columns + ' FROM ' + quote(table.sql) + ' t ' + join + ' WHERE ' + sql + ' ' + suffix;
  return transaction(async (cx) => (await cx.execute(statement, [...params, ...args, ...page]))[0]);
}
const totals = `SUM(t.status='PRESENT') present, SUM(t.status='ABSENT') absent,
  SUM(t.status='LATE') late, SUM(t.status='HALF_DAY') halfDay, SUM(t.status='ON_LEAVE') onLeave,
  SUM(COALESCE(t.durationMinutes,0)) totalMinutes`;
exports.personalAttendance = (filter) => report('Attendance', filter, totals, 'HAVING COUNT(*)>0');
exports.teamAttendance = (filter) =>
  report(
    'Attendance',
    filter,
    `COUNT(*) total,
  SUM(t.status IN ('PRESENT','HALF_DAY')) present, SUM(t.status='ABSENT') absent,
  SUM(t.status='LATE') late, SUM(t.status='ON_LEAVE') onLeave,
  SUM(t.clockOut IS NOT NULL) checkedOut`,
    'HAVING COUNT(*)>0'
  );
exports.attendanceSummary = (filter) =>
  report(
    'Attendance',
    filter,
    `
  t.staffId _id,t.staffId,u.staffname,u.email,u.role,u.department,
  SUM(t.status='PRESENT') present,SUM(t.status='ABSENT') absent,SUM(t.status='HALF_DAY') half_day,
  SUM(t.status='LATE') late,SUM(t.status='ON_LEAVE') on_leave,
  ROUND(SUM(COALESCE(t.durationMinutes,0))/60,2) totalHours`,
    'GROUP BY t.staffId,u.staffname,u.email,u.role,u.department ORDER BY u.staffname',
    'JOIN users u ON u._id=t.staffId AND u.owner_id=t.owner_id'
  );
exports.invoices = (filter) =>
  report(
    'Invoice',
    filter,
    `t.doctorId _id,COUNT(*) invoiceCount,
  SUM(t.totalAmount) invoicedAmount,SUM(t.totalAmount-t.amountPaid) outstandingAmount`,
    'GROUP BY t.doctorId'
  );
exports.payments = (filter, from, to) =>
  report(
    'Invoice',
    filter,
    `t.doctorId _id,
  SUM(p.amount) paidAmount,COUNT(*) paymentCount`,
    'GROUP BY t.doctorId',
    'JOIN invoice_payments p ON p.invoice_id=t._id AND p.paidAt BETWEEN ? AND ?',
    [from, to]
  );
exports.byCategory = async (filter, owner_id, direction, offset, limit) => {
  if (![offset, limit].every(Number.isSafeInteger)) throw Error('Invalid page');
  const rows = await report(
    'TreatmentType',
    filter,
    require('./mysql').physical(models.get('TreatmentType').table).map(key=>['t.',quote(key)].join('')).join(','),
    direction===1?'ORDER BY c.name ASC, LOWER(t.name), t._id LIMIT ? OFFSET ?':'ORDER BY c.name DESC, LOWER(t.name), t._id LIMIT ? OFFSET ?',
    'LEFT JOIN treatment_categories c ON c._id=t.treatmentCategoryId AND c.owner_id=?',
    [owner_id], [String(limit), String(offset)]
  );
  return rows.map((row) => require('./store').decode(models.get('TreatmentType').table, row));
};
