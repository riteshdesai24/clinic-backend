const mysql = require('mysql2/promise');
const fs = require('node:fs');
const path = require('node:path');
const { models, Id, Table } = require('./model');
const {connection} = require('./context');
let pool;

function register() {
  for (const dir of ['../models']) {
    for (const file of fs.readdirSync(path.join(__dirname, dir))) {
      if (file.endsWith('.js')) require(dir + '/' + file);
    }
  }
}
function quote(name) {
  if (!/^[a-zA-Z_]\w*$/.test(name)) throw Error('Invalid SQL identifier');
  return '`' + name + '`';
}
const children = {
  User: { accessMatrix: 'rights', trialKeys: 'trial_keys' },
  Invoice: { items: 'invoice_items', payments: 'invoice_payments' }
};
function physical(table) {
  return Object.keys(table.columns).filter((k) => !children[table.name]?.[k]);
}
function json(type) {
  return type === Object || type === Map || type instanceof Table || Array.isArray(type);
}
function sqlType(table, key) {
  const { type, enum: choices } = table.columns[key];
  if (type === Id) return key === 'treatmentId' ? 'VARCHAR(24)' : 'CHAR(24)';
  if (type === Date) return 'DATETIME(3)';
  if (type === Boolean) return 'BOOLEAN';
  if (type === Buffer) return 'LONGBLOB';
  if (type === Number)
    return /price|amount|total|fee|discount|tax|rate/i.test(key) ? 'DECIMAL(18,4)' : 'DOUBLE';
  if (json(type)) return 'JSON';
  if (choices) return 'VARCHAR(64)';
  if (table.indexes.some((index) => index.keys.includes(key))) return 'VARCHAR(255)';
  return 'TEXT';
}
function createTable(table) {
  const columns = physical(table).map((key) => {
    const def = table.columns[key];
    const ci = table.name === 'TreatmentCategory' && key === 'name';
    return (
      quote(key) +
      ' ' +
      sqlType(table, key) +
      (ci ? ' COLLATE utf8mb4_unicode_ci' : '') +
      (key === '_id' ? ' PRIMARY KEY' : def.required ? ' NOT NULL' : '')
    );
  });
  if(table.columns.owner_id){
    columns.push('UNIQUE KEY tenant_record (owner_id,_id)');
    if(table.name==='User'){
      columns.push("CONSTRAINT canonical_role CHECK (BINARY role IN ('Owner','Owner and Doctor','Staff','Doctor'))",
        "CONSTRAINT founder_identity CHECK ((role IN ('Owner','Owner and Doctor')) = (owner_id=_id))",
        'FOREIGN KEY(owner_id) REFERENCES users(_id)', 'INDEX team_directory(owner_id,role,isActive,_id)');
    } else columns.push('FOREIGN KEY(owner_id) REFERENCES users(_id)');
    const links={
      TreatmentType:{treatmentCategoryId:"treatment_categories"},Appointment:{doctorId:'users',patientId:'patients',treatmentCategoryId:'treatment_categories'},
      Attendance:{staffId:'users'},LeaveRequest:{staffId:'users'},LeaveBalance:{staffId:'users'},
      Treatment:{patientId:'patients',doctorId:'users',appointmentId:'appointments'},
      Insurance:{patientId:'patients'},Invoice:{doctorId:'users',patientId:'patients',appointmentId:'appointments'},
      Notification:{userId:'users'},Attachment:{uploadedBy:'users'},AttendanceAuditLog:{actorUserId:'users'}
    };
    for (const field of ['enteredBy','cancelledBy','targetUserId']) {
      if (table.columns[field]) (links[table.name] ||= {})[field]='users';
    }
    for(const [column,target] of Object.entries(links[table.name]||{}))
      columns.push('FOREIGN KEY(owner_id,'+quote(column)+') REFERENCES '+quote(target)+'(owner_id,_id)');
    if(table.name==='Appointment') columns.push('INDEX schedule_page(owner_id,date,time,_id)','INDEX assigned(owner_id,doctorId,date,time,_id)');
    if(table.name==='Patient') columns.push('INDEX patient_page(owner_id,createdAt,_id)');
    if(table.name==='Payment') columns.push('UNIQUE KEY tenant_order(owner_id,orderId)','INDEX payment_history(owner_id,createdAt,_id)');
  }
  if(table.name==='Clinic')columns.push('FOREIGN KEY(ownerUserId) REFERENCES users(_id)');
  for (const [i, index] of table.indexes.entries()) {
    const keys = index.keys.map(quote);
    if (index.when) {
      const generated = 'active_key_' + i;
      columns.push(
        quote(generated) +
          ' TINYINT GENERATED ALWAYS AS (CASE WHEN ' +
          index.when +
          ' THEN 1 ELSE NULL END) STORED'
      );
      keys.push(quote(generated));
    }
    columns.push((index.unique ? 'UNIQUE ' : '') + 'KEY ' + quote('idx_' + i) + ' (' + keys.join(',') + ')');
  }
  return 'CREATE TABLE IF NOT EXISTS ' + quote(table.sql) + ' (\n  ' + columns.join(',\n  ') + '\n)';
}
function schema() {
  register();
  const order=['User','Patient','TreatmentCategory','Appointment','Treatment','Payment'];
  const statements = [...order.map(key=>models.get(key)), ...[...models.values()].filter(m=>!order.includes(m.table.name))].map(m=>createTable(m.table));
  const userKey = 'user_id CHAR(24) NOT NULL, FOREIGN KEY(user_id) REFERENCES users(_id) ON DELETE CASCADE';
  const invoiceKey =
    'invoice_id CHAR(24) NOT NULL, position_no INT NOT NULL, PRIMARY KEY(invoice_id,position_no), FOREIGN KEY(invoice_id) REFERENCES invoices(_id) ON DELETE CASCADE';
  statements.push(
    `CREATE TABLE IF NOT EXISTS audit_logs (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, owner_id CHAR(24) NOT NULL,
      actor_id CHAR(24) NOT NULL, action VARCHAR(32) NOT NULL, resource VARCHAR(48) NOT NULL,
      target_id CHAR(24), status SMALLINT UNSIGNED NOT NULL, created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
      INDEX audit_page(owner_id,created_at,id), FOREIGN KEY(owner_id,actor_id) REFERENCES users(owner_id,_id))`,
    `CREATE TABLE IF NOT EXISTS webhook_events (
      event_digest CHAR(64) PRIMARY KEY, owner_id CHAR(24) NOT NULL, order_id VARCHAR(255) NOT NULL,
      event_type VARCHAR(40) NOT NULL, provider_payment VARCHAR(255) NOT NULL,
      received_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
      UNIQUE KEY provider_event(owner_id,event_type,provider_payment),
      FOREIGN KEY(owner_id,order_id) REFERENCES payments(owner_id,orderId))`,

    `CREATE TABLE IF NOT EXISTS rights (${userKey}, module_name VARCHAR(64) NOT NULL, action_name VARCHAR(32) NOT NULL,
      scope ENUM('inherit','none','sameDay','anyDay') NOT NULL, allow_others BOOLEAN, PRIMARY KEY(user_id,module_name,action_name))`,
    `CREATE TABLE IF NOT EXISTS trial_keys (${userKey}, digest CHAR(64) PRIMARY KEY)`,
    `CREATE TABLE IF NOT EXISTS invoice_items (${invoiceKey}, description TEXT NOT NULL, quantity DOUBLE NOT NULL, unitPrice DECIMAL(18,4) NOT NULL, amount DECIMAL(18,4) NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS invoice_payments (${invoiceKey}, amount DECIMAL(18,4) NOT NULL, method VARCHAR(24) NOT NULL, reference TEXT, paidAt DATETIME(3) NOT NULL, INDEX(paidAt))`
  );
  return statements.map((sql) => sql + ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin');
}
function createPool(options = {}) {
  return mysql.createPool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    socketPath: process.env.DB_SOCKET || undefined,
    connectionLimit: 6,
    timezone: 'Z',
    decimalNumbers: true,
    charset: 'utf8mb4',
    ...options
  });
}
async function connect(options) {
  const client = createPool(options);
  try {
    register();
    const [columns] = await client.query(
      "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users'"
    );
    if (columns.length && !columns.some(c=>c.COLUMN_NAME==='owner_id'))
      throw Error('Database requires one-time conversion');
    for (const sql of schema()) await client.query(sql);
    pool = client;
    return client;
  } catch (error) {
    await client.end();
    throw error;
  }
}

async function transaction(work) {
  if (connection.getStore()) return work(connection.getStore());
  for (let attempt = 0; ; attempt++) {
    const cx = await pool.getConnection();
    try {
      await cx.beginTransaction();
      const result = await connection.run(cx,()=>work(cx));
      await cx.commit();
      return result;
    } catch (error) {
      await cx.rollback();
      if (error.code !== 'ER_LOCK_DEADLOCK' || attempt >= 2) throw error;
    } finally {
      cx.release();
    }
  }
}
module.exports = { connect, createPool, transaction, schema, physical, children, quote, json, register };
