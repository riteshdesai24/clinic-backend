// Private Unix-socket instance for development and disposable test runs.
// Never initializes the system MySQL data directory or changes its accounts.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');
const mysql = require('mysql2/promise');
const { setTimeout: wait } = require('node:timers/promises');
const root = path.join(__dirname, '..');
const local = path.join(root, '.mysql-local');
const server =
  process.env.MYSQLD_BIN ||
  (fs.existsSync('/usr/local/mysql/bin/mysqld') ? '/usr/local/mysql/bin/mysqld' : 'mysqld');

async function start(dir, temporary) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const datadir = path.join(dir, 'data');
  const socketPath = path.join(dir, 'mysql.sock');
  const args = ['--no-defaults', '--datadir=' + datadir];
  if (!fs.existsSync(datadir)) execFileSync(server, [...args, '--initialize-insecure'], { stdio: 'pipe' });
  const child = spawn(
    server,
    [
      ...args,
      '--skip-networking',
      '--mysqlx=OFF',
      '--socket=' + socketPath,
      '--pid-file=' + path.join(dir, 'mysql.pid'),
      '--log-error=' + path.join(dir, 'mysql.log')
    ],
    { stdio: 'ignore', detached: !temporary }
  );
  if (!temporary) child.unref();
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) throw Error('Local MySQL exited. Check ' + path.join(dir, 'mysql.log'));
    if (fs.existsSync(socketPath)) {
      try {
        const cx = await mysql.createConnection({ socketPath, user: 'root' });
        return { child, cx, socketPath };
      } catch (error) {
        if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
      }
    }
    await wait(100);
  }
  child.kill();
  throw Error('Local MySQL startup timeout');
}
async function test() {
  let instance;
  try {
    if (!process.env.TEST_MYSQL_SOCKET) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clinic-'));
      instance = await start(dir, true);
      process.env.TEST_MYSQL_SOCKET = instance.socketPath;
    }
    const runner = spawn(process.execPath, ['--test'], { stdio: 'inherit' });
    process.exitCode = await new Promise((resolve) => runner.on('exit', (code) => resolve(code ?? 1)));
  } finally {
    if (instance) {
      const done = new Promise((resolve) => instance.child.once('exit', resolve));
      instance.child.kill();
      await instance.cx.end().catch(() => {});
      await done;
      fs.rmSync(path.dirname(instance.socketPath), { recursive: true, force: true });
    }
  }
}
async function main() {
  const mode = process.argv[2];
  if (mode === 'test') return test();
  const config = require('dotenv').config({ path: path.join(root, '.env') }).parsed;
  if (
    !config ||
    config.NODE_ENV !== 'development' ||
    !/^clinic_dev\w*$/.test(config.DB_NAME || '') ||
    config.DB_USER !== 'clinic_dev' ||
    !config.DB_PASSWORD
  )
    throw Error('Expected the local development .env');
  const socketPath = path.join(local, 'mysql.sock');
  if (mode === 'stop') {
    const cx = await mysql.createConnection({ socketPath, user: 'root' });
    try {
      await cx.query('SHUTDOWN');
    } finally {
      await cx.end();
    }
    return;
  }
  if (!fs.existsSync(socketPath)) {
    const { cx } = await start(local, false);
    try {
      await cx.query('CREATE DATABASE IF NOT EXISTS ?? CHARACTER SET utf8mb4', [config.DB_NAME]);
      await cx.query("CREATE USER IF NOT EXISTS 'clinic_dev'@'localhost' IDENTIFIED BY ?", [
        config.DB_PASSWORD
      ]);
      await cx.query(
        "GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, INDEX, REFERENCES ON ??.* TO 'clinic_dev'@'localhost'",
        [config.DB_NAME]
      );
    } finally {
      await cx.end();
    }
  }
  const pool = await require('../db/mysql').connect({ socketPath });
  await pool.end();
  console.log('Local clinic MySQL is ready.');
}
main().catch((error) => {
  console.error(error.code || error.message);
  process.exitCode = 1;
});
