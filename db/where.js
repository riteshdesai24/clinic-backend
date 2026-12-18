const { quote, physical } = require('./mysql');

// Only model columns and fixed expressions are SQL. All values are bound parameters.
function where(table, filter, insensitive = false) {
  filter = require('./context').scopedFilter(table, filter);
  const args = [];
  const columns = new Set(physical(table));
  function param(value) {
    args.push(value ?? null);
    return '?';
  }
  function expression(expr) {
    const balance = '(t.totalAmount-COALESCE(t.amountPaid,0))';
    if (expr === 'fullyPaid') return balance + '<=0';
    if (expr === 'unpaid') return balance + '>0 AND COALESCE(t.amountPaid,0)<=0';
    if (expr === 'partial') return balance + '>0 AND t.amountPaid>0';
    if (expr.fullName)
      return (
        "LOWER(CONCAT_WS(' ',t.firstName,NULLIF(t.middleName,''),t.lastName)) REGEXP LOWER(" +
        param(expr.fullName) +
        ')'
      );
    if (expr.availableLeave) {
      const bucket = (key) =>
        'CAST(JSON_UNQUOTE(JSON_EXTRACT(t.' +
        quote(key) +
        ',' +
        param('$.' + expr.availableLeave) +
        ')) AS DECIMAL(10,2))';
      return (
        bucket('allowances') + ' - ' + bucket('used') + ' - ' + bucket('pending') + ' >= ' + param(expr.days)
      );
    }
    throw Error('Unknown SQL expression');
  }
  function condition(key, value) {
    if (!columns.has(key)) throw Error('Unknown filter column ' + table.sql + '.' + key);
    const col = 't.' + quote(key);
    const array = Array.isArray(table.columns[key].type);
    function equal(v) {
      if (v == null) return col + ' IS NULL';
      if (v instanceof RegExp) {
        const field = array ? 'element.val' : col;
        const regex = 'LOWER(' + field + ') REGEXP LOWER(' + param(v.source) + ')';
        return array
          ? 'EXISTS(SELECT 1 FROM JSON_TABLE(' +
              col +
              ", '$[*]' COLUMNS(val TEXT PATH '$')) AS element WHERE " +
              regex +
              ')'
          : regex;
      }
      if (array) return 'JSON_CONTAINS(' + col + ',JSON_QUOTE(' + param(v) + '))';
      if (insensitive && typeof v === 'string') return 'LOWER(' + col + ')=LOWER(' + param(v) + ')';
      return col + ' = ' + param(v);
    }
    if (value === null || typeof value !== 'object' || value instanceof Date || value instanceof RegExp)
      return equal(value);
    const operators = { GT: '>', GTE: '>=', LT: '<', LTE: '<=' };
    const terms = Object.entries(value).map(([op, v]) => {
      if (op === 'IN' || op === 'NOT_IN') {
        if (!v.length) return op === 'IN' ? 'FALSE' : 'TRUE';
        const unit =
          !array && !insensitive && v.every((x) => x != null && typeof x !== 'object')
            ? col + ' IN (' + v.map(param).join(',') + ')'
            : '(' + v.map(equal).join(' OR ') + ')';
        return op === 'IN' ? unit : 'NOT COALESCE(' + unit + ',FALSE)';
      }
      if (op === 'NE') return 'NOT COALESCE(' + equal(v) + ',FALSE)';
      if (!Object.hasOwn(operators, op)) throw Error('Unknown SQL comparison');
      return col + operators[op] + param(v);
    });
    if (!terms.length) throw Error('Missing SQL comparison');
    return terms.join(' AND ');
  }
  function group(object) {
    const terms = Object.entries(object).map(([key, value]) => {
      if (key === 'OR' || key === 'AND')
        return '(' + (value.map(group).join(' ' + key + ' ') || (key === 'OR' ? 'FALSE' : 'TRUE')) + ')';
      return '(' + (key === 'EXPR' ? expression(value) : condition(key, value)) + ')';
    });
    return '(' + (terms.join(' AND ') || 'TRUE') + ')';
  }
  return { sql: group(filter), args };
}
module.exports = where;
