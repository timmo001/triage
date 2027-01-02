/**
 * The demo's machines and their troubles, all made up: no line here came from
 * a real machine, server or log, and only reserved names and addresses are
 * used. `web/build-demo.ts` turns each journal entry into events with the
 * code a host runs, redaction and all. Every time is in minutes before the
 * page opens.
 */
import type { Api, Issue } from "@timmo001/effect-triage";
import type { SameAs } from "./data.ts";
import { arrivingKey } from "./store.ts";

/** The journal fields `journalctl -o json` would write. */
export interface FixtureEntry {
  readonly MESSAGE: string;
  readonly MESSAGE_ID?: string;
  readonly PRIORITY?: string;
  readonly SYSLOG_IDENTIFIER?: string;
  readonly _SYSTEMD_UNIT?: string;
  readonly _SYSTEMD_USER_UNIT?: string;
  readonly UNIT?: string;
  readonly USER_UNIT?: string;
  readonly UNIT_RESULT?: string;
  readonly COREDUMP_COMM?: string;
  readonly COREDUMP_EXE?: string;
  readonly COREDUMP_SIGNAL_NAME?: string;
  readonly COREDUMP_UNIT?: string;
  readonly COREDUMP_USER_UNIT?: string;
}

type Host = "atlas" | "birch" | "cedar";

/** An entry, and each host and time it was logged. */
interface Source {
  readonly entry: FixtureEntry;
  readonly happened: ReadonlyArray<readonly [Host, number]>;
}

type Ago<A, K extends keyof A> = Omit<A, K> & { readonly ago: number };

export interface Fixture extends Source {
  readonly key: string;
  readonly merged?: ReadonlyArray<Source>;
  readonly sameAs?: SameAs;
  readonly status?: Issue.Status;
  /** When it came back after being resolved. */
  readonly regressed?: number;
  readonly label?: Api.Label;
  /** Older events that expired: how many, and the first and last of them. */
  readonly expired?: ReadonlyArray<
    readonly [Host, count: number, first: number, last: number]
  >;
  readonly decisions?: ReadonlyArray<Ago<Api.IssueDecision, "decidedAt">>;
  readonly suggestions?: ReadonlyArray<Ago<Api.IssueSuggestion, "suggestedAt">>;
  readonly notes?: ReadonlyArray<Ago<Omit<Api.IssueNote, "id">, "createdAt">>;
  readonly warnings?: ReadonlyArray<{
    readonly host: Host;
    readonly message: string;
    readonly count: number;
    readonly first: number;
    readonly last: number;
  }>;
}

/** The made-up person whose machines these are, redacted like any other. */
export const users = ["alex"];

const hours = (count: number) => count * 60;
const days = (count: number) => count * 24 * 60;

const coredump = "fc2e22bc6ee647b6b90729ab34a250b1";
const unitFailed = "d9b373ed55a64feb8242e02dbe79a49c";
const kernelOom = "fe6faa94e7774663a0da52717891d8ef";
const systemdOomd = "d989611b15e44c9dbf31e3c81256e4ed";

const crash = (
  program: string,
  signal: string,
  frames: ReadonlyArray<readonly [string, string]>,
  unit?: string,
): FixtureEntry => ({
  MESSAGE_ID: coredump,
  PRIORITY: "2",
  SYSLOG_IDENTIFIER: "systemd-coredump",
  COREDUMP_COMM: program,
  COREDUMP_EXE: `/usr/bin/${program}`,
  COREDUMP_SIGNAL_NAME: signal,
  ...(unit !== undefined && { COREDUMP_USER_UNIT: unit }),
  MESSAGE: [
    `Process 4242 (${program}) of user 1000 dumped core.`,
    "",
    "Stack trace of thread 4242:",
    ...frames.map(
      ([name, module], index) =>
        `#${index}  0x00007f2a1c0a${1200 + index * 16} ${name} (${module} + 0x${1200 + index * 64})`,
    ),
  ].join("\n"),
});

const failed = (
  unit: string,
  result: string,
  scope: "system" | "user" = "system",
): FixtureEntry => ({
  MESSAGE_ID: unitFailed,
  PRIORITY: "3",
  SYSLOG_IDENTIFIER: "systemd",
  ...(scope === "system" ? { UNIT: unit } : { USER_UNIT: unit }),
  UNIT_RESULT: result,
  MESSAGE: `${unit}: Failed with result '${result}'.`,
});

const error = (
  program: string,
  message: string,
  unit?: string,
): FixtureEntry => ({
  PRIORITY: "3",
  SYSLOG_IDENTIFIER: program,
  ...(unit !== undefined && { _SYSTEMD_UNIT: unit }),
  MESSAGE: message,
});

const killed = (
  process: string,
  unit: string,
  by: "kernel" | "oomd" = "kernel",
): FixtureEntry =>
  by === "kernel"
    ? {
        MESSAGE_ID: kernelOom,
        PRIORITY: "3",
        SYSLOG_IDENTIFIER: "kernel",
        UNIT: unit,
        MESSAGE: `Out of memory: Killed process 5150 (${process}) total-vm:18874368kB, anon-rss:9437184kB`,
      }
    : {
        MESSAGE_ID: systemdOomd,
        PRIORITY: "3",
        SYSLOG_IDENTIFIER: "systemd-oomd",
        UNIT: unit,
        MESSAGE: `Killed /user.slice/${unit} (${process}) due to memory pressure`,
      };

const decision = (
  ago: number,
  worth: number,
  severity: number,
  cause: string,
  issueCount: number,
) => ({
  ago,
  worth,
  severity,
  cause,
  issueCount,
  model: "example/judge-small",
  by: "server",
});

export const fixtures: ReadonlyArray<Fixture> = [
  {
    key: "compositor-crash",
    entry: crash(
      "panel-shell",
      "SIGSEGV",
      [
        ["wl_proxy_get_version", "libwayland-client.so.0"],
        ["panel_output_removed", "panel-shell"],
        ["wl_display_dispatch_queue_pending", "libwayland-client.so.0"],
        ["main", "panel-shell"],
      ],
      "panel-shell.service",
    ),
    happened: [
      ["atlas", 18],
      ["atlas", hours(3)],
      ["birch", hours(20)],
      ["atlas", days(1) + 40],
      ["atlas", days(2)],
    ],
    label: "worth",
    decisions: [decision(12, 0.94, 2.3, "application", 5)],
    suggestions: [
      {
        ago: 9,
        model: "example/writer-large",
        by: "server",
        issueCount: 5,
        text: [
          "The panel reads a screen after it has been unplugged.",
          "",
          "1. Update `panel-shell`: the crash is in `panel_output_removed`.",
          "2. Until then, restart it when it fails:",
          "",
          "```ini",
          "[Service]",
          "Restart=on-failure",
          "```",
        ].join("\n"),
      },
    ],
    notes: [
      {
        ago: hours(2),
        by: "demo",
        status: null,
        text: "Happens when the dock is unplugged.",
      },
    ],
    warnings: [
      {
        host: "atlas",
        message: "Output DP-3 has no name yet, using a placeholder",
        count: 37,
        first: days(3),
        last: 19,
      },
      {
        host: "birch",
        message: "Ignoring event for unknown output 7",
        count: 6,
        first: days(1),
        last: hours(20),
      },
    ],
  },
  {
    key: "panel-failed",
    entry: failed("panel-shell.service", "start-limit-hit", "user"),
    sameAs: { key: "compositor-crash", rule: "unit-start-limit" },
    happened: [
      ["atlas", 18],
      ["atlas", hours(3)],
      ["birch", hours(20)],
    ],
    decisions: [decision(12, 0.71, 2, "application", 3)],
  },
  {
    key: "backup-timeout",
    entry: failed("backup-home.service", "timeout"),
    happened: [
      ["cedar", hours(5)],
      ["cedar", days(1) + hours(5)],
      ["cedar", days(2) + hours(5)],
      ["cedar", days(3) + hours(5)],
    ],
    regressed: days(3) - hours(20),
    decisions: [decision(hours(4), 0.89, 2.6, "configuration", 4)],
    notes: [
      {
        ago: days(3) - hours(20),
        by: "cedar",
        status: "regressed",
        text: "",
      },
      {
        ago: days(6),
        by: "demo",
        status: "resolved",
        text: "Raised `TimeoutStartSec` to an hour.",
      },
    ],
  },
  {
    key: "backup-exit",
    entry: failed("backup-home.service", "exit-code"),
    happened: [
      ["cedar", days(12)],
      ["cedar", days(13)],
    ],
    status: "resolved",
    label: "worth",
    suggestions: [
      {
        ago: days(12),
        model: "example/writer-large",
        by: "server",
        issueCount: 2,
        text: "The backup drive wasn't mounted. Add `RequiresMountsFor=/mnt/backup` to the unit.",
      },
    ],
    notes: [
      {
        ago: days(11),
        by: "demo",
        status: "resolved",
        text: "Added `RequiresMountsFor`, fine since.",
      },
    ],
  },
  {
    key: "browser-oom",
    entry: killed("web-browser", "app-web-browser.scope", "oomd"),
    happened: [
      ["birch", hours(2)],
      ["birch", days(4)],
      ["atlas", days(6)],
    ],
    decisions: [decision(hours(1), 0.34, 1.6, "user", 3)],
  },
  {
    key: "indexer-oom",
    entry: killed("file-indexer", "file-indexer.service"),
    happened: [
      ["atlas", hours(9)],
      ["atlas", hours(15)],
    ],
    decisions: [decision(hours(8), 0.77, 2, "application", 2)],
  },
  {
    key: "wifi-firmware",
    entry: error(
      "kernel",
      "wlan0: firmware crashed while joining 192.0.2.1, resetting the adapter",
    ),
    happened: [
      ["birch", 47],
      ["birch", hours(6)],
      ["birch", days(1)],
      ["birch", days(2)],
      ["birch", days(5)],
      ["birch", days(8)],
      // Enough more to page through, from a second host too
      ...Array.from({ length: 40 }, (_, index): Source["happened"][number] => [
        index % 3 === 0 ? "atlas" : "birch",
        days(9) + index * hours(7),
      ]),
    ],
    expired: [["birch", 214, days(160), days(40)]],
    decisions: [decision(30, 0.66, 1.8, "hardware", 260)],
    warnings: [
      {
        host: "birch",
        message: "wlan0: beacon lost, retrying 2001:db8::1",
        count: 512,
        first: days(30),
        last: 46,
      },
    ],
  },
  {
    key: "login-password",
    entry: error(
      "login-manager",
      "pam_unix(login:auth): authentication failure; user=alex rhost=192.0.2.44",
      "login-manager.service",
    ),
    happened: [
      ["atlas", hours(30)],
      ["birch", days(5)],
      ["atlas", days(9)],
    ],
    status: "muted",
    label: "noise",
    decisions: [decision(hours(29), 0.03, 0.2, "user", 3)],
    notes: [
      {
        ago: days(4),
        by: "demo",
        status: "muted",
        text: "A mistyped password, nothing to fix.",
      },
    ],
  },
  {
    key: "dns-timeout",
    entry: error(
      "resolver",
      "DNS request to 192.0.2.53 for updates.example.com timed out",
      "resolver.service",
    ),
    happened: [
      ["cedar", 6],
      ["cedar", hours(7)],
      ["atlas", hours(26)],
      ["birch", days(2) + hours(3)],
      ["cedar", days(4)],
      ["cedar", days(7)],
    ],
    merged: [
      {
        entry: error(
          "resolver",
          "No answer from any DNS server, giving up on mirror.example.com",
          "resolver.service",
        ),
        happened: [
          ["cedar", hours(7)],
          ["cedar", days(4)],
        ],
      },
    ],
    label: "noise",
    decisions: [decision(5, 0.18, 0.9, "transient", 8)],
  },
  {
    key: "sync-token",
    entry: error(
      "file-sync",
      "Upload to https://files.example.com failed: 401 for alex@example.com",
      "file-sync.service",
    ),
    happened: [
      ["birch", 75],
      ["birch", hours(5)],
      ["birch", hours(11)],
    ],
    decisions: [decision(60, 0.86, 2.1, "configuration", 3)],
  },
  {
    key: "audio-xrun",
    entry: error(
      "audio-daemon",
      "Buffer underrun on the USB headset, restarting the stream",
      "audio-daemon.service",
    ),
    happened: [
      ["atlas", hours(1)],
      ["atlas", hours(4)],
      ["atlas", days(1) + hours(2)],
      ["atlas", days(3)],
      ["atlas", days(4)],
    ],
  },
  {
    key: "editor-crash",
    entry: crash("text-editor", "SIGABRT", [
      ["raise", "libc.so.6"],
      ["abort", "libc.so.6"],
      ["rope_slice", "text-editor"],
      ["editor_undo", "text-editor"],
    ]),
    happened: [["atlas", hours(8)]],
    decisions: [decision(hours(7), 0.81, 1.9, "application", 1)],
  },
  {
    key: "editor-crash-search",
    entry: crash("text-editor", "SIGSEGV", [
      ["regex_step", "libregex.so.2"],
      ["search_all", "text-editor"],
      ["main", "text-editor"],
    ]),
    happened: [
      ["birch", days(15)],
      ["atlas", days(18)],
    ],
    status: "resolved",
    notes: [
      {
        ago: days(14),
        by: "demo",
        status: "resolved",
        text: "Fixed by updating to 2.4.1.",
      },
    ],
  },
  {
    key: "print-filter",
    entry: failed("print-queue.service", "exit-code"),
    happened: [
      ["cedar", days(5)],
      ["cedar", days(6)],
      ["cedar", days(10)],
    ],
    decisions: [decision(days(5), 0.42, 1.2, "configuration", 3)],
  },
  {
    key: "disk-errors",
    entry: error(
      "kernel",
      "I/O error, dev sdb, sector 123456 op 0x0:(READ) flags 0x80700",
    ),
    happened: [
      ["cedar", 140],
      ["cedar", 141],
      ["cedar", days(1)],
      ["cedar", days(2)],
    ],
    expired: [["cedar", 31, days(120), days(35)]],
    label: "worth",
    decisions: [decision(120, 0.97, 3, "hardware", 35)],
    suggestions: [
      {
        ago: 110,
        model: "example/writer-large",
        by: "server",
        issueCount: 35,
        text: "The disk `sdb` is failing to read. Back up what's on it, then check it with `smartctl -a /dev/sdb` and plan to replace it.",
      },
    ],
  },
  {
    key: "bluetooth-pair",
    entry: error(
      "bluetooth",
      "Failed to connect to the speaker 00:00:5E:00:53:01: Host is down",
      "bluetooth.service",
    ),
    happened: [
      ["birch", days(4)],
      ["atlas", days(5)],
    ],
  },
  {
    key: "thumbnailer-crash",
    entry: crash("thumbnailer", "SIGFPE", [
      ["scale_frame", "libvideo.so.5"],
      ["make_thumbnail", "thumbnailer"],
      ["main", "thumbnailer"],
    ]),
    happened: [
      ["atlas", days(7)],
      ["atlas", days(7) + 1],
      ["birch", days(20)],
    ],
    decisions: [decision(days(7), 0.23, 0.8, "application", 3)],
  },
  {
    key: "container-pull",
    entry: failed("media-server.service", "start-limit-hit"),
    happened: [["cedar", hours(14)]],
    decisions: [decision(hours(13), 0.92, 2.4, "configuration", 1)],
  },
  {
    key: "media-oom",
    entry: killed("transcoder", "media-server.service"),
    happened: [
      ["cedar", hours(14)],
      ["cedar", days(3)],
    ],
  },
  {
    key: "clock-sync",
    entry: error(
      "time-sync",
      "Timed out waiting for a reply from time.example.com (192.0.2.123)",
      "time-sync.service",
    ),
    happened: [
      ["birch", days(21)],
      ["cedar", days(24)],
    ],
    status: "muted",
    decisions: [decision(days(21), 0.05, 0.1, "transient", 2)],
  },
  {
    key: "updater-lock",
    entry: failed("update-check.service", "exit-code", "user"),
    happened: [
      ["atlas", days(2) + 37],
      ["birch", days(2) + hours(1)],
      ["atlas", days(16)],
    ],
    regressed: days(2),
    notes: [
      { ago: days(2), by: "atlas", status: "regressed", text: "" },
      {
        ago: days(14),
        by: "demo",
        status: "resolved",
        text: "Removed the stale lock file in /home/alex/.cache/updates.",
      },
    ],
  },
  {
    key: "portal-timeout",
    entry: error(
      "desktop-portal",
      "Failed to open the file chooser: timed out after 25000 ms",
      "desktop-portal.service",
    ),
    happened: [
      ["atlas", days(9)],
      ["atlas", days(11)],
      ["birch", days(12)],
    ],
  },
  {
    key: "firmware-acpi",
    entry: error(
      "kernel",
      "ACPI BIOS Error (bug): Could not resolve symbol [\\_SB.PCI0.WAKE], AE_NOT_FOUND",
    ),
    happened: [
      ["birch", hours(12)],
      ["birch", days(1) + hours(12)],
      ["birch", days(2) + hours(12)],
      ["birch", days(3) + hours(12)],
      ["birch", days(4) + hours(12)],
    ],
    expired: [["birch", 87, days(200), days(32)]],
    status: "muted",
    label: "noise",
    decisions: [decision(hours(11), 0.02, 0.1, "hardware", 92)],
  },
  {
    key: "web-proxy",
    entry: error(
      "web-proxy",
      "upstream 192.0.2.80:8080 refused the connection while serving photos.example.com",
      "web-proxy.service",
    ),
    happened: [
      ["cedar", 33],
      ["cedar", 34],
      ["cedar", hours(2)],
    ],
    decisions: [decision(25, 0.58, 1.7, "transient", 3)],
  },
  {
    key: "database-failed",
    entry: failed("photo-database.service", "oom-kill"),
    happened: [
      ["cedar", days(8)],
      ["cedar", days(30)],
    ],
    label: "worth",
    status: "resolved",
    notes: [
      {
        ago: days(7),
        by: "demo",
        status: "resolved",
        text: "Gave it a memory limit of its own.",
      },
    ],
  },
  {
    key: "keyring-locked",
    entry: error(
      "keyring",
      "Couldn't unlock the login keyring for alex: the password didn't match",
    ),
    happened: [["atlas", days(27)]],
  },
  {
    key: arrivingKey,
    entry: crash("photo-viewer", "SIGBUS", [
      ["jpeg_read_header", "libjpeg.so.8"],
      ["picture_open", "photo-viewer"],
      ["folder_file_added", "photo-viewer"],
      ["main", "photo-viewer"],
    ]),
    happened: [["birch", 0]],
    decisions: [decision(0, 0.91, 2.1, "application", 1)],
    suggestions: [
      {
        ago: 0,
        model: "example/writer-large",
        by: "server",
        issueCount: 1,
        text: [
          "The viewer opens a new photo before it has finished copying, and reads past the end of the file.",
          "",
          "1. Update `photo-viewer`: the crash is in `picture_open`.",
          "2. Until then, let photos finish copying before opening their folder.",
        ].join("\n"),
      },
    ],
  },
];

export const backups = [
  {
    name: "triage-demo-nightly.triage-backup",
    bytes: 18_874_368,
    ago: hours(9),
  },
  {
    name: "triage-demo-before-upgrade.triage-backup",
    bytes: 17_301_504,
    ago: days(6),
  },
];
