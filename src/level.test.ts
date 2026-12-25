import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import type { Entry } from "./journal/Entry.js";
import { containerReader } from "./journal/toEvent.js";
import { readLevel } from "./level.js";

describe("readLevel", () => {
  test("reads each format containers write", () => {
    const lines = [
      `{"level":"warn","ts":1766585025.1,"msg":"upstream ERROR: closed"}`,
      `time=2026-12-24T14:03:45Z level=INFO source=srv.go:42 msg="ready"`,
      "\u001b[32m2026-12-24 14:03:45.123 INFO (MainThread) [demo.mod] Done\u001b[0m",
      `2026-12-24T14:03:45Z WRN Connection reset error="eof"`,
      "INFO: Worker started",
      "I20261224 14:03:45.123456 42 idx.cpp:10] Ready",
      "2026-12-24 14:03:45.123 UTC [42] LOG:  checkpoint complete",
      "2026-12-24 14:03:45 0 [Note] Ready for connections",
      "[2026-12-24 14:03:45 +0000] [42] [INFO] Booting worker",
      "2026-12-24 14:03:45 - WARNING :: Retry scheduled",
      "2026-12-24 14:03:45,123 -- INFO -- Web server started",
      "2026-12-24 14:03:45.123 [W:onnxruntime:Default] Fallback",
      "panic: nil map",
      `{"level":"info","msg":"dial <ip>,"status":502}`,
    ];

    expect(lines.map((line) => readLevel(line)?.level)).toEqual([
      "warning",
      "below",
      "below",
      "warning",
      "below",
      "below",
      "below",
      "below",
      "below",
      "warning",
      "below",
      "warning",
      "crit",
      "below",
    ]);
  });

  test("finds no level in an unmarked line", () => {
    const lines = [
      "Error connecting to upstream",
      "i: failed to open",
      `{"ts":1766585025.1,"msg":"upstream INFO: closed"}`,
    ];

    expect(lines.map(readLevel)).toEqual([undefined, undefined, undefined]);
  });
});

describe("containerReader", () => {
  const entry = (millis: number, fields: Partial<Entry>): Entry => ({
    __CURSOR: `s=1;i=${millis}`,
    __REALTIME_TIMESTAMP: millis * 1000,
    PRIORITY: "3",
    ...fields,
  });

  test("only reads containers' lines, with what carries them on", () => {
    const read = containerReader();
    const web = { CONTAINER_NAME: "web" };

    const priorities = [
      entry(0, { ...web, MESSAGE: "WARNING: Retry scheduled" }),
      entry(10, { ...web, MESSAGE: "Traceback (most recent call last):" }),
      entry(20, { SYSLOG_IDENTIFIER: "syncd", MESSAGE: "INFO: gave up" }),
      entry(30, { CONTAINER_NAME: "db", MESSAGE: "Error connecting" }),
      entry(2_500, { ...web, MESSAGE: "Error connecting" }),
    ].map((line) =>
      Option.getOrUndefined(Option.map(read(line), (kept) => kept.PRIORITY)),
    );

    expect(priorities).toEqual(["4", undefined, "3", "3", "3"]);
  });
});
