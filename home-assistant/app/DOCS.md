# Triage

Runs the triage server, which collects crashes and errors from your machines and groups them into issues. The models that decide which issues are worth fixing, and suggest fixes, run on another machine as a worker, so nothing heavy runs on Home Assistant.

The full documentation is at [triage.timmo.dev](https://triage.timmo.dev), including [this app](https://triage.timmo.dev/setup/server#home-assistant), [installing triage](https://triage.timmo.dev/install) on your other machines and [every setting](https://triage.timmo.dev/configuration).

## Setting up

1. Set **server_admin_token** to a long random value, at least 32 characters, such as from `openssl rand -base64 32`, and start the app.
2. From a machine with [`triage` installed](https://triage.timmo.dev/install), add each machine to collect from, and a worker for the machine with the models:

   ```sh
   export TRIAGE_ADMIN_TOKEN=<the same value>
   triage hosts add laptop --server http://homeassistant.local:7171
   triage workers add desktop --server http://homeassistant.local:7171
   ```

3. Put the server's URL and each printed token in `~/.config/triage/agent.env` or `worker.env` on that machine, as the docs for [hosts](https://triage.timmo.dev/setup/hosts) and [workers](https://triage.timmo.dev/setup/workers) describe.

Open **Triage** in the sidebar to browse issues and resolve or mute them. It's for Home Assistant's admins, and needs no admin token.

The page takes the whole screen: Home Assistant hides its sidebar while it's open. Select the menu button at the start of the page's header to show the sidebar again. On a phone, Home Assistant keeps its own header, with its menu button. To keep the sidebar, turn off **hide_sidebar**.

The server speaks plain HTTP on port 7171, so tokens are only as private as your network. To reach it from outside, put it behind a reverse proxy or a Cloudflare tunnel for HTTPS, and turn on **trust_proxy** only if that's the only way in.

## With a server elsewhere

When the triage server runs on another machine, the app can just collect Home Assistant's errors and send them there, the way the agent does on a Linux host:

1. On that server, add a host token named `home-assistant`, so the errors keep the host they had before:

   ```sh
   triage hosts add home-assistant --server http://192.168.1.20:7171
   ```

2. Set **server_url** to the server's URL and **host_token** to the printed token, and restart the app.

The app then runs no server of its own: port 7171 only answers the watchdog's health check, and **Triage** in the sidebar says where the errors go, with a link. Open the issues on that server instead, and add its MCP server to Home Assistant by hand if you want Assist to use it. The **collect_** options still choose what's collected, and the server's options, such as **decide_daily**, do nothing here.

Errors wait in the app's data until the server has them, so nothing is lost while it's down. The first start reads the whole host journal again, and the server skips the errors it already has. Turn on **server_internal** to send the values behind redaction tokens too, so the server's web UI can show them, as it does here. That only works for a server on this network, such as at a `192.168` address.

## Assist

The app announces its [MCP server](https://triage.timmo.dev/agents) to Home Assistant, which offers to add it under **Settings > Devices & services**. Add it, then turn on its tools for your conversation agent, and Assist can read issues and their events, and resolve, mute or label them.

## Options

These match the server's [settings](https://triage.timmo.dev/configuration#server) of the same name.

- **server_admin_token**: an admin token the server always accepts, for managing hosts, workers and admins with `--server`. It isn't stored or listed. Leave it empty once you've added an admin of your own with `triage admins add`.
- **trust_proxy**: trust `X-Forwarded-Host` and `X-Forwarded-For` from a reverse proxy.
- **decide_daily**: the most issues each decision model may decide on in any 24 hours, across all workers.
- **suggest_daily**: the most fixes each language model may suggest in any 24 hours, across all workers.
- **new_hours**: how long an issue stays new after it's first seen.
- **quiet_hours**: how long an issue goes without events before it's quiet, and how long it stays regressed.
- **event_days**: how many days the server keeps events, 90 unless you change it. Older ones are deleted every day, except the latest 5 of each issue's for each fingerprint, and still count towards their issues. 0 keeps every event. This keeps the database from filling a small board's storage.
- **language**: the web UI's language, English unless you pick another. See [Languages](https://triage.timmo.dev/languages).
- **hide_sidebar**: gives the web UI the whole screen, without Home Assistant's sidebar and header around it. The menu button at the start of the page's header shows the sidebar over the page when you need it. On a phone, Home Assistant keeps its own header and menu. On unless you turn it off.
- **collect_core**: collect Home Assistant Core's own errors and warnings, with their tracebacks, as the host `home-assistant`. On unless you turn it off. They're read from the host journal, which the app can read but not change, and redacted like every other host's events. The app also reads Home Assistant's config directory, read only, for the names of devices, entities, areas, floors, people and your home, which it redacts from Core's messages, and for the versions of Core and custom integrations. It only reads the registries in `.storage`, `.HA_VERSION` and custom integrations' manifests, never `secrets.yaml` or anything else.
- **collect_supervisor**: collect the Supervisor's own errors and warnings, such as an app that failed to start or an update that failed, the same way and as the same host. On unless you turn it off.
- **collect_host**: collect the host's own crashes, failed services, out-of-memory kills and errors from its journal, the way the agent does on a Linux host, as the same host. On unless you turn it off. Containers' output is left out, since Core's, the Supervisor's, its plugins' and apps' logs are collected on their own, so nothing is collected twice.
- **collect_plugins**: collect the errors and warnings of the Supervisor's plugins, such as DNS and audio, as the same host. Off unless you turn it on, since DNS logs a lot that's rarely worth fixing, such as lookups that time out. Only lines that give a level are read.
- **collect_apps**: collect your other apps' errors and warnings, as the same host. On unless you turn it off. Apps log in all sorts of formats, so only lines that give a level, such as `ERROR:`, `[W]` or `WRN`, are read, each one on its own, apart from apps that log in Core's format, whose tracebacks are kept. Lines with no level, and triage's own, are left out.
- **server_url**: send Home Assistant's errors to the triage server at this URL instead of running a server here. See [With a server elsewhere](#with-a-server-elsewhere).
- **host_token**: the host token to send them with, from `triage hosts add home-assistant` on that server. Needs **server_url**.
- **server_internal**: with **server_url**, also send the values behind redaction tokens, to a server on this network only. Off unless you turn it on.

The database is kept in the app's data, and the app stops briefly during Home Assistant's backups so it's copied consistently. Machines keep their events until the server is back.

Triage can also back up its own database while it runs, from **Backups** in the web UI or `triage backups` on any machine. It keeps them in the app's data, left out of Home Assistant's backups since they're copies already, to download, restore or delete, and restores a backup file uploaded from another triage server. See [Backups](https://triage.timmo.dev/setup/server#backups).
