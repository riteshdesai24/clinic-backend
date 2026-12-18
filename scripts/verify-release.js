// Run with TEST_MYSQL_SOCKET pointing at a disposable local MySQL instance.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const mysql = require('mysql2/promise');
const { execFileSync } = require('node:child_process');

async function verify() {
  const socketPath = process.env.TEST_MYSQL_SOCKET;
  assert(socketPath && fs.statSync(socketPath).isSocket());
  const root = fs.mkdtempSync(path.join(__dirname, '..', '.verify-'));
  const database = 'clinic_release_' + randomBytes(8).toString('hex');
  const cx = await mysql.createConnection({ socketPath, user: 'root' });
  let pool, server;
  try {
    execFileSync('unzip', ['-q', path.join(__dirname, '../clinic-hostinger.zip'), '-d', root]);
    await cx.query('CREATE DATABASE ??', [database]);
    const createPool = mysql.createPool;
    mysql.createPool = (options) => (pool = createPool({ ...options, socketPath, password: '' }));
    Object.assign(process.env, {
      NODE_ENV: 'production',
      DB_HOST: 'localhost',
      DB_NAME: database,
      DB_USER: 'root',
      DB_PASSWORD: 'socket',
      JWT_SECRET: randomBytes(40).toString('hex'),
      FRONTEND_URL: 'https://test.invalid',
      SMTP_HOST: 'test.invalid',
      SMTP_USER: 'unused',
      SMTP_PASS: 'unused',
      RAZORPAY_KEY_ID: 'test',
      RAZORPAY_KEY_SECRET: 'test',
      RAZORPAY_WEBHOOK_SECRET: 'test'
    });
    const app = require(path.join(root, 'index.js'));
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    assert.match(await (await fetch(origin)).text(), /main-[\w-]+\.js/);
    const email = 'release@example.invalid',
      password = randomBytes(16).toString('hex') + 'Aa1!';
    const post = async (route, body, status) => {
      const res = await fetch(origin + '/api/' + route, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      assert.equal(res.status, status);
      return res.json();
    };
    const registration = await post(
      'founder/register',
      {
        email,
        password,
        confirmPassword: password,
        firstName: 'Release',
        lastName: 'Check',
        clinicName: 'Test',
        phone: '9876587654'
      },
      201
    );
    const login = await post('auth/login', { email, password }, 200);
    assert.equal(login.user.role,'Owner and Doctor');
    assert.equal(login.user._id, registration.user._id);
    assert(!login.user.password);
    const me = await fetch(origin + '/api/users/me', { headers: { authorization: 'Bearer ' + login.token } });
    assert.equal(me.status, 200);
    assert.deepEqual((await me.json()).user.rights, login.user.rights);
    const [[row]] = await cx.query('SELECT COUNT(*) n FROM ??.rights WHERE user_id=?', [
      database,
      login.user._id
    ]);
    assert(row.n > 0);
    console.log('Release verified: SPA, registration, login, roles, profile and', row.n, 'rights rows');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (pool) await pool.end();
    await cx.query('DROP DATABASE IF EXISTS ??', [database]);
    await cx.end();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
verify().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
