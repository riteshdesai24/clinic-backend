# Clinic on Hostinger

The Angular app and Express API share https://rdtechnologies.org. The production Angular build uses the browser origin. Hostinger runs Node 24 with Express and index.js. Git auto-deployment was disconnected because the previous repository contained only the frontend.

## Scope

New clinics use Owner or Owner and Doctor. Staff and Doctor permissions can only be narrowed by rights.

The rights table stores a row per user, module and action. Only founders manage rights. Grants cannot override role restrictions.

## Storage

Supply DB_HOST, DB_PORT, DB_NAME, DB_USER and DB_PASSWORD through the host. DB_SOCKET optionally selects a Unix socket. Keep credentials in the hosting environment or the ignored local .env. The production service uses the mysql2 driver. MySQL executes filters, joins, totals, sorting and pagination. Scalar fields use typed columns, with JSON reserved for nested settings, lists, import metadata and audit snapshots. Binary media uses LONGBLOB or the existing upload store.

The schema has 25 entity tables and five related tables. Rights, user roles, trial keys, invoice items and invoice payments use foreign keys with cascading deletes. Invoice writes check a row version, and updates lock matching rows in transactions. IDs remain 24 hex characters for existing links and pagination. The full SQL definition is available in [db/schema.sql](db/schema.sql). Startup creates missing tables and refuses the older serialized schema. The one-time release conversion retains the original tables under backup_sql1_ names. Restrict access and apply the same retention policy to these backups as the live database. Keep database backups and file backups together.

## Local development

Use a normal MySQL server with a dedicated database, or use `npm run db:local` and `npm run db:stop` on macOS or Linux. The local helper expects NODE_ENV=development, DB_HOST=localhost, DB_SOCKET=.mysql-local/mysql.sock, DB_NAME=clinic_dev, DB_USER=clinic_dev and a generated DB_PASSWORD in .env. It creates a private, socket-only data directory and leaves system MySQL alone. Run `npm start` from this package after starting the database. Never publish the data directory.

## Rebuild and verify

1. Run npm ci and npm run build in the sibling clinic-frontend/clinic-frontend project. Provide PRIMEUI_LICENSE_KEY for licensed builds.
2. Run npm ci and python3 scripts/package-hostinger.py from this backend. Only server sources, dependencies manifests and built public assets belong in the archive.
3. Run `npm test` with mysqld available on PATH or via MYSQLD_BIN. The test harness starts a temporary socket-only server. To use an existing isolated test server, supply TEST_MYSQL_SOCKET with a disposable root account and no password. With that setting, `node scripts/verify-release.js` also checks the packaged release. Both create and remove random test databases.
4. Upload clinic-hostinger.zip through Hostinger and build it as Express with index.js. Keep secrets in the environment. The database setup action is only for initial provisioning. Repeating it could disconnect existing data.
5. Verify the registration and login pages, /api, /api/plans and authentication rejection for /api/users/me. Test email and payment integrations separately. No paid plans are seeded by default. Configure plans and production credentials before accepting live payments.

The legacy EC2 workflow is separate from this Hostinger release. Review it before pushing to main.
