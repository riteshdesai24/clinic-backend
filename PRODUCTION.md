# Clinic backend release review

**Release status — hold for migration and staging validation.** This review covers the nested Node backend. It does not certify every business workflow or the frontend.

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
3. Use Node 22.12 or newer and a staging copy with synthetic data. Run `npm ci`, `npm test` and `npm audit`. The tests download MongoDB on first run, start it on loopback, stub mail and disable Twilio. Check Mongoose 9, Nodemailer 10 and the @e965/xlsx package alias against representative workflows and your dependency policy. npm flagged deprecated transitive jpeg-exif and crypto-js packages.
4. Back up MongoDB and verify the restore. Before startup, run the read-only query below in the intended database. Review each result with clinic staff. Resolve duplicate active booking keys without deleting patient history. Confirm the server supports partial indexes with $in and verify the unique index exists. Startup waits for Appointment initialization. This constraint covers identical stored date and time values, not overlapping durations.
5. Set NODE_ENV to production, use HTTPS for FRONTEND_URL and API_BASE_URL, and list any other exact frontend origins in CORS_ORIGINS separated by commas. Set TRUSTED_PROXIES only to the IP addresses or CIDRs of controlled proxies that overwrite forwarding headers. Verify rate limits behind the actual proxy. Multiple processes require a shared limiter or upstream enforcement.
6. Set a random SUPER_ADMIN_REGISTRATION_KEY of at least 32 characters only during provisioning. Supply it via x-registration-key even for the first registration. Remove it afterward. Team account creation, edits and doctor import now require clinic admin access. Invitations use the existing reset-password page and expire in one hour. Test the frontend with these changes.
7. Verify SMTP setup and reset links, Razorpay sandbox purchases and webhooks, Twilio test delivery, file import/export, attachment permissions, invoice PDFs, backups, monitoring and rollback before enabling production traffic. No live provider requests or production migrations were performed during testing.

```js
db.appointments.aggregate([
  { $match: { status: { $in: ['PENDING', 'CONFIRMED', 'COMPLETED'] } } },
  { $group: { _id: { clinic: '$clinicId', doctor: '$doctorId', date: '$date', time: '$time' }, count: { $sum: 1 } } },
  { $match: { count: { $gt: 1 } } }
])
```

## Test scope

The suite checks 184 protected method and path combinations for anonymous rejection, 20 authenticated read paths, clinic isolation, account state, role separation, password changes and resets, invitations, patient writes, concurrent booking conflicts, CORS and signed payment events. Anonymous checks confirm access gates only. The suite does not establish successful authenticated behavior for every endpoint. No production deployment or external penetration test was performed.
