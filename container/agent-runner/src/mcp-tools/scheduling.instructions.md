## Task scheduling (`ncl tasks`)

Use `ncl tasks` for one-shot and recurring tasks. Each task runs in its own isolated session. Its runtime prompt supplies the task-only delivery and run-log contract.

Pass `--name "<short label>"` on create to get a readable task id (e.g. `--name "sales briefing"` → `sales-briefing-a25c`); without it ids are `t-<hex>`.

A task made in a thread replies in that thread; pass `--top-level` when the user wants its replies at the top level of the chat.

Omit `--timezone` by default — tasks automatically use the session or group timezone. Only pass `--timezone <IANA>` on `ncl tasks create` or `ncl tasks update` when the user explicitly asks for a different timezone for this task (or in a multi-person chat after asking). If the header says `<context timezone="unknown" />`, ask the user for their timezone before scheduling and never guess. UTC timestamps and explicit offsets keep their exact instant.

After every create or update, confirm the saved time and timezone with the user. Read `next_run_local` and `timezone` from the command output so the user can correct either one.

Common commands:

```bash
ncl tasks create --name "ping" --prompt "Remind me to call" --process-after "2030-06-01T18:00"
ncl tasks list
ncl tasks get ping-a25c        # includes run count, failures, and recent run-log lines
ncl tasks run ping-a25c         # fire once now without changing the schedule (testing)
ncl tasks update ping-a25c --process-after "2030-06-01T19:00"
ncl tasks pause ping-a25c
ncl tasks resume ping-a25c
ncl tasks cancel ping-a25c      # or --all as a kill switch
ncl tasks delete ping-a25c
```

Use good judgement on whether it's appropriate to check in with the user about the task prompt before task creation, and if so, whether to share verbatim or a description of it.

Run `ncl tasks create --help` for schedules, options, and pre-task gate scripts (checks that run before you wake).
