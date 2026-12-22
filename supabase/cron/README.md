# Database schedules

`audit-events.sql` is the only schedule left in the database. It schedules
`call public.audit_event_run(50)` every minute with pg_cron under the job name
`htp-audit-events`. The migration `20261214000000_audit_event_runner.sql`
creates no schedule itself; see
[`docs/contracts/audit-notifications-v1.md`](../../docs/contracts/audit-notifications-v1.md).

The file uses `cron.schedule`, which works where pg_cron is installed in the
application database. The tests (`supabase/tests/audit-event-runner.test.mjs`,
`scripts/audit-event-runner-pg17/run.sh`) apply it that way.

The production database is a managed PostgreSQL service that allows pg_cron
only in its maintenance database. There the same job is created from the
maintenance database with `cron.schedule_in_database`, naming the application
database as the target:

```sql
select cron.schedule_in_database(
  'htp-audit-events', '* * * * *',
  $cron$call public.audit_event_run(50);$cron$,
  '<application database>');
```

To remove the job in production, unschedule it from the maintenance database
as well.

## Removed files

`google-sync.sql`, `bing-sync.sql` and `form-notifications.sql` were removed.
They called the background functions through pg_net with secrets from the
vault, and the managed service offers neither. The scheduler container
(`supabase/functions/_platform/scheduler.ts`) replaced them: every minute it
calls `google-sync`, `bing-sync` and `form-notifications` with the
`x-htp-sync-secret` header.
