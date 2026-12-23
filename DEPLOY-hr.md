# Deploying HR and the monthly leaderboard

No new npm packages and no `.env` changes. Existing tables are not altered.

## Database
Four new tables, created on first start: `hr_employees`, `hr_decisions`, `hr_holidays`, `hr_settings`.
Attendance follow-up starts on the day of the first start. Change it at the bottom of the «الموظفين» tab.

## Steps
1. Back up the database, then `git pull origin main && pm2 restart enjaz`.
2. Open «الموارد البشرية» → «الموظفين» → «استيراد Excel» and choose the employee file. Check the name matches in the preview, then save.
   The file holds real names, so keep it out of this repository.
3. On the Users page, create the HR account: «صفحات محددة بس» with «الموارد البشرية» ticked.

## How it is calculated
- Only finished days that have at least one row in ساعات العمل are checked, against each employee's own schedule.
- Late: first start more than 10 minutes after the schedule starts. The time counts from the schedule start, not from 8:10.
- Early: last end before the schedule ends (no grace). Absent: no rows that day, counted as the schedule minus 50 minutes of breaks (no breaks taken off days under 6 hours).
- An employee is followed from her first recorded day, so names never used in ساعات العمل are not flagged.
- Denied time is added to that employee's hours only. Co-workers and the daily average do not change. Pending and approved time does not count.
- Reward limits (الإعدادات page, admin only): an employee whose denied late days or denied absent days in the month reach the limit is left out of the ranking and gets no slip. Empty means no limit.
- Leaderboard score: output ÷ what the average of the same work orders on the same days would give in the same hours. Ranked only with attendance on at least half of the recorded working days.

## Rollback
Check out the previous commit and restart. The new tables can stay.
