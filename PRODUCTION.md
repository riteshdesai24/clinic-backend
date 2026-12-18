# Clinic backend release review

The SQL release guide is in [MYSQL-RELEASE.md](MYSQL-RELEASE.md). The earlier review below records historical findings.

## Engineering assessment

These are judgment scores out of 10, based on the reviewed code and automated checks. They are independent of line coverage.

| Area | Before | After | Remaining work |
|---|---:|---:|---|
| Overall | 4 | 7 | Verify live integrations and operational controls |
| Authentication and permissions | 4 | 7 | Test every role and enforce the intended module access matrix across routes |
| Patient data and privacy | 3 | 6 | Review historical data exposure, public profile assets and controller logging |
| Scheduling and persistence | 5 | 7 | Check time zones, overlapping durations, existing records and migrations |
| Payments and notifications | 5 | 6 | Exercise delayed and duplicate provider events, delivery failures and retries |
| Tests and deployment | 2 | 7 | Add staging, load and backup recovery tests |
| Maintainability | 5 | 6 | Consolidate duplicated controllers and validation rules |

## Before merging or deploying

1. Treat any real credentials ever committed in the environment file as exposed. Rotate database credentials, JWT signing secrets, mail, Razorpay and Twilio credentials through the relevant providers. Rotation invalidates sessions and signed links. Review repository access, clones, retained artifacts, logs and invoice history with the data owner. Coordinate any history cleanup separately. Removing files from the index leaves historical copies intact.
2. Commit the staged runtime file removals together with the application, workflow and ignore changes. Back up all runtime files on each existing host **before pulling**. The deployment job stops if the host still tracks runtime files. Use a fresh checkout of the reviewed revision in a separate release directory, provision secrets outside Git and restore privately stored invoices, uploads and required runtime directories with restricted permissions. Verify the restore before switching the service and updating the deployment checkout. Keep a rollback copy.
3. Use Node 24 and MySQL with a staging copy of synthetic data. Run `npm ci`, `npm test` and `npm audit --omit=dev`. The tests create temporary MySQL databases, stub mail and disable Twilio.
4. Back up MySQL and test restoring it. Active bookings use a generated key so the database rejects identical clinic, doctor, date and time combinations. This constraint does not detect partially overlapping appointment durations.
5. Set NODE_ENV to production, use HTTPS for FRONTEND_URL and API_BASE_URL, and list any other exact frontend origins in CORS_ORIGINS separated by commas. Set TRUSTED_PROXIES only to the IP addresses or CIDRs of controlled proxies that overwrite forwarding headers. Verify rate limits behind the actual proxy. Multiple processes require a shared limiter or upstream enforcement.
6. Clinic founders manage accounts and rights. Verify invitations and password resets.
7. Verify SMTP setup and reset links, Razorpay sandbox purchases and webhooks, Twilio test delivery, file import/export, attachment permissions, invoice PDFs, backups, monitoring and rollback before enabling production traffic. No live provider requests or production migrations were performed during testing.
