const mysql = require('mysql2/promise');
const { randomBytes } = require('node:crypto');

module.exports = async function testDatabase() {
  if (!process.env.TEST_MYSQL_SOCKET) throw Error('Use npm test to start an isolated MySQL server');
  const options = { socketPath: process.env.TEST_MYSQL_SOCKET, user: 'root' };
  const cx = await mysql.createConnection(options);
  const database = 'clinic_test_' + randomBytes(8).toString('hex');
  await cx.query('CREATE DATABASE ??', [database]);
  let pool;
  try {
    pool = await require('./mysql').connect({ ...options, database });
  } catch (error) {
    await cx.query('DROP DATABASE ??', [database]);
    await cx.end();
    throw error;
  }
  return {
    pool,
    async end() {
      await pool.end();
      await cx.query('DROP DATABASE ??', [database]);
      await cx.end();
    }
  };
};
