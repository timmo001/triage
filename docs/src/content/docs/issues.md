---
title: Issues
description: How events become issues, the states an issue goes through, and how decision models are measured.
---

Triage groups events into issues by what went wrong, not when:

- Crashes group by executable and signal, plus their top stack frames when there are any.
- Failed units group by unit and how they failed. Transient scopes, `systemd-run` units, session scopes and units with numbered instances each group as one.
- Out-of-memory kills group by the process that was killed.
- Errors group by the program that logged them and the message, with its numbers, paths, IDs and addresses taken out.

An issue on two hosts is one issue, with events from both, and its page shows how often it happened on each.

```bash
triage issues            # this host's issues
triage issues --server   # the server's
```

`--server` lists the issues of the server at `TRIAGE_SERVER`, as the admin in `TRIAGE_ADMIN_TOKEN`, or the server database on this machine when `TRIAGE_SERVER` isn't set.

## States

| State     | Means                                                              |
| --------- | ------------------------------------------------------------------ |
| New       | First seen in the last 24 hours                                    |
| Ongoing   | Seen before that, and still happening in the last 72 hours         |
| Quiet     | Still open, but nothing in the last 72 hours                       |
| Regressed | Happened again after it was resolved, in the last 72 hours         |
| Resolved  | Fixed, as far as you know                                          |
| Muted     | Hidden from decision and language models, however often it happens |

The 24 and 72 hours are the defaults. Change them with [`TRIAGE_NEW_HOURS` and `TRIAGE_QUIET_HOURS`](/configuration#server).

```bash
triage resolve <issue>...
triage mute <issue>...
triage reopen <issue>...
triage note <issue> <text>
```

An event later than an issue's resolution reopens it as regressed, and decision models look at it again. A quiet issue that happens again goes back to ongoing; nothing is resolved for you. Add `--server <url>`, or set `TRIAGE_SERVER`, to change a remote server's issues as the admin in `TRIAGE_ADMIN_TOKEN`.

## Notes

Say why with `--note` (or `-m`) when you resolve, mute or reopen an issue, such as what fixed it, the version with the fix and the hosts it's on. `triage note` adds a note without changing the status. Notes take Markdown and are redacted like events before they're stored or sent.

```bash
triage resolve <issue> --note "Fixed in 1.4.2, updated on every host"
```

Each issue keeps its notes with every status change, who made it and when, and when it regressed and on which host. When a resolved issue comes back, they show whether that host has the fix or whether it's a different case. The issue page, `get_issue` and `find_similar_issues` all show them, newest first.

## Merging

Log errors are grouped by the program and its message, with the parts that change, such as numbers, paths, dates and times, replaced. A JSON log line is grouped, and titled, by its logger, message and error, not the rest, such as a request's headers. The builds of Home Assistant's frontend count as one program.

Grouping can't catch everything: the same crash with different top frames, or the same error worded a little differently, ends up as two issues. Merge them into one:

```bash
triage merge <issue> <issue>...
triage unmerge <issue>                  # list its fingerprints
triage unmerge <issue> <fingerprint>    # move one back out
```

The issue seen first is kept, then the one with more events, then the lower ID. It takes the kind and title of the cause, so a crash wins over the unit failure it caused. It's muted if any of the issues was, open if any was and resolved otherwise, and keeps the latest decision, suggestion and label. The others' IDs and links lead to it, and new events for any of them join it.

Each issue it took in shows as a fingerprint, the key that groups an issue's events. Unmerging one moves its events back out into an issue of their own, with the same status but no decisions, label or suggestions, so they're decided on afresh. Both issues get a note saying what happened.

### Merging by rule

Some events belong together whenever they happen, so triage joins them as they arrive, without a merge. Each fingerprint a rule brought in shows on the issue with the rule that did it:

- **Unit failure it caused.** A `core-dump` unit failure joins the crash behind it, and an `oom-kill` one the OOM kill, when they're for the same unit on the same host within 10 seconds, whichever arrives first.
- **systemd error about the unit.** systemd's own errors about that unit within 10 seconds follow the unit failure, wherever it ended up.
- **Same log burst.** Log errors from the same program on the same host, each within 2 seconds of the one before, such as a firmware error dump with one line per register, join the issue of the burst's first line. The kernel logs for every driver, so its errors are also grouped by the message's first word. Only new fingerprints join a burst; a fingerprint with an issue already stays where it is.

Unmerge works on these too. Unmerging a fingerprint a rule joined sends its events back to the issue that owns the fingerprint, and the rule doesn't join them to that issue again. When the server's database is first updated to these rules, it also merges stored issues whose every event falls in the bursts another issue's first line opens, and notes it on the issue that's kept.

### Merge suggestions

The server also looks for open issues that may be the same problem, 30 seconds after it starts and every 5 minutes after that. It only suggests them: nothing is merged until you merge it. The rules are plain ones, with no model, and can be wrong:

- **Crashes** of the same program with the same signal, with a frame in common or happening together.
- **A crash and its error**, the one the program logs as it crashes.
- **A unit that gave up restarting**, and the failure behind it.
- **The same error**, one cut short, or both ending in the same exception.
- **The same words**, with other punctuation or numbers.

An issue shows up to 5, under **Possibly the same as** on its page, in `triage issue` and in `get_issue`. On the page, **Merge** merges the two and takes you to the one kept, and **Dismiss** keeps them apart, with **Undo** there until you leave. A dismissed pair isn't suggested again, even after either is merged into another issue, and unmerging two issues counts as dismissing them.

To find the issues with a suggestion, turn on **Only possible duplicates** in Filters.

## Deleting

Delete what shouldn't be kept, such as test events, a host enrolled by mistake, or events stored before a redaction fix that still hold something personal. To hide noise that keeps happening, [mute](#states) it instead. Only an admin can delete, and it can't be undone.

```bash
triage delete <issue>...                            # whole issues
triage delete <issue> --host <host>                 # an issue's events from a host
triage delete <issue> --host <host> --event <id>    # one event, its ID from triage events
```

The issue page has the same three as buttons, and ticked issues can be deleted from the list. Each asks first. Agents have [tools for it](/agents) too, and don't ask unless you [set that up](/agents#approval).

Deleting an issue takes its events, fingerprints, decisions, suggested fixes, notes and label, and everything merged into it. Its links stop working. [Warnings](#in-a-browser) from its program go once no other issue has that program. If the same thing happens again, it starts a new issue.

Deleting events works the issue's count, first and last seen and hosts out again. A suggested fix based on a deleted event goes with it, and one still being written isn't saved, but notes stay. An issue left with no events is deleted. Once none of an error's events are left, it also leaves any issue it was merged into, so it starts a new one if it happens again. [Expired events](/setup/server#old-events) count as events, so deleting a host's events takes its expired counts too. If only expired counts are left, the issue keeps its title, which may quote a deleted event: delete the whole issue to be rid of it.

An old link to an issue that was merged into another is refused rather than followed, so delete from the issue it joined.

Deleting can't reach everything:

- [Kept backups](/setup/server#backups), `server.db.before-restore` and disk snapshots still hold what was there.
- Each machine keeps its own copy and journal. A machine pointed at a different server address sends its whole history again.
- Anything already sent to a model provider stays with them.

## In a browser

The server has a web page at its own URL, such as `http://localhost:7171/`. It lists the server's issues with the hosts each happened on, loading more as you scroll. Search their titles, sort them by when they were last or first seen, how likely the latest decision says they're worth fixing, how many events they have or their title, and group them by state, kind or label. Groups collapse, and the page remembers which ones you collapsed. [Try it on made-up data](/demo).

**Filters** opens a panel with lists of states, hosts, kinds and labels, with how many issues each has. States start with regressed, new and ongoing ticked, so quiet, resolved and muted issues stay out of the way; everything else starts ticked. Untick what you don't want to see, and each list's clear button goes back to how it started. The page remembers these choices in the browser.

Tick issues, or a whole group, to resolve, mute, reopen or label them together, or tick two or more to [merge](#merging) them. To go through issues that have stopped happening, tick only **Quiet** in Filters and resolve or mute the ones you're done with. Each issue's page shows how often it happened on each host, its 20 latest events with where each came from, what each decision model made of it and which worker asked, any suggested fixes, the warnings its program logged most often on those hosts, other issues that happened on the same hosts within a minute of its latest events, its notes, and buttons to resolve, mute, reopen or unmute it with an optional note, or to add a note on its own. A merged issue's page lists its fingerprints, each with an **Unmerge** button, and a tag saying which rule joined it, if one did. An issue with [merge suggestions](#merge-suggestions) lists them too.

**Delete**, beside ticked issues, and **Delete issue**, on an issue's page, [delete](#deleting) issues for good. The page also has a delete button on each host and each event. Each asks first, and says when backups are kept.

When something you press doesn't work, the page says what failed and why beside it, and keeps your note or your ticked issues so you can try again. If only some of the ticked issues went through, it says how many, and leaves the rest ticked.

Sign in with an [admin token](/setup/server#tokens). It's kept in that browser until you sign out. In the [Home Assistant app](/setup/server#home-assistant), open **Triage** in Home Assistant's sidebar instead, with no token needed.

## Decisions

A decision model answers three questions about each new or regressed issue: whether it's worth fixing, how severe it is and what likely caused it, each with probabilities. The answers are only stored for now, to compare models before they drive anything.

```bash
triage decide            # decide on the server's new issues now
```

## Labels and agreement

Label issues by hand to measure decision models against your own judgement, with the **Worth fixing** and **Noise** buttons on an issue's page or from the command line:

```bash
triage label <issue> worth
triage label <issue> noise
triage agreement
```

`agreement` shows, for each model, how many labelled issues it was sure about (worth at least 0.8 or at most 0.2), and how often it was right when it was.

`label` and `agreement` work on a remote server the same way as `resolve`, with `--server <url>` or `TRIAGE_SERVER` and an admin token. `decide` and `suggest` do too, as a [worker](/setup/workers) with `TRIAGE_WORKER_TOKEN`, so their answers count towards the server's daily limits.

## Suggestions

```bash
triage suggest <issue>...
```

asks a language model how to fix issues, and stores its answers. It sends the same trimmed, redacted description decision models get, plus the unit or, for Home Assistant Core's errors, the integration, the lines logged before it failed and the 5 warnings its program logged most often, and caps each response at 4,096 tokens, thinking included. Each suggestion records the events it was based on.
