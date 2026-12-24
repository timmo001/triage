---
title: triage serve
description: Arguments and flags for every triage serve command.
sidebar:
  label: serve
---

<!-- Generated from src/index.ts by `mise run docs:gen`. Do not edit by hand. -->

Every `triage serve` command and its help, as `--help` prints it. Each also accepts the [global flags](/commands#global-flags).

## `triage serve`

```text
DESCRIPTION
  Run the triage server over HTTP, which collects events from enrolled hosts. Use a reverse proxy or Cloudflare for HTTPS

USAGE
  triage serve [flags]

FLAGS
  --hostname string            The address to listen on (default: "127.0.0.1")
  --port, -p integer           The port to listen on (default: 7171)
  --trust-proxy                Trust X-Forwarded-Host and X-Forwarded-For from a reverse proxy; only when the proxy is the sole way in
  --ingress-port integer       A second port for Home Assistant ingress, which only answers --ingress-from, and --ingress-mcp-from on /mcp, and needs no admin token
  --ingress-from string        The only address the ingress port answers, Home Assistant's Supervisor (default: "172.30.32.2")
  --ingress-mcp-from string    The address Home Assistant Core reaches the ingress port from, which may use /mcp there without a token (default: "172.30.32.1")
  --hide-sidebar               Hide Home Assistant's sidebar and header around the web UI on the ingress port, with a button in the UI's header to show the sidebar. Off unless set
  --decide-daily integer       The most issues each decision model may decide on in any 24 hours, here with --decide or by workers (default: 100)
  --suggest-daily integer      The most suggestions each language model may make in any 24 hours, here with --suggest or by workers (default: 5)
  --event-days integer         How many days the server keeps events for. Older ones expire every day, except the latest 5 of each issue's for each fingerprint, and still count towards their issues. 0 keeps every event (default: 90)
  --language string            The web UI's language: de, en, es, fr, it, ja, nl, pl, pt-BR, zh-Hans (default: "en")
  --collect-core               Collect Home Assistant Core's errors and warnings from the host journal, as the host home-assistant, in a Home Assistant app with journald. Off unless set
  --collect-supervisor         Collect the Home Assistant Supervisor's errors and warnings from the host journal, as the host home-assistant, in a Home Assistant app with journald. Off unless set
  --collect-host               Collect the Home Assistant host's own crashes, failed units, out-of-memory kills and errors from its journal, as the host home-assistant, in a Home Assistant app with journald. Containers' output is left out. Off unless set
  --collect-plugins            Collect the Home Assistant Supervisor plugins' errors and warnings, such as DNS and audio, from the host journal, as the host home-assistant, in a Home Assistant app with journald. Only lines with a level are read. Off unless set
  --collect-apps               Collect Home Assistant apps' errors and warnings from the host journal, as the host home-assistant, in a Home Assistant app with journald. Only lines with a level are read, and this app's own are left out. Off unless set
  --server-url string          Don't run a server here: only collect Home Assistant's errors, as the --collect flags say, and send them to the triage server at this URL with --host-token, keeping them while it can't be reached. For a Home Assistant app whose server runs elsewhere
  --host-token string          The host token to send Home Assistant's errors with, from triage hosts add home-assistant on that server. Needs --server-url
  --server-internal            Also send the values behind redaction tokens to --server-url, only if it's on this machine's own network, so its web UI can show them. Off unless set
  --decide                     Ask a decision model about new issues every few minutes, keeping the answers without acting on them. Off unless set
  --provider choice            Decide through any TypeSafe System One API, such as Ollaya or Ollama locally, or with Clef on Cloudflare using $CLOUDFLARE_ACCOUNT_ID and $CLOUDFLARE_API_TOKEN (choices: typesafe, cloudflare) (default: "typesafe")
  --url string                 The System One API: Ollaya by default, Ollama at http://127.0.0.1:11434/v1, or a hosted one with $TRIAGE_DECISION_API_KEY (default: "http://127.0.0.1:11435/v1")
  --model, -m string           The decision model: laya by default through System One, clef-flash with Cloudflare
  --decision-internal          Show the decision model the values behind redaction tokens this machine keeps, such as device names, when --url is on this machine or its own network. Never for Cloudflare or any other address. Off unless set
  --suggest                    Ask a language model every 15 minutes how to fix issues the decision model clearly rates worth fixing, keeping its suggestions. Off unless set
  --llm-provider choice        Any OpenAI-compatible or Anthropic-compatible API at --llm-url, or Workers AI with $CLOUDFLARE_ACCOUNT_ID and $CLOUDFLARE_API_TOKEN (choices: openai, anthropic, cloudflare) (default: "openai")
  --llm-url string             The API, such as https://openrouter.ai/api/v1 or https://opencode.ai/zen/v1, with $TRIAGE_LLM_API_KEY when it needs one. Defaults to OpenAI's or Anthropic's own
  --llm-model string           The language model, such as @cf/zai-org/glm-4.7-flash on Workers AI
  --llm-internal               Show the language model the values behind redaction tokens this machine keeps, such as device names, when its API is on this machine or its own network. Never for Cloudflare, or OpenAI's or Anthropic's own. Off unless set
```
