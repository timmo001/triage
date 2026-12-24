Containers' info and warning lines no longer become issues, Triage suggests issues that may be the same problem, and you can delete what shouldn't be kept.

### Highlights

- **New:** Suggestions for issues that may be the same problem
- **New:** Delete issues, a host's events or a single event
- **Fixed:** Containers' info and warning lines no longer become issues
- **Changed:** JSON log errors group by what they say
- **New:** A read-only demo to try in the browser

### Container logs are read by their own level

Docker and Podman log everything a container writes to stderr as an error, so an ordinary info or warning line from a container became an issue. Triage now reads the level in the line itself. Info lines aren't collected, warnings are counted as warnings, and errors, or lines with no level, become issues as before. A warning's traceback goes with it.

The server also leaves out these lines from hosts still on an older version, but it can miss a traceback sent separately from its warning, so update your hosts too.

### Updating tidies up the issues you have

The first time the server starts on this version, it goes through the log errors it has stored:

- Open issues made only of containers' info and warning lines are resolved, with a note saying why. Muted issues, ones labelled worth fixing and ones with a note you wrote are left alone.
- Issues that turn out to be the same error are merged, and their old links still work.

The server is down while this runs: about a minute for a 3 GB database. [Make a backup](https://triage.timmo.dev/setup/server#backups) first if you may want to go back.

### Merge suggestions

An issue's page can now show **Possibly the same as**: up to 5 other open issues that may be the same problem, each with the reason. Merge them or dismiss them in one press. Nothing is merged until you do it, and a dismissed pair isn't suggested again.

The suggestions come from plain rules, not a model, and can be wrong. They cover crashes that share a frame or happen together, a crash and the error logged with it, a unit that gave up restarting and the failure behind it, and errors with nearly the same wording. To find every issue with one, turn on **Only possible duplicates** in Filters.

See [Merge suggestions](https://triage.timmo.dev/issues#merge-suggestions). Part of [#49](https://github.com/timmo001/triage/issues/49).

### Deleting issues and events

Delete whole issues, an issue's events from one host, or a single event, such as test events or something personal stored before a redaction fix. It's on an issue's page and in the list, in `triage delete`, and in the agent tools, which ask you every time.

Only an admin can delete, and it can't be undone. Backups you've kept still hold what was there. To hide noise that keeps happening, mute it instead.

See [Deleting](https://triage.timmo.dev/issues#deleting). Closes [#66](https://github.com/timmo001/triage/issues/66).

### Other changes

- **Server**: JSON log lines are grouped and titled by their logger, message and error, not the rest, such as a request's headers. Dates and times no longer split the same error into several issues, and errors from different builds of Home Assistant's frontend count as one program. Similar issues now covers crashes with no stack frames.
- **Web UI**: An issue's decisions table no longer makes the page too wide on phones, and the UI keeps working when the browser blocks storage.
- **CLI**: `triage suggest` says why when an issue has only expired events left. `--help` shows each flag's default.
- **MCP server**: `get_issue` includes merge suggestions, and there are new tools to delete issues and events.
- **Libraries**: `@timmo001/effect-triage` and `@timmo001/effect-triage-client` have the endpoints for deleting, and for dismissing a merge suggestion and taking that back. `IssueReview` has `mergeSuggestions`, and `IssueFilters` has `suggested`.
- **Docs**: [Try the web UI](https://triage.timmo.dev/demo) on made-up data.

**Full Changelog**: https://github.com/timmo001/triage/compare/0.29.0...0.30.0
