---
title: triage delete
description: Arguments and flags for every triage delete command.
sidebar:
  label: delete
---

<!-- Generated from src/index.ts by `mise run docs:gen`. Do not edit by hand. -->

Every `triage delete` command and its help, as `--help` prints it. Each also accepts the [global flags](/commands#global-flags).

## `triage delete`

```text
DESCRIPTION
  Delete issues for good, or only some of an issue's events. It can't be undone. To hide noise that keeps happening, mute it instead

USAGE
  triage delete [flags] <issue...>

ARGUMENTS
  issue... string    The IDs of the issues, or links to their pages. The ID of one merged into another is refused

FLAGS
  --host string      Delete only the issues' events from this host, the expired ones too
  --event string     Delete only the event with this ID, from triage events. Needs --host and one issue
  --server string    Delete from the server at this URL, or $TRIAGE_SERVER, as the admin in $TRIAGE_ADMIN_TOKEN, instead of the server database on this machine
```
