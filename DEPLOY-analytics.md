# Deploying the analytics + production log update

No new npm packages and no `.env` changes. After pulling, just restart the app.

## What changes in the database (all additive)

| Change | Effect on existing data |
|---|---|
| New table `production_log` (created only if it's missing) | none |
| New column `operations.op_date` (DATE, NULL allowed) | none. Existing rows keep `op_date` empty. The app reads an empty date as the row's `created_at` date, so no existing row is rewritten. |

Tested on a copy: every existing row of `operations` and `users`, including `updated_at`, was byte-identical before and after the new version started.

## Who sees what
- **التحليلات** and `/api/stats/production`: admin only. Supervisors get 403 and visitors who aren't logged in get 401.
- **سجل الإنتاج**: supervisors add entries and see or edit only their own, with no points, totals or percentages. Admins see everything.
- **Operation form**: now has a required date (defaults to today, future dates are refused).

## Steps (Hostinger)

1. **Back up the database first** (phpMyAdmin → binding_ops → Export, or):
   ```bash
   mysqldump -u <db_user> -p --single-transaction --routines binding_ops > ~/binding_ops-backup-$(date +%F).sql
   ls -lh ~/binding_ops-backup-*.sql      # must not be 0 bytes
   ```
   Download a copy to your PC.
2. **Note the current commit** so you can go back: `git rev-parse HEAD` (should be `6759954`).
3. **Pull:** `git pull origin main`
4. **Restart** the Node app (e.g. `pm2 restart binding-ops`, or restart from the Hostinger panel) and check the log. You should see
   `✓ انضاف عمود تاريخ العملية` once, then `✓ النظام شغّال`.
5. **Check as admin:** the operations count is unchanged, old cards show their creation date, التحليلات opens, and in سجل الإنتاج you can add a test entry and then delete it.

## Rollback
```bash
git checkout 6759954 -- .    # or: git reset --hard 6759954
# restart the app
```
The old code ignores the new table and the new column, so they can stay. The SQL backup from step 1 is the last-resort safety net.

The DB user needs the ALTER and CREATE privileges for the first start. `GRANT ALL ON binding_ops.*` covers them.
