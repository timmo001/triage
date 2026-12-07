The server now deletes old events, so its database stops growing, while every issue keeps counting them.

## Server

- Events older than 90 days expire once a day, starting 5 minutes after the server starts. The latest 5 of each issue's events for each fingerprint stay, and so do the events a suggested fix was based on.
- Expired events still count: each issue keeps its count, first and last seen and hosts, and each fingerprint its count, so merging and unmerging still add up. Issues, decisions, labels, notes and suggestions are never deleted.
- Change how long with `--event-days` or `TRIAGE_EVENT_DAYS`, and set it to `0` to keep every event.
- The first time any expire, the server switches its database to incremental auto-vacuum. That rewrites it once, so it briefly needs free space about the size of the database. After that it gives the freed space back to the disk after each daily run.

See [Old events](https://triage.timmo.dev/setup/server#old-events).

## Home Assistant app

- **event_days** sets how long the server keeps events, 90 unless you change it, so the database doesn't fill a small board's storage.

## Web UI

- Below an issue's last stored event, the issue page says how many older events expired.

## API, CLI and MCP

- `IssueDetail` and `IssueEvents` in `@timmo001/effect-triage` have `expired`, how many of the issue's events expired. `IssueEvents.total` now counts only the events still stored. Older servers don't send `expired`, so it reads as `0`.
- `triage events` and the `get_issue_events` MCP tool say how many expired too.

## Dependencies

- Effect 4.2.1, and the usual tool and library updates.

**Full Changelog**: https://github.com/timmo001/triage/compare/0.27.0...0.28.0
