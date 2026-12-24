---
title: triage decide
description: Arguments and flags for every triage decide command.
sidebar:
  label: decide
---

<!-- Generated from src/index.ts by `mise run docs:gen`. Do not edit by hand. -->

Every `triage decide` command and its help, as `--help` prints it. Each also accepts the [global flags](/commands#global-flags).

## `triage decide`

```text
DESCRIPTION
  Ask a decision model whether the server's new issues are worth fixing, storing the answers without acting on them

USAGE
  triage decide [flags]

FLAGS
  --provider choice      Decide through any TypeSafe System One API, such as Ollaya or Ollama locally, or with Clef on Cloudflare using $CLOUDFLARE_ACCOUNT_ID and $CLOUDFLARE_API_TOKEN (choices: typesafe, cloudflare) (default: "typesafe")
  --url string           The System One API: Ollaya by default, Ollama at http://127.0.0.1:11434/v1, or a hosted one with $TRIAGE_DECISION_API_KEY (default: "http://127.0.0.1:11435/v1")
  --model, -m string     The decision model: laya by default through System One, clef-flash with Cloudflare
  --decision-internal    Show the decision model the values behind redaction tokens this machine keeps, such as device names, when --url is on this machine or its own network. Never for Cloudflare or any other address. Off unless set
  --limit, -n integer    The most issues to decide on (default: 20)
  --json                 Print JSON
  --server string        Decide for the server at this URL, or $TRIAGE_SERVER, as the worker in $TRIAGE_WORKER_TOKEN, instead of the server database on this machine
```
