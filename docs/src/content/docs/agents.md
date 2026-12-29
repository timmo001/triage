---
title: Agents
description: Let an agent find issues, read them and every event in them, see how similar ones were fixed, and resolve, mute, label or delete them, through triage's MCP server.
---

Triage serves [MCP](https://modelcontextprotocol.io), so an agent can find and read issues and their events, then resolve, mute or label them. Give it an issue ID or paste a link to the issue's page, and it reads the rest itself, or let it search for one. The issue page's **Copy for agent** button copies the link with a line telling the agent which tools to use.

The tools see what the web UI does: redacted events, the names hosts were enrolled with, decisions and suggested fixes. They can change what the web UI's buttons change, and nothing else.

| Tool | Does |
| --- | --- |
| `list_issues` | Issues, the latest seen first, filtered by title, state, kind, host or label like the web UI's list, and sorted the same ways. Pass `nextOffset` back until it's missing to page through them |
| `get_issue` | The issue, the hosts it happened on, decisions, suggested fixes, [notes](/issues#notes), its fingerprints, its [merge suggestions](/issues#merge-suggestions) and its latest 20 events |
| `get_issue_events` | A page of its events, newest first, up to 500 at a time. Pass `nextOffset` back until it's missing to read them all |
| `find_similar_issues` | Issues like it, with the fixes suggested for each and their notes, resolved ones first |
| `set_issue_status` | Resolves, mutes or reopens the issue, with an optional note on why |
| `add_issue_note` | Adds a note to the issue without changing its status |
| `label_issue` | Labels the issue worth fixing or noise |
| `merge_issues` | [Merges](/issues#merging) issues that are the same problem into the one seen first |
| `delete_issue` | [Deletes](/issues#deleting) an issue for good, with everything kept about it |
| `delete_issue_events` | Deletes one of an issue's events, or all of them from a host, for good |

The two delete tools aren't served to [Home Assistant](#home-assistant).

`find_similar_issues` counts an issue as similar when it's a crash of the same program with the same signal, the same unit failing in any way, another error from the same program, or another OOM kill.

The server's instructions stay short, since agents read them in every session: how to find issues, to resolve one once it's fixed on every host, with a note on what fixed it and where, and when to merge or delete them. The [skill](#skill) carries the full steps for closing issues after a fix.

## Skill

An agent fixing a failing unit, a crash or an error in another repository doesn't know triage has already collected it, so it never looks. The `triage-resolve` [Agent Skill](https://agentskills.io) tells it to: once the fix is in place, it finds the matching issues by unit, program or logger on the hosts involved, checks the fix reached each host, resolves them with a note on the commit or version and the hosts, and tells you which it resolved. If it can't reach a host, it leaves the issue open with a note saying which one is left. It needs the MCP server.

Install it with the [Skills CLI](https://skills.sh):

```bash
npx skills add timmo001/triage --skill triage-resolve
```

Or in Claude Code:

```text
/plugin install triage --marketplace timmo001/triage
```

The release tarballs also carry the skill beside the binary, in `skills/triage-resolve`, so it always matches the version you installed. With [mise](https://mise.jdx.dev), point your agent at the `skills` folder in `mise where github:timmo001/triage`.

## Approval

Nothing in triage's tools, instructions or skill tells an agent to ask you first, so it resolves, mutes, merges and deletes issues by itself. They do tell it to take care:

- **Merging**: a [merge suggestion](/issues#merge-suggestions) can be wrong, and a wrong merge mixes the issues' events and statuses, so an agent reads them all first. You can [split them again](/issues#merging).
- **Deleting**: nothing brings back what's deleted, so it's only for what shouldn't be kept, such as test events or something personal. Noise is muted instead.

To be asked anyway, set it up in your agent. `merge_issues` and the two delete tools are marked destructive, so MCP clients that check for that ask you to approve them. For the OpenCode plugin, [add a permission rule](#opencode-plugin).

## OpenCode plugin

The OpenCode plugin in `opencode-plugin/` gives OpenCode the same tools as a `triage` Code Mode namespace, so an agent can chain them in one script. Load it from the repository:

```json
{
  "plugins": ["github:timmo001/triage#main::path:opencode-plugin"]
}
```

It reads the tools from `triage agent tools --json` and runs each with `triage agent call`, on the server at `TRIAGE_SERVER` as the admin in `TRIAGE_ADMIN_TOKEN`, so they always match the `triage` on your `PATH`, and notes are redacted on your machine before they're sent. It leaves the namespace out when either isn't set.

OpenCode runs the tools without asking, unless your permission rules say otherwise. To be asked before the ones that change something, add a rule to your OpenCode config:

```json
{
  "permissions": [
    { "action": "triage.write *", "resource": "*", "effect": "ask" }
  ]
}
```

"Always allow" on `set_issue_status`, `add_issue_note` or `label_issue` then covers one issue. On `merge_issues`, `delete_issue` or `delete_issue_events` it covers every use of that tool.

## Over stdio

`triage mcp` serves the tools to an agent that starts it. It reads the server at `TRIAGE_SERVER` as the admin in `TRIAGE_ADMIN_TOKEN`, or the server database on this machine when `TRIAGE_SERVER` isn't set. For OpenCode:

```json
{
  "mcp": {
    "triage": {
      "type": "local",
      "command": ["triage", "mcp"],
      "environment": {
        "TRIAGE_SERVER": "https://triage.example.com",
        "TRIAGE_ADMIN_TOKEN": "{env:TRIAGE_ADMIN_TOKEN}"
      }
    }
  }
}
```

## Over HTTP

The server also serves the tools at `/mcp`, over Streamable HTTP, to anything with an admin token:

```json
{
  "mcp": {
    "triage": {
      "type": "remote",
      "url": "https://triage.example.com/mcp",
      "headers": { "Authorization": "Bearer {env:TRIAGE_ADMIN_TOKEN}" }
    }
  }
}
```

## Home Assistant

The [Home Assistant app](/setup/server#home-assistant) announces its MCP server to Home Assistant, which offers to add it under **Settings > Devices & services**. Once it's added, turn on its tools for your conversation agent, and Assist can read, resolve, mute and label issues too.

Home Assistant reaches it on the app's ingress port, which lets Home Assistant Core use `/mcp` without a token. Its conversation agents have no approval step to turn on, so the delete tools aren't among them. If Home Assistant can't connect, the app's log says which address it refused: set `TRIAGE_INGRESS_MCP_FROM` to it.
