const { transaction, physical, quote, json } = require('./mysql');
const { normalize } = require('./model');
const { newId } = require('./id');
const where = require('./where');
const relations = require('./relations');

function encode(table, key, value) {
  if (value == null) return null;
  return json(table.columns[key].type) ? JSON.stringify(value) : value;
}
function decode(table, row) {
  const result = {};
  for (const [key, value] of Object.entries(row)) {
    const def = table.columns[key];
    if (!def || (value === null && def.default !== null)) continue;
    if (value === null) result[key] = null;
    else if (def.type === Boolean) result[key] = Boolean(value);
    else if (json(def.type) && typeof value === 'string') result[key] = JSON.parse(value);
    else result[key] = value;
  }
  return result;
}
function duplicate(table, error) {
  if (error.code !== 'ER_DUP_ENTRY') throw error;
  const index = table.indexes[Number(error.sqlMessage?.match(/idx_(\d+)/)?.[1])];
  const keys = error.sql?.includes('trial_keys') ? ['trialKeys'] : index?.keys || ['_id'];
  throw Object.assign(new Error('Duplicate record'), {
    code: 11000,
    keyPattern: Object.fromEntries(keys.map((k) => [k, 1]))
  });
}
async function create(cx, Model, data) {
  const { table } = Model;
  const now = new Date();
  const input={_id:newId(),createdAt:now,updatedAt:now,...data};
  const {scope,tenantKey}=require('./context');
  const tenant=scope.getStore();
  const key=tenantKey(table);
  if (tenant && key) input[key]=tenant;
  if (table.name==='User' && !tenant && ['Owner','Owner and Doctor'].includes(input.role)) input.owner_id=input._id;
  const row=normalize(table,input,true,true);
  const fields = physical(table).filter((k) => row[k] !== undefined);
  const sql =
    'INSERT INTO ' +
    quote(table.sql) +
    ' (' +
    fields.map(quote).join(',') +
    ') VALUES (' +
    fields.map(() => '?').join(',') +
    ')';
  try {
    await cx.execute(
      sql,
      fields.map((k) => encode(table, k, row[k]))
    );
    await relations.write(cx, table, row, Object.keys(row), true);
  } catch (error) {
    duplicate(table, error);
  }
  return row;
}
function insert(Model, data) {
  return transaction(async (cx) => {
    const rows = [];
    for (const value of data) rows.push(new Model(await create(cx, Model, value), true));
    return rows;
  });
}
function selected(table, selection) {
  const fields = selection.trim().split(/\s+/).filter(Boolean);
  const only = fields.filter((k) => !/^[-+]/.test(k));
  return Object.keys(table.columns).filter(
    (k) =>
      k === '_id' ||
      (!fields.includes('-' + k) &&
        (fields.includes('+' + k) || (only.length ? only.includes(k) : table.columns[k].select !== false)))
  );
}
function patch(table, row, changes) {
  const { SET, ON_INSERT, INCREMENT, CLEAR, ...plain } = changes;
  const fields = { ...plain, ...SET };
  for (const key of Object.keys(CLEAR || {})) fields[key] = null;
  for (const [path, delta] of Object.entries(INCREMENT || {})) {
    const [key, part] = path.split('.');
    if (part) {
      if (!Object.hasOwn(row[key], part)) throw Error('Invalid balance key');
      fields[key] ||= { ...row[key] };
      fields[key][part] += delta;
    } else fields[key] = (row[key] || 0) + delta;
  }
  for (const key of Object.keys(fields))
    if (!table.columns[key] || table.columns[key].immutable) delete fields[key];
  delete fields.owner_id;
  delete fields.ownerUserId;
  const updates = normalize(table, fields, false, true);
  if (table.options.timestamps && Object.keys(updates).length) updates.updatedAt = new Date();
  return updates;
}
async function change(cx, table, row, changes) {
  const updates = patch(table, row, changes);
  const keys = Object.keys(updates);
  if (!keys.length) return false;
  const fields = physical(table).filter((k) => keys.includes(k));
  const assignments = fields.map((k) => quote(k) + '=?').concat('__v=__v+1');
  try {
    const tenant=require('./context').tenantKey(table);
    const predicate=tenant?['_id=? AND',quote(tenant),'<=> ?'].join(' '):'_id=?';
    await cx.execute(['UPDATE',quote(table.sql),'SET',assignments.join(','),'WHERE',predicate].join(' '),
      [...fields.map(k=>encode(table,k,updates[k])),row._id,...(tenant?[row[tenant]??null]:[])]);
    Object.assign(row, updates);
    for (const key of Object.keys(changes.CLEAR || {})) delete row[key];
    row.__v++;
    await relations.write(cx, table, row, keys, false);
    return true;
  } catch (error) {
    duplicate(table, error);
  }
}

class Query {
  constructor(Model, action, filter, changes, options = {}) {
    Object.assign(this, {
      Model,
      action,
      filter,
      changes,
      options,
      selection: '',
      includes: [],
      order: {},
      offset: 0,
      size: 0
    });
  }
  select(fields) {
    this.selection += ' ' + fields;
    return this;
  }
  include(path, select) {
    this.includes.push(typeof path === 'string' ? { path, select } : path);
    return this;
  }
  sort(order) {
    this.order = order;
    return this;
  }
  limit(n) {
    this.size = n;
    return this;
  }
  skip(n) {
    this.offset = n;
    return this;
  }
  lean() {
    this.plain = true;
    return this;
  }
  collation(value) {
    this.options.collation = value;
    return this;
  }
  then(resolve, reject) {
    return transaction((cx) => this.execute(cx)).then(resolve, reject);
  }
  async execute(cx) {
    const { Model, action, filter, changes, options } = this;
    const { table } = Model;
    const { sql, args } = where(table, filter, options.collation?.strength === 2);
    const from = ' FROM ' + quote(table.sql) + ' t WHERE ' + sql;
    if (action === 'count') return (await cx.execute('SELECT COUNT(*) n' + from, args))[0][0].n;
    if (action === 'distinct') {
      if (!physical(table).includes(changes)) throw Error('Invalid distinct column');
      const [rows] = await cx.execute('SELECT DISTINCT t.' + quote(changes) + ' val' + from, args);
      return [
        ...new Set(
          rows.flatMap(({ val }) =>
            val == null
              ? []
              : Array.isArray(table.columns[changes].type) && typeof val === 'string'
                ? JSON.parse(val)
                : val
          )
        )
      ];
    }
    const many = ['list', 'updateMany', 'deleteMany'].includes(action);
    const write = !['list', 'one'].includes(action);
    const deleting = ['delete', 'deleteMany', 'remove'].includes(action);
    const fields = selected(table, this.selection);
    const columns = physical(table).filter((k) => write || fields.includes(k));
    const order = Object.entries(this.order).map(([k, v]) => {
      if (!physical(table).includes(k) || ![-1,1].includes(v) || table.columns[k].select===false) throw Error('Invalid ordering column');
      return 't.' + quote(k) + (v === -1 ? ' DESC' : ' ASC');
    });
    const limit = many ? this.size : 1;
    if (![limit, this.offset].every((n) => Number.isSafeInteger(n) && n >= 0))
      throw Error('Invalid pagination');
    const query =
      'SELECT ' +
      columns.map(quote).join(',') +
      from +
      (order.length ? ' ORDER BY ' + order.join(',') : '') +
      (limit ? ' LIMIT ? OFFSET ?' : '') +
      (write ? ' FOR UPDATE' : '');
    if (limit) args.push(String(limit),String(this.offset));
    const [raw] = await cx.execute(query, args);
    let rows = raw.map((row) => decode(table, row));
    const matchedCount = rows.length;
    let inserted,
      modifiedCount = 0;
    if (!deleting) await relations.load(cx, table, rows, write ? Object.keys(table.columns) : fields);
    if (write) {
      const before = rows[0] ? structuredClone(rows[0]) : null;
      if (deleting) {
        if (rows.length)
          {
          const ids=rows.map(row=>row._id);
          await cx.execute(['DELETE t',from,'AND t._id IN (',ids.map(()=>'?').join(','),')'].join(' '),
            [...(limit?args.slice(0,-2):args),...ids]);
        }
        if (action !== 'remove') return { deletedCount: matchedCount };
      } else if (!rows.length && options.upsert) {
        const base = Object.fromEntries(
          Object.entries(filter).filter(([, v]) => v === null || typeof v !== 'object' || v instanceof Date)
        );
        inserted = await create(cx, Model, { ...base, ...changes.ON_INSERT, ...changes.SET });
        rows = [inserted];
      } else for (const row of rows) if (await change(cx, table, row, changes)) modifiedCount++;
      if (action === 'update' || action === 'updateMany')
        return { matchedCount, modifiedCount, upsertedCount: inserted ? 1 : 0, upsertedId: inserted?._id };
      if (options.returnDocument !== 'after' && !options.new) rows = before ? [before] : [];
      rows = rows.map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => fields.includes(k))));
    }
    for (const relation of this.includes) await relations.include(cx, table, rows, relation);
    const result = this.plain ? rows : rows.map((row) => new Model(row, true));
    if (options.includeResultMetadata)
      return { value: result[0] || null, lastErrorObject: { updatedExisting: !!matchedCount } };
    return many ? result : result[0] || null;
  }
}
module.exports = { Query, insert, create, decode };
