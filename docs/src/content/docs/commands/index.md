---
title: Commands
description: Every triage command, argument and flag, generated from the CLI's help.
---

<!-- Generated from src/index.ts by `mise run docs:gen`. Do not edit by hand. -->

Each command has its own page with its help, as `triage <command> --help` prints it.

| Command | Alias |
| --- | --- |
| [`collect`](/commands/collect) | None |
| [`issues`](/commands/issues) | None |
| [`issue`](/commands/issue) | None |
| [`events`](/commands/events) | None |
| [`similar`](/commands/similar) | None |
| [`upload`](/commands/upload) | None |
| [`serve`](/commands/serve) | None |
| [`work`](/commands/work) | None |
| [`hosts`](/commands/hosts) | None |
| [`admins`](/commands/admins) | None |
| [`workers`](/commands/workers) | None |
| [`backups`](/commands/backups) | None |
| [`decide`](/commands/decide) | None |
| [`suggest`](/commands/suggest) | None |
| [`label`](/commands/label) | None |
| [`resolve`](/commands/resolve) | None |
| [`mute`](/commands/mute) | None |
| [`reopen`](/commands/reopen) | None |
| [`note`](/commands/note) | None |
| [`merge`](/commands/merge) | None |
| [`unmerge`](/commands/unmerge) | None |
| [`delete`](/commands/delete) | None |
| [`agreement`](/commands/agreement) | None |
| [`mcp`](/commands/mcp) | None |
| [`agent`](/commands/agent) | None |

## Global flags

```text
DESCRIPTION
  Capture crashes and errors from your machines, decide which are worth fixing, and suggest fixes

USAGE
  triage <subcommand> [flags]

GLOBAL FLAGS
  --help, -h                                                          Show help information
  --version, -v                                                       Show version information
  --wizard                                                            Start wizard mode for a command
  --completions <bash|zsh|fish|powershell|sh|pwsh>                    Print shell completion script (choices: bash, zsh, fish, powershell, sh, pwsh)
  --log-level <all|trace|debug|info|warn|warning|error|fatal|none>    Sets the minimum log level (choices: all, trace, debug, info, warn, warning, error, fatal, none)

SUBCOMMANDS
  collect      Collect crashes, failures and errors from this machine's journal since the last run
  issues       List issues, most recently seen first
  issue        Read one of the server's issues: its hosts, decisions, suggested fixes, notes, nearby issues and latest events
  events       Page through an issue's events, newest first
  similar      Find issues like one of the server's issues, with their suggested fixes and notes, resolved ones first
  upload       Send collected events to the server at $TRIAGE_SERVER, authenticating with $TRIAGE_TOKEN
  serve        Run the triage server over HTTP, which collects events from enrolled hosts. Use a reverse proxy or Cloudflare for HTTPS
  work         Decide on issues and suggest fixes for the server at $TRIAGE_SERVER, authenticating with $TRIAGE_WORKER_TOKEN, within the server's daily limits. Needs --decide, --suggest or both
  hosts        Manage the hosts that can send events
  admins       Manage the admins that can read issues and manage tokens
  workers      Manage the workers that can decide on issues and suggest fixes for this server
  backups      Back up the server's database while it runs, and download, remove or restore its backups
  decide       Ask a decision model whether the server's new issues are worth fixing, storing the answers without acting on them
  suggest      Ask a language model how to fix some of the server's issues, from their redacted events only, and store its suggestions
  label        Label one of the server's issues by hand, to measure decision models against
  resolve      Resolve issues once they're fixed. One that happens again opens as regressed, and is decided on again
  mute         Mute issues, so they're never decided on or suggested fixes for, however often they happen
  reopen       Reopen resolved or muted issues
  note         Add a note to one of the server's issues without changing its status
  merge        Merge issues that are the same problem into the one seen first. The others' IDs lead to it, and unmerge splits them apart again
  unmerge      Move a fingerprint's events out of a merged issue into an issue of their own, or back to their own issue when a rule brought them in, or list its fingerprints
  delete       Delete issues for good, or only some of an issue's events. It can't be undone. To hide noise that keeps happening, mute it instead
  agreement    Compare each decision model with the hand labels: how often it's sure enough to act on, and how often it's right when it is
  mcp          Serve MCP over stdio, so agents can find and read issues, their events and how similar issues were fixed, and resolve, mute, label or note on them
  agent        The Code Mode tools the OpenCode plugin registers, from the MCP server's issue tools
```
