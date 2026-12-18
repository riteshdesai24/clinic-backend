const { AsyncLocalStorage } = require('node:async_hooks');
const scope = new AsyncLocalStorage();
const connection = new AsyncLocalStorage();
function tenantKey(table) {
  if (table.name === 'Clinic') return 'ownerUserId';
  if (table.columns.owner_id) return 'owner_id';
}
function scopedFilter(table, filter) {
  const owner = scope.getStore();
  const key = tenantKey(table);
  if (!owner || !key) return filter;
  return {AND:[{[key]:owner},filter]};
}
module.exports={scope,connection,tenantKey,scopedFilter};
