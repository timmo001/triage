import { describe, expect, test } from "bun:test";
import { Event } from "./Event.js";
import {
  family,
  fingerprint,
  issueId,
  template,
  unitTemplate,
} from "./Fingerprint.js";

describe("template", () => {
  test("replaces the parts that change between occurrences", () => {
    expect(
      template(
        "src/service.c:btd_service_connect() a2dp-sink profile connect failed for 80:C3:BA:7B:93:4E: Device or resource busy (-16)",
      ),
    ).toBe(
      "src/service.c:btd_service_connect() a2dp-sink profile connect failed for <mac>: Device or resource busy (<n>)",
    );
    expect(
      template(
        "Failed to open /home/aidan/.config/app.json for 1f0e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b at 0x7ffd1234 from 192.168.1.20:8080",
      ),
    ).toBe("Failed to open <path> for <uuid> at <hex> from <ip>");
    expect(
      template("pw.node: (bluez_output.80_C3_BA_7B_93_4E.1) usb 1-6:1.0"),
    ).toBe("pw.node: (bluez_output.<mac>.<n>) usb <n>-<n>:<n>");
  });

  test("replaces whole URLs, so each endpoint isn't its own issue", () => {
    expect(template("Request failed for 'http://<ip>:8080/api/items'")).toBe(
      "Request failed for '<url>'",
    );
    expect(template("Request failed for 'http://<ip>:8080/api/users/42'")).toBe(
      "Request failed for '<url>'",
    );
    expect(template("GET https://example.com/a?b=1.")).toBe("GET <url>.");
    expect(template("see <https://example.com/docs>")).toBe("see <<url>>");
  });

  test("replaces numbers with a unit, keeping the unit", () => {
    expect(template("retrying in 15s")).toBe(template("retrying in 60s"));
    expect(template("retrying in 15s")).toBe("retrying in <n>s");
    expect(
      template(
        "Out of memory: Killed process 1234 (example) total-vm:512000kB, anon-rss:2048kB",
      ),
    ).toBe(
      "Out of memory: Killed process <n> (example) total-vm:<n>kB, anon-rss:<n>kB",
    );
    expect(template("took 1.5ms at -5dBm on 2.4GHz")).toBe(
      "took <n>ms at <n>dBm on <n>GHz",
    );
    expect(template("a2dp-sink on x86_64, 2nd try")).toBe(
      "a2dp-sink on x86_64, 2nd try",
    );
  });
});

describe("fingerprint", () => {
  test("groups crashes by executable, signal and top frames", () => {
    const crash = Event.cases.Crash.make({
      id: "event",
      host: "laptop",
      source: "journal",
      timestamp: 0,
      severity: "crit",
      message: "Process 1 (ghostty) dumped core.",
      executable: "/usr/bin/ghostty",
      signal: "SIGSEGV",
      frames: [
        { module: "ghostty" },
        { function: "g_main_context_dispatch", module: "libglib-2.0.so.0" },
        { function: "main", module: "ghostty" },
        { function: "__libc_start_main", module: "libc.so.6" },
      ],
    });

    expect(fingerprint(crash)).toBe(
      "crash|ghostty|SIGSEGV|ghostty|g_main_context_dispatch|main",
    );
    expect(fingerprint({ ...crash, host: "desktop" })).toBe(fingerprint(crash));
    expect(
      fingerprint({
        ...crash,
        frames: [{ module: "/usr/bin/ghostty" }, ...crash.frames.slice(1)],
      }),
    ).toBe(fingerprint(crash));
  });

  test("groups log errors across hosts", () => {
    const error = Event.cases.LogError.make({
      id: "event",
      host: "laptop",
      source: "journal",
      timestamp: 0,
      severity: "err",
      identifier: "bluetoothd",
      message: "connect failed (-16)",
    });

    expect(fingerprint(error)).toBe("log|bluetoothd|connect failed (<n>)");
    expect(fingerprint({ ...error, host: "desktop" })).toBe(fingerprint(error));

    for (const [message, said] of [
      [
        `{"msg":"request failed","error":{"message":"connection refused"}}`,
        "request failed: connection refused",
      ],
      [
        `{"msg":"request failed","error":{"message":"timeout"}}`,
        "request failed: timeout",
      ],
      // Cut off, so no longer JSON.
      [`{"request":{"msg":"inner"},"msg":"outer","status":`, "outer"],
      [`{"request":{"msg":"inner"},"message":"outer","status":`, "outer"],
    ] as const) {
      expect(fingerprint({ ...error, message })).toBe(`log|bluetoothd|${said}`);
    }
  });

  test("groups numbered instances of a templated unit", () => {
    expect(unitTemplate("polkit-agent-helper@0-1-29900_10836-0.service")).toBe(
      "polkit-agent-helper@<n>.service",
    );
    expect(unitTemplate("getty@tty1.service")).toBe("getty@tty1.service");
  });

  test("groups transient scopes and generated units", () => {
    expect(unitTemplate("app-Hyprland-gtk\\x2dlaunch-c185ed16.scope")).toBe(
      "app-Hyprland-gtk\\x2dlaunch-<id>.scope",
    );
    expect(unitTemplate("app-heroic-2008598.scope")).toBe(
      "app-heroic-<id>.scope",
    );
    expect(unitTemplate("run-p1796882-i1823824.service")).toBe(
      "run-<id>.service",
    );
    expect(unitTemplate("session-1.scope")).toBe("session-<id>.scope");
    expect(unitTemplate("app-walker@autostart.service")).toBe(
      "app-walker@autostart.service",
    );
  });

  test("issue IDs are stable", () => {
    expect(issueId("")).toBe("cbf29ce484222325");
    expect(issueId("a")).toBe("af63dc4c8601ec8c");
    expect(issueId("log|bluetoothd|connect failed")).toBe("4f24ff61da785258");
    expect(issueId("s=1b2c3d;i=1a2b3c")).toBe("3c3284690b811a25");
    expect(issueId("ünïcödé ✓ 日本語 🎉")).toBe("037626df53a71e53");
  });
});

describe("family", () => {
  test.each([
    [
      "crash|ghostty|SIGSEGV|ghostty|g_main_context_dispatch|main",
      "crash|ghostty|SIGSEGV|",
    ],
    ["unit|getty@tty1.service|exit-code", "unit|getty@tty1.service|"],
    ["oom|chromium", "oom|"],
    ["log|app|failed: a|b (<n>)", "log|app|"],
  ])("%p is in %p", (key, expected) => {
    expect(family(key)).toBe(expected);
  });
});
