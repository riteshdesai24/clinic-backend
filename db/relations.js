const { children, quote } = require('./mysql');
const { models } = require('./model');

// Each list is fetched once per result page. Parent and child writes share a transaction.
async function load(cx, table, rows, fields) {
  if (!rows.length) return;
  const byId = new Map(rows.map((row) => [row._id, row]));
  const user = table.name === 'User';
  const fk = user ? 'user_id' : 'invoice_id';
  for (const [key, name] of Object.entries(children[table.name] || {})) {
    if (!fields.includes(key)) continue;
    for (const row of rows) row[key] = key === 'accessMatrix' ? {} : [];
    const order = user ? '' : ' ORDER BY position_no';
    const columns = {rights:'user_id,module_name,action_name,scope,allow_others',trial_keys:'user_id,digest',invoice_items:'invoice_id,position_no,description,quantity,unitPrice,amount',invoice_payments:'invoice_id,position_no,amount,method,reference,paidAt'};
    const ids=[...byId.keys()];
    const sql=['SELECT',columns[name],'FROM',quote(name),'WHERE',fk,'IN (',ids.map(()=>'?').join(','),')',order].join(' ');
    const [parts]=await cx.execute(sql,ids);
    for (const part of parts) {
      const target = byId.get(part[fk])[key];
      if (key === 'accessMatrix') {
        const actions = (target[part.module_name] ||= {});
        const permission = (actions[part.action_name] = { scope: part.scope });
        if (part.allow_others !== null) permission.others = !!part.allow_others;
      }
      else if (key === 'trialKeys') target.push(part.digest);
      else {
        const { position_no, invoice_id, ...value } = part;
        target.push(value);
      }
    }
  }
}
async function write(cx, table, row, keys, insert) {
  const id = row._id;
  for (const [key, name] of Object.entries(children[table.name] || {})) {
    if (!keys.includes(key)) continue;
    const user = table.name === 'User';
    if (!insert)
      await cx.execute('DELETE FROM ' + quote(name) + ' WHERE ' + (user ? 'user_id' : 'invoice_id') + '=?', [
        id
      ]);
    let values = [];
    if (key === 'accessMatrix') {
      for (const [module, actions] of Object.entries(row.accessMatrix || {})) {
        for (const [action, p] of Object.entries(actions))
          values.push([id, module, action, p.scope, p.others ?? null]);
      }
    } else if (key === 'trialKeys') values = (row.trialKeys || []).map((digest) => [id, digest]);
    else if (key === 'items')
      values = row.items.map((v, i) => [id, i, v.description, v.quantity, v.unitPrice, v.amount]);
    else
      values = (row.payments || []).map((v, i) => [id, i, v.amount, v.method, v.reference ?? null, v.paidAt]);
    if (values.length) {
      const group=['(',values[0].map(()=>'?').join(','),')'].join('');
      await cx.execute(['INSERT INTO',quote(name),'VALUES',values.map(()=>group).join(',')].join(' '),
        values.flat().map(v=>v??null));
    }
  }
}
async function include(cx, table, rows, relation) {
  const { path, select, match, populate } = relation;
  const [field, nested] = path.split('.');
  const targets = nested ? rows.flatMap((row) => row[field] || []) : rows;
  const key = nested || field;
  const definition = nested ? table.columns[field].type[0].columns[key] : table.columns[key];
  const Model = models.get(definition?.ref);
  if (!Model) throw Error('Unknown relation ' + table.name + '.' + path);
  const ids = [...new Set(targets.map((row) => row[key]).filter(Boolean))];
  if (!ids.length) return;
  const query = Model.find({ ...match, _id: { IN: ids } }).lean();
  if (select) query.select(select);
  if (populate) query.include(populate);
  const records = await query.execute(cx);
  const lookup = new Map(records.map((record) => [record._id, new Model(record, true).toObject()]));
  for (const row of targets) if (row[key]) row[key] = lookup.get(row[key]) || null;
}
module.exports = { load, write, include };
