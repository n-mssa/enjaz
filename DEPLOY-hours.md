# Deploying the work-hours page

No new npm packages. One `.env` addition. All database changes are additive.

## What changes in the database
| Change | Effect on existing data |
|---|---|
| `users.role` gets a third value, `hours` | none, existing accounts keep their role |
| New tables `work_hours` and `work_hours_notes` | none |
| First start only: imports 200 rows from `hours-import.json` (the hand-filled sheet, 28/11 to 14/12) | runs only while `work_hours` is empty |
| First start only: creates the `HOURS_USER` account if it doesn't exist | none |

Tested on a database created by `main` at 369de24: every existing row of `users`, `operations` and `production_log` was identical before and after.

## Who sees what
- **umMo** (role `hours`): logs in on the normal login page and is sent to `hours.html`. The server answers 403 to every other API. Her login lasts 30 days.
- **Admin**: a «ساعات العمل» button in the menu opens the same page with all data, «تنزيل الشيت» (Excel in the original sheet's exact layout) and «رجوع للنظام».
- **Supervisors**: no access (403).
- Users page: new role chip «ساعات العمل بس».

## Steps (Hostinger)
1. Back up the database:
   ```bash
   mysqldump -u <db_user> -p --single-transaction binding_ops > ~/binding_ops-backup-$(date +%F).sql
   ```
2. Add to `/opt/enjaz/.env`:
   ```
   HOURS_USER=umMo
   HOURS_PASS=<her password>
   HOURS_NAME=أم محمد
   ```
3. Pull and restart:
   ```bash
   cd /opt/enjaz && git rev-parse --short HEAD   # note it for rollback
   git pull origin main
   pm2 restart enjaz && pm2 logs enjaz --lines 15
   ```
   Expect `✓ انضاف نوع حساب «ساعات العمل»`, `✓ انقلت 200 سطر من شيت الساعات القديم`, `✓ انعمل حساب ساعات العمل: umMo`.

## Rollback
Deactivate umMo on the Users page first (older code treats unknown roles as supervisor), then `git checkout <old commit> -- . && pm2 restart enjaz`. The new tables can stay.

## Team size and employee picker (عدد الافراد)
- The name box is replaced by «عدد الافراد» (default 1) and one dropdown per person. Names come only from the new `hours_workers` list, so a misspelled or accidental new name can't be saved. A team is still stored as `صفا عاطف+رؤى`, so the sheet, the Excel download and the performance tab work as before.
- New table `hours_workers` (additive). First start fills it with the 16 base names.
- Admin: «العاملات» link above the count adds a name or hides one. Hidden names leave old rows untouched.
- Deploy: `git pull origin main && pm2 restart enjaz`. Expect `✓ انعملت قائمة العاملات (16 اسم)`.
