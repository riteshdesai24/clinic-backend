module.exports = function unsafeKeys(input) {
  return (
    input !== null &&
    typeof input === 'object' &&
    Object.keys(input).some(
      (key) =>
        [
          'IN',
          'NOT_IN',
          'AND',
          'OR',
          'NE',
          'GT',
          'LT',
          'GTE',
          'LTE',
          'EXPR',
          'SET',
          'INCREMENT',
          'ON_INSERT',
          'CLEAR'
        ].includes(key) ||
        key.startsWith('$') ||
        key.includes('.') ||
        ['__proto__', 'prototype', 'constructor'].includes(key) ||
        unsafeKeys(input[key])
    )
  );
};
