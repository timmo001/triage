import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Event, Issue } from "@timmo001/effect-triage";
import { ConfigProvider, Effect, FileSystem, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import {
  FingerprintNotFound,
  IssueNotFound,
  IssueRedirected,
  type ListOptions,
  mergeBursts,
  NothingToMerge,
  NothingToUnmerge,
  settleContainerLevels,
  Store,
} from "./Store.js";

const log = (id: string, timestamp: number) =>
  Event.Event.cases.LogError.make({
    id,
    host: "omarchy",
    source: "journal",
    timestamp,
    severity: "err",
    identifier: "bluetoothd",
    message: `connect failed (${id})`,
  });

describe("Store", () => {
  test("keeps one redaction key, and the first value behind each token", async () => {
    const result = await Effect.gen(function* () {
      const store = yield* Store;
      const first = yield* store.redactionKey;
      const second = yield* store.redactionKey;

      const added = yield* store.remember([
        { token: "<ip:0123abcd4567>", kind: "ip", value: "192.168.1.20" },
        { token: "<host:89abcdef0123>", kind: "host", value: "laptop" },
      ]);

      const again = yield* store.remember([
        { token: "<ip:0123abcd4567>", kind: "ip", value: "192.168.1.21" },
      ]);

      const pending = yield* store.pendingRedactions("http://server", 10);

      yield* store.redactionsUploaded("http://server", ["<ip:0123abcd4567>"]);

      return {
        first,
        second,
        added,
        again,
        pending,
        after: yield* store.pendingRedactions("http://server", 10),
        elsewhere: yield* store.pendingRedactions("http://other", 10),
        resolved: yield* store.resolve(["<ip:0123abcd4567>"]),
      };
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    expect(result.first).toHaveLength(32);
    expect(result.second).toEqual(result.first);
    expect(result.added).toBe(2);
    expect(result.again).toBe(0);
    expect(result.resolved).toEqual([
      { token: "<ip:0123abcd4567>", kind: "ip", value: "192.168.1.20" },
    ]);
    expect(result.pending).toHaveLength(2);
    expect(result.after.map(({ token }) => token)).toEqual([
      "<host:89abcdef0123>",
    ]);
    expect(result.elsewhere).toHaveLength(2);
  });

  test("forgets values whose tokens nothing stored holds any more", async () => {
    const result = await Effect.gen(function* () {
      const store = yield* Store;

      yield* store.remember([
        { token: "<ip:aaaaaaaaaaaa>", kind: "ip", value: "192.168.1.20" },
        {
          token: "<mac:bbbbbbbbbbbb>",
          kind: "mac",
          value: "00:11:22:33:44:55",
        },
        { token: "<ip:cccccccccccc>", kind: "ip", value: "192.168.1.21" },
      ]);

      yield* store.record(
        "journal",
        [
          Event.Event.cases.LogError.make({
            id: "event",
            host: "omarchy",
            source: "journal",
            timestamp: Date.now(),
            severity: "err",
            identifier: "example",
            message: "Lost <ip:aaaaaaaaaaaa>",
          }),
        ],
        "c1",
        [
          {
            host: "omarchy",
            bootId: "boot",
            identifier: "example",
            template: "Slow <mac>",
            example: "Slow <mac:bbbbbbbbbbbb>",
            count: 1,
            firstSeen: Date.now(),
            lastSeen: Date.now(),
          },
        ],
      );

      // Too new to forget yet.
      const early = yield* store.pruneRedactions(0);
      const pruned = yield* store.pruneRedactions(Date.now() + 1000);

      const kept = yield* store.resolve([
        "<ip:aaaaaaaaaaaa>",
        "<mac:bbbbbbbbbbbb>",
        "<ip:cccccccccccc>",
      ]);

      return { early, pruned, kept: kept.map(({ token }) => token).sort() };
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    expect(result.early).toBe(0);
    expect(result.pruned).toBe(1);
    expect(result.kept).toEqual(["<ip:aaaaaaaaaaaa>", "<mac:bbbbbbbbbbbb>"]);
  });

  test("stores events once and groups them into issues", async () => {
    const result = await Effect.gen(function* () {
      const store = yield* Store;

      const first = yield* store.record("journal", [log("1", 10)], "c1");

      const second = yield* store.record(
        "journal",
        [log("1", 10), log("2", 30), log("3", 20)],
        "c3",
      );

      return {
        first,
        second,
        cursor: yield* store.cursor("journal"),
        issues: yield* store.issues({ limit: 10 }),
      };
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    expect(result.first).toBe(1);
    expect(result.second).toBe(2);
    expect(result.cursor).toEqual(Option.some("c3"));
    expect(result.issues).toHaveLength(1);

    expect(result.issues[0]).toMatchObject({
      title: "bluetoothd: connect failed (<n>)",
      firstSeen: 10,
      lastSeen: 30,
      count: 3,
    });
  });

  test("pages through undecided issues last seen at the same time", async () => {
    const pages = await Effect.gen(function* () {
      const store = yield* Store;

      yield* store.add(
        // One program's errors at the same time make one issue.
        ["audio", "disk", "network"].map((identifier) => ({
          ...log(identifier, 10),
          identifier,
          message: "failed",
        })),
      );

      const first = yield* store.undecided("m", 2);

      return [...first, ...(yield* store.undecided("m", 2, first[1]))];
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    expect(pages.map(({ title }) => title).toSorted()).toEqual([
      "audio: failed",
      "disk: failed",
      "network: failed",
    ]);
  });

  test("reopens resolved issues as regressed, to decide on again", async () => {
    const result = await Effect.gen(function* () {
      const store = yield* Store;
      const now = Date.now();

      const state = Effect.map(
        store.issues({ limit: 1 }),
        (issues) => issues[0]?.state,
      );

      yield* store.add([log("1", now - 1000)]);

      const [issue] = yield* store.issues({ limit: 1 });
      const id = issue?.id ?? "";
      const fresh = yield* state;

      yield* store.saveDecision(
        {
          issueId: id,
          model: "m",
          issueCount: 1,
          worth: 0.9,
          severity: 1,
          cause: "application",
          answers: "{}",
        },
        "cli",
      );
      const decided = yield* store.undecided("m", 10);

      yield* store.setStatus(id, "resolved", {
        by: "aidan",
        note: "  Fixed in bluez 5.80, see /home/aidan/notes.md  ",
      });
      yield* store.add([log("2", now - 500)]);
      const late = yield* state;

      yield* store.add([log("3", now + 60_000)]);
      const regressed = yield* state;
      const redecide = yield* store.undecided("m", 10);

      yield* store.setStatus(id, "muted", { by: "cli" });
      yield* store.add([log("4", now + 120_000)]);
      const muted = yield* state;
      const mutedUndecided = yield* store.undecided("m", 10);

      const notes = Option.map(
        yield* store.review(id, 1),
        (review) => review.notes,
      );

      return {
        fresh,
        decided,
        late,
        regressed,
        redecide,
        muted,
        mutedUndecided,
        notes,
      };
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    expect(result.fresh).toBe("new");
    expect(result.decided).toHaveLength(0);
    expect(result.late).toBe("resolved");
    expect(result.regressed).toBe("regressed");
    expect(result.redecide).toHaveLength(1);
    expect(result.muted).toBe("muted");
    expect(result.mutedUndecided).toHaveLength(0);

    // Newest first: the late event didn't regress it, the next one did.
    expect(
      Option.getOrThrow(result.notes).map(({ by, status, text }) => ({
        by,
        status,
        text,
      })),
    ).toEqual([
      { by: "cli", status: "muted", text: "" },
      { by: "omarchy", status: "regressed", text: "" },
      {
        by: "aidan",
        status: "resolved",
        text: "Fixed in bluez 5.80, see ~/notes.md",
      },
    ]);
  });

  test("stores a batch of new, known and repeated events, reopening once", async () => {
    const result = await Effect.gen(function* () {
      const store = yield* Store;
      const now = Date.now();

      const other = (id: string, timestamp: number, host = "omarchy") =>
        Event.Event.cases.LogError.make({
          id,
          host,
          source: "journal",
          timestamp,
          severity: "err",
          identifier: "sshd",
          message: `refused (${id})`,
        });

      yield* store.add([log("1", now - 3000)]);

      const [resolved] = yield* store.issues({ limit: 1 });
      const id = resolved?.id ?? "";

      yield* store.setStatus(id, "resolved", { by: "aidan" });

      // One repeat, one from before the fix, two from after it on different
      // hosts, and two starting another issue, in one batch.
      const added = yield* store.add([
        log("1", now - 3000),
        log("2", now - 2000),
        { ...log("3", now + 1000), host: "laptop" },
        log("4", now + 2000),
        other("5", now - 1000),
        other("6", now),
      ]);

      const issues = yield* store.issues({
        limit: 10,
        sort: "title",
        order: "asc",
      });

      const review = yield* store.review(id, 1);

      return {
        added,
        issues: issues.map(({ title, count, state, hosts }) => ({
          title,
          count,
          state,
          hosts,
        })),
        notes: Option.map(review, ({ notes }) =>
          notes.map(({ by, status }) => ({ by, status })),
        ),
      };
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    expect(result.added).toBe(5);
    expect(result.issues).toEqual([
      {
        title: "bluetoothd: connect failed (<n>)",
        count: 4,
        state: "regressed",
        hosts: ["laptop", "omarchy"],
      },
      {
        title: "sshd: refused (<n>)",
        count: 2,
        state: "new",
        hosts: ["omarchy"],
      },
    ]);
    expect(
      Option.getOrThrow(result.notes).map(({ by, status }) => ({ by, status })),
    ).toEqual([
      { by: "laptop", status: "regressed" },
      { by: "aidan", status: "resolved" },
    ]);
  });

  test("filters, sorts, groups and pages issues, and counts them", async () => {
    const result = await Effect.gen(function* () {
      const store = yield* Store;
      const now = Date.now();

      const event = (identifier: string, host: string, ago: number) =>
        Event.Event.cases.LogError.make({
          id: `${identifier}-${ago}`,
          host,
          source: "journal",
          timestamp: now - ago,
          severity: "err",
          identifier,
          message: "failed",
        });

      yield* store.add([
        event("bluetoothd", "desktop", 3000),
        event("wireplumber", "laptop", 1000),
        event("wireplumber", "laptop", 1500),
        event("dbus", "desktop", 2000),
      ]);

      const all = yield* store.issues({ limit: 10 });

      const id = (name: string) =>
        all.find((issue) => issue.title.startsWith(name))?.id ?? "";

      yield* store.label(id("bluetoothd"), false);
      yield* store.setStatus(id("dbus"), "resolved", { by: "cli" });
      yield* store.saveDecision(
        {
          issueId: id("wireplumber"),
          model: "m",
          issueCount: 2,
          worth: 0.9,
          severity: 1,
          cause: "application",
          answers: "{}",
        },
        "cli",
      );

      const titles = (options: Partial<ListOptions>) =>
        Effect.map(store.issues({ limit: 10, ...options }), (issues) =>
          issues.map((issue) => issue.title.split(":")[0]),
        );

      return {
        latest: yield* titles({}),
        page: yield* titles({ offset: 1, limit: 1 }),
        byTitle: yield* titles({ sort: "title", order: "asc" }),
        byWorth: yield* titles({ sort: "worth" }),
        unlabelled: yield* titles({ label: ["none"] }),
        noise: yield* titles({ label: ["noise"] }),
        anyLabel: yield* titles({ label: ["none", "noise"] }),
        resolved: yield* titles({ state: ["resolved", "muted"] }),
        search: yield* titles({ search: "WIRE" }),
        laptop: yield* titles({ host: ["laptop"] }),
        bothHosts: yield* titles({ host: ["laptop", "desktop"] }),
        grouped: yield* titles({ group: "state", order: "asc" }),
        labelled: (yield* store.issues({ limit: 10, label: ["noise"] }))[0]
          ?.label,
        counts: yield* store.issueCounts({}),
        unlabelledCounts: yield* store.issueCounts({ label: ["none"] }),
      };
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    expect(result.latest).toEqual(["wireplumber", "dbus", "bluetoothd"]);
    expect(result.page).toEqual(["dbus"]);
    expect(result.byTitle).toEqual(["bluetoothd", "dbus", "wireplumber"]);
    expect(result.byWorth[0]).toBe("wireplumber");
    expect(result.unlabelled).toEqual(["wireplumber", "dbus"]);
    expect(result.noise).toEqual(["bluetoothd"]);
    expect(result.anyLabel).toEqual(["wireplumber", "dbus", "bluetoothd"]);
    expect(result.resolved).toEqual(["dbus"]);
    expect(result.search).toEqual(["wireplumber"]);
    expect(result.laptop).toEqual(["wireplumber"]);
    expect(result.bothHosts).toEqual(["wireplumber", "dbus", "bluetoothd"]);
    expect(result.grouped).toEqual(["bluetoothd", "wireplumber", "dbus"]);
    expect(result.labelled).toBe("noise");
    expect(result.counts).toEqual({
      total: 3,
      states: {
        new: 2,
        ongoing: 0,
        quiet: 0,
        regressed: 0,
        resolved: 1,
        muted: 0,
      },
    });
    expect(result.unlabelledCounts.total).toBe(2);
  });

  test("makes issues quiet after 72 hours without events", async () => {
    const day = 24 * 60 * 60 * 1000;

    const result = await Effect.gen(function* () {
      const store = yield* Store;
      const now = Date.now();

      const event = (identifier: string, ago: number) =>
        Event.Event.cases.LogError.make({
          id: `${identifier}-${ago}`,
          host: "desktop",
          source: "journal",
          timestamp: now - ago,
          severity: "err",
          identifier,
          message: "failed",
        });

      yield* store.add([
        event("sshd", 20 * day),
        event("sshd", 4 * day),
        event("cups", 20 * day),
        event("cups", day),
      ]);

      const [quiet] = yield* store.issues({ limit: 10, state: ["quiet"] });

      return {
        quiet: quiet?.title,
        counts: (yield* store.issueCounts({})).states,
        found:
          quiet === undefined
            ? undefined
            : Option.map(
                yield* store.issue(quiet.id, 1),
                (found) => found.issue.state,
              ),
      };
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    expect(result.quiet).toStartWith("sshd");
    expect(result.counts).toMatchObject({ ongoing: 1, quiet: 1 });
    expect(result.found).toEqual(Option.some("quiet"));
  });

  test("takes the quiet window from TRIAGE_QUIET_HOURS", async () => {
    const day = 24 * 60 * 60 * 1000;

    const counts = await Effect.gen(function* () {
      const store = yield* Store;
      const now = Date.now();

      yield* store.add([
        log("old", now - 20 * day),
        log("recent", now - 2 * day),
      ]);

      return (yield* store.issueCounts({})).states;
    }).pipe(
      Effect.provide(
        Store.layerFile(":memory:").pipe(
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { TRIAGE_QUIET_HOURS: "24" } }),
            ),
          ),
        ),
      ),
      Effect.runPromise,
    );

    expect(counts).toMatchObject({ ongoing: 0, quiet: 2 });
  });

  test("finds other errors from the same program, resolved ones first", async () => {
    const result = await Effect.gen(function* () {
      const store = yield* Store;
      const now = Date.now();

      const event = (host: string, message: string, ago: number) =>
        Event.Event.cases.LogError.make({
          id: `${host}-${message}-${ago}`,
          host,
          source: "journal",
          timestamp: now - ago,
          severity: "err",
          identifier: "bluetoothd",
          message,
        });

      yield* store.add([
        event("laptop", "connect failed", 1000),
        event("desktop", "connect failed", 2000),
        // Apart enough not to be one burst.
        event("desktop", "disconnected", 10_000),
        event("server", "timed out", 500),
        Event.Event.cases.LogError.make({
          id: "other",
          host: "laptop",
          source: "journal",
          timestamp: now,
          severity: "err",
          identifier: "wireplumber",
          message: "connect failed",
        }),
      ]);

      const issues = yield* store.issues({ limit: 10 });

      const id = (title: string) =>
        issues.find((issue) => issue.title === `bluetoothd: ${title}`)?.id ??
        "";

      yield* store.setStatus(id("disconnected"), "resolved", { by: "cli" });
      yield* store.saveSuggestion(
        {
          issueId: id("disconnected"),
          model: "m",
          issueCount: 1,
          text: "Restart bluetoothd",
          evidence: "[]",
        },
        "cli",
      );

      return {
        hosts: issues.find((issue) => issue.id === id("connect failed"))?.hosts,
        similar: yield* store.similar(id("connect failed"), 10),
        missing: yield* store.similar("missing", 10),
      };
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    const similar = Option.getOrThrow(result.similar);

    expect([...(result.hosts ?? [])].sort()).toEqual(["desktop", "laptop"]);
    expect(similar.map((issue) => [issue.title, issue.state])).toEqual([
      ["bluetoothd: disconnected", "resolved"],
      ["bluetoothd: timed out", "new"],
    ]);
    expect(
      similar[0]?.suggestions.map((suggestion) => suggestion.text),
    ).toEqual(["Restart bluetoothd"]);
    expect(result.missing).toEqual(Option.none());
  });

  test("finds other issues on the same host around the same time", async () => {
    const result = await Effect.gen(function* () {
      const store = yield* Store;
      const now = Date.now();

      const event = (host: string, identifier: string, ago: number) =>
        Event.Event.cases.LogError.make({
          id: `${host}-${identifier}-${ago}`,
          host,
          source: "journal",
          timestamp: now - ago,
          severity: "err",
          identifier,
          message: "failed",
        });

      yield* store.add([
        event("server", "app-a", 600_000),
        event("server", "app-a", 0),
        // Within a minute of both app-a errors.
        event("server", "app-b", 590_000),
        event("server", "app-b", 30_000),
        // Within a minute of one.
        event("server", "app-c", 20_000),
        // Too far away, or on another host.
        event("server", "app-d", 300_000),
        event("laptop", "app-e", 0),
      ]);

      const issues = yield* store.issues({ limit: 10 });

      const id =
        issues.find((issue) => issue.title === "app-a: failed")?.id ?? "";

      return Option.getOrThrow(yield* store.review(id, 20)).nearby;
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    expect(result.map((issue) => [issue.title, issue.near])).toEqual([
      ["app-b: failed", 2],
      ["app-c: failed", 1],
    ]);
  });

  test("merges issues into the one seen first, and redirects the others", async () => {
    const result = await Effect.gen(function* () {
      const store = yield* Store;
      const now = Date.now();

      const failure = (id: string, ago: number) =>
        Event.Event.cases.UnitFailure.make({
          id,
          host: "desktop",
          source: "journal",
          timestamp: now - ago,
          severity: "err",
          unit: "bluetooth.service",
          result: "core-dump",
          message: "failed",
        });

      const crash = (id: string, ago: number, top: string) =>
        Event.Event.cases.Crash.make({
          id,
          host: "desktop",
          source: "journal",
          timestamp: now - ago,
          severity: "crit",
          unit: "bluetooth.service",
          message: "dumped core",
          executable: "/usr/lib/bluetooth/bluetoothd",
          signal: "SIGSEGV",
          frames: [{ function: top }],
        });

      // Too long before the crashes for the rules to join it to one.
      yield* store.add([
        failure("f1", 60_000),
        crash("c1", 4000, "a"),
        crash("c2", 3000, "b"),
        crash("c3", 2000, "b"),
      ]);

      const issues = yield* store.issues({ limit: 10 });

      const id = (count: number, kind: string) =>
        issues.find((issue) => issue.count === count && issue.kind === kind)
          ?.id ?? "";

      const unit = id(1, "UnitFailure");
      const crashA = id(1, "Crash");
      const crashB = id(2, "Crash");

      yield* store.setStatus(crashB, "muted", { by: "cli", note: "Noisy" });
      yield* store.label(crashA, true);

      const first = yield* store.merge([crashA, crashB], "cli");
      const second = yield* store.merge([unit, crashB], "cli");

      // Both fingerprints still reach the merged issue, under any of its IDs.
      yield* store.add([crash("c4", 1000, "a"), crash("c5", 500, "b")]);
      yield* store.addNote(crashA, "Still crashing", "cli");

      const review = Option.getOrThrow(yield* store.review(crashB, 10));

      return {
        first,
        second,
        review,
        unit,
        crashA,
        listed: (yield* store.issues({ limit: 10 })).map((issue) => issue.id),
        same: yield* Effect.flip(store.merge([crashA, unit], "cli")),
        missing: yield* Effect.flip(store.merge([unit, "missing"], "cli")),
      };
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    expect(result.first).toEqual({
      id: result.crashA,
      merged: [expect.any(String)],
    });
    expect(result.second.id).toBe(result.unit);
    expect(result.second.merged).toEqual([result.crashA]);
    expect(result.listed).toEqual([result.unit]);

    expect(result.review.issue).toMatchObject({
      id: result.unit,
      kind: "Crash",
      title: "bluetoothd crashed with SIGSEGV",
      count: 6,
      state: "muted",
    });
    expect(result.review.label).toBe("worth");
    expect(result.review.events.map((event) => event.id)).toEqual([
      "c5",
      "c4",
      "c3",
      "c2",
      "c1",
      "f1",
    ]);
    expect(result.review.notes.map((note) => note.text)).toEqual([
      "Still crashing",
      `Merged ${result.crashA}`,
      `Merged ${result.first.merged[0]}`,
      "Noisy",
    ]);

    expect(result.same).toBeInstanceOf(NothingToMerge);
    expect(result.missing).toEqual(new IssueNotFound({ issueId: "missing" }));
  });

  test("unmerges a fingerprint back into an issue of its own", async () => {
    const crash = (id: string, timestamp: number, top: string) =>
      Event.Event.cases.Crash.make({
        id,
        host: "desktop",
        source: "journal",
        timestamp,
        severity: "crit",
        message: "dumped core",
        executable: "/usr/bin/zsh",
        signal: "SIGSEGV",
        frames: [{ function: top }],
      });

    const a = Issue.fromEvent(crash("a", 0, "a"));
    const b = Issue.fromEvent(crash("b", 0, "b"));

    const result = await Effect.gen(function* () {
      const store = yield* Store;
      const now = Date.now();

      yield* store.add([
        crash("a1", now - 3000, "a"),
        crash("b1", now - 2000, "b"),
        crash("b2", now - 1000, "b"),
      ]);
      yield* store.merge([a.id, b.id], "cli");

      const unmerged = yield* store.unmerge(b.id, b.fingerprint, "cli");

      yield* store.add([crash("b3", now, "b")]);

      const counts = (yield* store.issues({ limit: 10 })).map((issue) => [
        issue.id,
        issue.count,
      ]);

      return {
        unmerged,
        counts,
        notes: Option.map(yield* store.review(b.id, 1), (review) =>
          review.notes.map((note) => note.text),
        ),
        last: yield* Effect.flip(store.unmerge(a.id, a.fingerprint, "cli")),
        other: yield* Effect.flip(store.unmerge(a.id, b.fingerprint, "cli")),
      };
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    expect(result.unmerged).toBe(b.id);
    expect(result.counts).toEqual([
      [b.id, 3],
      [a.id, 1],
    ]);
    expect(result.notes).toEqual(Option.some([`Unmerged from ${a.id}`]));
    expect(result.last).toBeInstanceOf(NothingToUnmerge);
    expect(result.other).toBeInstanceOf(FingerprintNotFound);
  });

  test("expires old events past the latest few, and merges and unmerges still add up", async () => {
    const day = 24 * 60 * 60 * 1000;
    const old = Date.now() - 100 * day;

    const crash = (id: string, timestamp: number, top: string, host: string) =>
      Event.Event.cases.Crash.make({
        id,
        host,
        source: "journal",
        timestamp,
        severity: "crit",
        message: "dumped core",
        executable: "/usr/bin/zsh",
        signal: "SIGSEGV",
        frames: [{ function: top }],
      });

    const a = Issue.fromEvent(crash("a", 0, "a", "desktop"));
    const b = Issue.fromEvent(crash("b", 0, "b", "desktop"));

    const result = await Effect.gen(function* () {
      const store = yield* Store;

      // The oldest two of each fingerprint expire, but for a3, which a
      // suggestion was based on. a1 and a2 are the laptop's only events.
      yield* store.add([
        ...[1, 2].map((n) => crash(`a${n}`, old + n, "a", "laptop")),
        ...[3, 4, 5, 6, 7, 8].map((n) =>
          crash(`a${n}`, old + n, "a", "desktop"),
        ),
        ...[1, 2, 3, 4, 5, 6, 7].map((n) =>
          crash(`b${n}`, old + 10 + n, "b", "desktop"),
        ),
      ]);
      yield* store.saveSuggestion(
        {
          issueId: a.id,
          model: "test/model",
          issueCount: 8,
          text: "Fix it",
          evidence: JSON.stringify([{ host: "desktop", id: "a3" }]),
        },
        "cli",
      );
      yield* store.merge([a.id, b.id], "cli");

      const expired = yield* store.expire(Date.now() - 90 * day);
      const again = yield* store.expire(Date.now() - 90 * day);

      const review = Option.getOrThrow(yield* store.review(a.id, 20));

      const page = Option.getOrThrow(
        yield* store.events(a.id, { limit: 50, offset: 0 }),
      );

      const laptop = yield* store.issues({ limit: 10, host: ["laptop"] });

      const unmerged = yield* store.unmerge(a.id, b.fingerprint, "cli");
      const split = yield* store.issues({ limit: 10 });

      yield* store.merge([a.id, b.id], "cli");

      return {
        expired,
        again,
        review,
        page,
        laptop: laptop.map((issue) => issue.id),
        unmerged,
        split: split.map((issue) => [issue.id, issue.count]),
        merged: (yield* store.issues({ limit: 10 })).map((issue) => [
          issue.id,
          issue.count,
          issue.firstSeen,
        ]),
        hosts: yield* store.hosts,
      };
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    expect(result.expired).toBe(4);
    expect(result.again).toBe(0);

    expect(result.review.issue.count).toBe(15);
    expect(result.review.issue.firstSeen).toBe(old + 1);
    expect(result.review.expired).toBe(4);
    expect(result.review.fingerprints).toEqual([
      { fingerprint: a.fingerprint, count: 8 },
      { fingerprint: b.fingerprint, count: 7 },
    ]);
    expect(result.review.hosts).toEqual([
      { host: "desktop", count: 13, firstSeen: old + 3, lastSeen: old + 17 },
      { host: "laptop", count: 2, firstSeen: old + 1, lastSeen: old + 2 },
    ]);
    expect(result.page.total).toBe(11);
    expect(result.page.expired).toBe(4);
    expect(result.page.events.map((event) => event.id)).not.toContain("a1");
    expect(result.page.events.map((event) => event.id)).toContain("a3");
    expect(result.laptop).toEqual([a.id]);

    expect(result.unmerged).toBe(b.id);
    expect(result.split).toEqual([
      [b.id, 7],
      [a.id, 8],
    ]);
    expect(result.merged).toEqual([[a.id, 15, old + 1]]);
    expect(result.hosts).toEqual([
      { host: "desktop", events: 13, issues: 1, lastSeen: old + 17 },
      { host: "laptop", events: 2, issues: 1, lastSeen: old + 2 },
    ]);
  });

  describe("rules", () => {
    const now = Date.now();

    const crash = (id: string, timestamp: number, host = "desktop") =>
      Event.Event.cases.Crash.make({
        id,
        host,
        source: "journal",
        timestamp,
        severity: "crit",
        unit: "bluetooth.service",
        scope: "system",
        message: "dumped core",
        executable: "/usr/lib/bluetooth/bluetoothd",
        signal: "SIGSEGV",
        frames: [{ function: "a" }],
      });

    const failure = (id: string, timestamp: number, host = "desktop") =>
      Event.Event.cases.UnitFailure.make({
        id,
        host,
        source: "journal",
        timestamp,
        severity: "err",
        unit: "bluetooth.service",
        scope: "system",
        result: "core-dump",
        message: "failed",
      });

    const crashIssue = Issue.fromEvent(crash("x", 0));
    const unitIssue = Issue.fromEvent(failure("x", 0));

    const counts = Effect.gen(function* () {
      const store = yield* Store;

      return Object.fromEntries(
        (yield* store.issues({ limit: 20 })).map((issue) => [
          issue.id,
          issue.count,
        ]),
      );
    });

    test("joins a unit failure to the crash behind it, whichever arrives first", async () => {
      const result = await Effect.gen(function* () {
        const store = yield* Store;

        // Together, the failure after; then the failure a batch before.
        yield* store.add([crash("c1", now - 9000), failure("f1", now - 8990)]);
        yield* store.add([failure("f2", now - 30_000)]);
        yield* store.add([crash("c2", now - 30_020)]);
        // Too long after a crash, and on another host.
        yield* store.add([failure("f3", now - 60_000)]);
        yield* store.add([failure("f4", now - 8990, "laptop")]);

        return {
          counts: yield* counts,
          fingerprints: Option.map(
            yield* store.review(crashIssue.id, 10),
            (review) => review.fingerprints,
          ),
        };
      }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

      expect(result.counts).toEqual({
        [crashIssue.id]: 4,
        [unitIssue.id]: 2,
      });
      expect(result.fingerprints).toEqual(
        Option.some([
          { fingerprint: crashIssue.fingerprint, count: 2 },
          { fingerprint: unitIssue.fingerprint, count: 2, rule: "cause" },
        ]),
      );
    });

    test("unmerging a joined failure sends it back, and it doesn't join that issue again", async () => {
      const result = await Effect.gen(function* () {
        const store = yield* Store;

        yield* store.add([crash("c1", now - 9000), failure("f1", now - 8990)]);

        const unmerged = yield* store.unmerge(
          crashIssue.id,
          unitIssue.fingerprint,
          "cli",
        );

        yield* store.add([crash("c2", now - 5000), failure("f2", now - 4990)]);

        return { unmerged, counts: yield* counts };
      }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

      expect(result.unmerged).toBe(unitIssue.id);
      expect(result.counts).toEqual({
        [crashIssue.id]: 2,
        [unitIssue.id]: 2,
      });
    });

    test("unmerging joined failures after some expired sends their counts back too", async () => {
      const day = 24 * 60 * 60 * 1000;
      const old = now - 100 * day;

      const result = await Effect.gen(function* () {
        const store = yield* Store;

        // Six crashes and the failures they caused, a minute apart, so one of
        // each expires.
        yield* store.add(
          [0, 1, 2, 3, 4, 5].flatMap((n) => [
            crash(`c${n}`, old + n * 60_000),
            failure(`f${n}`, old + n * 60_000 + 10),
          ]),
        );

        const expired = yield* store.expire(now - 90 * day);

        const fingerprints = Option.map(
          yield* store.review(crashIssue.id, 10),
          (review) => review.fingerprints,
        );

        yield* store.unmerge(crashIssue.id, unitIssue.fingerprint, "cli");

        return { expired, fingerprints, counts: yield* counts };
      }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

      expect(result.expired).toBe(2);
      expect(result.fingerprints).toEqual(
        Option.some([
          { fingerprint: crashIssue.fingerprint, count: 6 },
          { fingerprint: unitIssue.fingerprint, count: 6, rule: "cause" },
        ]),
      );
      expect(result.counts).toEqual({
        [crashIssue.id]: 6,
        [unitIssue.id]: 6,
      });
    });

    const kernel = (id: string, timestamp: number, message: string) =>
      Event.Event.cases.LogError.make({
        id,
        host: "laptop",
        source: "journal",
        timestamp,
        severity: "err",
        identifier: "kernel",
        message,
      });

    test("puts a log burst's new lines in the issue of its first line", async () => {
      const opener = "iwlwifi: Microcode SW error detected";
      const stuck = "iwlwifi: Queue is stuck";

      const result = await Effect.gen(function* () {
        const store = yield* Store;

        yield* store.add([kernel("k0", now - 60_000, stuck)]);
        yield* store.add([
          kernel("k1", now - 3000, opener),
          kernel("k2", now - 3000, "iwlwifi: Start IWL Error Log Dump"),
          kernel("k3", now - 2500, stuck),
          kernel("k4", now - 2500, "ACPI Error: Aborting method"),
        ]);
        // A long dump carries on through the lines already joined.
        yield* store.add([
          kernel("k5", now - 1000, "iwlwifi: Loaded firmware version"),
        ]);

        return (yield* store.issues({ limit: 20 })).map((issue) => ({
          title: issue.title,
          count: issue.count,
        }));
      }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

      expect(result).toHaveLength(3);
      expect(result).toEqual(
        expect.arrayContaining([
          { title: Issue.fromEvent(kernel("t", 0, opener)).title, count: 3 },
          { title: Issue.fromEvent(kernel("t", 0, stuck)).title, count: 2 },
          {
            title: Issue.fromEvent(
              kernel("t", 0, "ACPI Error: Aborting method"),
            ).title,
            count: 1,
          },
        ]),
      );
    });

    // The only test on a real database file, so it waits on the disk. CI
    // builds and lints alongside it, which once held it past bun's default 5s.
    test("merges stored issues that only ever happen in another's bursts", async () => {
      const line = (id: string, timestamp: number, message: string) =>
        Event.Event.cases.LogError.make({
          id,
          host: "desktop",
          source: "journal",
          timestamp,
          severity: "err",
          identifier: "pipewire",
          message,
        });

      const opener = Issue.fromEvent(line("t", 0, "negotiation failed"));
      const inBurst = Issue.fromEvent(line("t", 0, "format: S16LE"));
      const alone = Issue.fromEvent(line("t", 0, "property: rate"));

      // Sent out of order, so ingest can't see the bursts and the migration
      // has to: the later lines arrive before the first.
      const { merged, result } = await Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const filename = `${yield* fs.makeTempDirectoryScoped()}/triage.db`;

        yield* Effect.gen(function* () {
          const store = yield* Store;

          yield* store.add([line("a1", now - 1000, "property: rate")]);
          yield* store.add([
            line("b1", now - 9500, "format: S16LE"),
            line("a2", now - 9400, "property: rate"),
          ]);
          yield* store.add([line("o1", now - 10_000, "negotiation failed")]);
        }).pipe(Effect.provide(Store.layerFile(filename)));

        const merged = yield* mergeBursts().pipe(
          Effect.provide(SqliteClient.layer({ filename })),
        );

        const result = yield* Effect.gen(function* () {
          const store = yield* Store;

          return {
            counts: yield* counts,
            redirected: Option.map(
              yield* store.review(inBurst.id, 1),
              (review) => review.issue.id,
            ),
          };
        }).pipe(Effect.provide(Store.layerFile(filename)));

        return { merged, result };
      }).pipe(
        Effect.scoped,
        Effect.provide(BunServices.layer),
        Effect.runPromise,
      );

      expect(merged).toBe(1);
      expect(result.counts).toEqual({
        [opener.id]: 2,
        [alone.id]: 2,
      });
      expect(result.redirected).toEqual(Option.some(opener.id));
    }, 30_000);
  });

  const warning = (identifier: string, lastSeen: number) => ({
    host: "omarchy",
    bootId: "boot",
    identifier,
    template: "slow reply",
    example: "slow reply",
    count: 1,
    firstSeen: lastSeen,
    lastSeen,
  });

  test("counts warnings and sends only those for programs with an issue", async () => {
    const result = await Effect.gen(function* () {
      const store = yield* Store;
      const now = Date.now();

      yield* store.record("journal", [], "c1", [
        warning("bluetoothd", now - 2000),
        warning("bluetoothd", now - 1000),
        warning("kdeconnectd", now - 1000),
        warning("bluetoothd", now - 8 * 24 * 60 * 60 * 1000),
      ]);

      const beforeIssue = yield* store.pendingWarnings("server", 10);

      yield* store.record("journal", [log("1", now)], "c2");

      const pending = yield* store.pendingWarnings("server", 10);

      yield* store.warningsUploaded("server", pending.versions);

      const sent = yield* store.pendingWarnings("server", 10);

      yield* store.record("journal", [], "c3", [warning("bluetoothd", now)]);

      const changed = yield* store.pendingWarnings("server", 10);
      const [issue] = yield* store.issues({ limit: 1 });

      yield* store.setStatus(issue?.id ?? "", "muted", { by: "cli" });

      const muted = yield* store.pendingWarnings("server", 10);
      const detail = yield* store.issue(issue?.id ?? "", 1);

      return { beforeIssue, pending, sent, changed, muted, detail };
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    expect(result.beforeIssue.warnings).toEqual([]);
    expect(result.pending.warnings).toMatchObject([
      { identifier: "bluetoothd", count: 2 },
    ]);
    expect(result.sent.warnings).toEqual([]);
    expect(result.changed.warnings).toMatchObject([
      { identifier: "bluetoothd", count: 3 },
    ]);
    expect(result.muted.warnings).toEqual([]);
    expect(Option.map(result.detail, (detail) => detail.warnings)).toEqual(
      Option.some([
        {
          host: "omarchy",
          template: "slow reply",
          example: "slow reply",
          count: 3,
          firstSeen: expect.any(Number),
          lastSeen: expect.any(Number),
        },
      ]),
    );
  });

  test("keeps sent warnings only for programs with an open issue", async () => {
    const result = await Effect.gen(function* () {
      const store = yield* Store;

      yield* store.add([log("1", 10)]);

      const kept = yield* store.addWarnings([
        warning("bluetoothd", 10),
        warning("kdeconnectd", 10),
      ]);

      yield* store.addWarnings([{ ...warning("bluetoothd", 20), count: 5 }]);

      const [issue] = yield* store.issues({ limit: 1 });

      return { kept, detail: yield* store.issue(issue?.id ?? "", 1) };
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    expect(result.kept).toBe(1);
    expect(Option.map(result.detail, (detail) => detail.warnings)).toEqual(
      Option.some([
        {
          host: "omarchy",
          template: "slow reply",
          example: "slow reply",
          count: 5,
          firstSeen: 20,
          lastSeen: 20,
        },
      ]),
    );
  });
});

const now = Date.now();

const error = (
  id: string,
  program: string,
  options: {
    readonly host?: string;
    readonly message?: string;
    readonly timestamp?: number;
  } = {},
) =>
  Event.Event.cases.LogError.make({
    id,
    host: options.host ?? "omarchy",
    source: "journal",
    timestamp: options.timestamp ?? now,
    severity: "err",
    identifier: program,
    message: options.message ?? `${program} broke`,
  });

const crash = (unit: string) =>
  Event.Event.cases.Crash.make({
    id: "crash",
    host: "omarchy",
    source: "journal",
    timestamp: now,
    severity: "crit",
    unit,
    message: "app crashed",
    executable: "/usr/bin/app",
    signal: "SIGSEGV",
    frames: [{ function: "main", module: "app" }],
  });

const failure = (unit: string, id: string, timestamp: number) =>
  Event.Event.cases.UnitFailure.make({
    id,
    host: "omarchy",
    source: "journal",
    timestamp,
    severity: "err",
    unit,
    result: "core-dump",
    message: `${unit} failed`,
  });

const warned = (identifier: string, unit?: string) => ({
  host: "omarchy",
  bootId: "boot",
  identifier,
  ...(unit !== undefined && { unit }),
  template: `${identifier} is slow`,
  example: `${identifier} is slow`,
  count: 1,
  firstSeen: now,
  lastSeen: now,
});

const issueOf = (event: Event.Event) => Issue.fromEvent(event).id;

const decision = (issueId: string) => ({
  issueId,
  model: "decider",
  issueCount: 1,
  worth: 0.9,
  severity: 0.5,
  cause: "bug",
  answers: "{}",
});

const suggestion = (
  issueId: string,
  model: string,
  events: ReadonlyArray<Event.Event>,
) => ({
  issueId,
  model,
  issueCount: 1,
  text: "Turn it off and on",
  evidence: JSON.stringify(events.map(({ host, id }) => ({ host, id }))),
});

/** A store in a file of its own, to read what's really in it. */
const withFile = <A, E>(
  use: (filename: string) => Effect.Effect<A, E, Store | FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const filename = `${yield* fs.makeTempDirectoryScoped()}/server.db`;

    return yield* use(filename).pipe(Effect.provide(Store.layerFile(filename)));
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise);

describe("Store deletes", () => {
  test("removes every row a merged issue owns, and only its warnings", async () => {
    const first = error("a", "alpha", { timestamp: now - 1000 });
    const second = error("b", "beta");
    const other = error("c", "gamma");

    const result = await withFile((filename) =>
      Effect.gen(function* () {
        const store = yield* Store;

        yield* store.add([first, second, other]);
        yield* store.addWarnings([
          warned("alpha"),
          warned("beta"),
          warned("alpha", "gamma"),
          warned("gamma"),
        ]);

        const { id } = yield* store.merge(
          [issueOf(first), issueOf(second)],
          "test",
        );

        yield* store.addNote(id, "A note", "test");
        yield* store.label(id, true);
        yield* store.saveDecision(decision(id), "test");
        yield* store.saveSuggestion(suggestion(id, "model", [first]), "test");

        const { versions } = yield* store.pendingWarnings("http://server", 10);

        yield* store.warningsUploaded("http://server", versions);

        const events = yield* store.deleteIssue(id);
        const db = new Database(filename, { readonly: true });

        const left = [
          "events",
          "event_tallies",
          "issue_fingerprints",
          "issue_redirects",
          "rule_splits",
          "decisions",
          "suggestions",
          "labels",
          "notes",
        ].filter(
          (table) =>
            db.query(`SELECT 1 FROM ${table} WHERE issue_id = ?`).all(id)
              .length > 0,
        );

        const warnings = db
          .query("SELECT identifier, unit FROM warnings ORDER BY identifier")
          .all();

        const uploads = db.query("SELECT * FROM warning_uploads").all().length;

        db.close();

        return {
          events,
          left,
          warnings,
          uploads,
          issue: yield* store.review(id, 1),
          other: yield* store.review(issueOf(other), 1),
        };
      }),
    );

    expect(result.events).toBe(2);
    expect(result.left).toEqual([]);
    expect(result.warnings).toEqual([
      { identifier: "alpha", unit: "gamma" },
      { identifier: "gamma", unit: "" },
    ]);
    expect(result.uploads).toBe(2);
    expect(Option.isNone(result.issue)).toBe(true);
    expect(Option.isSome(result.other)).toBe(true);
  });

  test("starts a new issue with nothing carried over, whatever answers late", async () => {
    const event = error("a", "alpha");
    const id = issueOf(event);

    const review = await Effect.gen(function* () {
      const store = yield* Store;

      yield* store.add([event]);
      yield* store.label(id, true);
      yield* store.setStatus(id, "muted", { by: "test" });
      yield* store.deleteIssue(id);

      yield* store.saveDecision(decision(id), "test");
      yield* store.saveSuggestion(suggestion(id, "model", [event]), "test");
      yield* store.add([error("b", "alpha")]);

      return Option.getOrThrow(yield* store.review(id, 5));
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    expect(review.issue.state).toBe("new");
    expect(review.issue.count).toBe(1);
    expect(review.notes).toEqual([]);
    expect(review.decisions).toEqual([]);
    expect(review.suggestions).toEqual([]);
    expect(review.label).toBeUndefined();
  });

  test("works an issue out again from the events that are left", async () => {
    const day = 24 * 60 * 60 * 1000;

    // Seen first, so the merged issue keeps its ID
    const lap = (n: number) =>
      error(`laptop-${n}`, "beta", {
        host: "laptop",
        timestamp: now - 20 * day + n,
      });

    const desk = (n: number) =>
      error(`desktop-${n}`, "alpha", { timestamp: now - 10 * day + n });

    const [beta, later] = [lap(0), lap(1)];
    const [alpha, latest] = [desk(0), desk(7)];

    const result = await Effect.gen(function* () {
      const store = yield* Store;

      yield* store.add([
        beta,
        later,
        ...Array.from({ length: 8 }, (_, n) => desk(n)),
      ]);

      const { id } = yield* store.merge(
        [issueOf(alpha), issueOf(beta)],
        "test",
      );

      const expired = yield* store.expire(now);

      yield* store.saveSuggestion(suggestion(id, "quotes", [latest]), "test");
      yield* store.saveSuggestion(suggestion(id, "other", [beta]), "test");

      const one = yield* store.deleteEvent(id, "omarchy", "desktop-7");

      // One still being written when its event was deleted
      yield* store.saveSuggestion(suggestion(id, "late", [latest]), "test");

      const afterOne = Option.getOrThrow(yield* store.review(id, 20));
      const host = yield* store.deleteHostEvents(id, "omarchy");
      const afterHost = Option.getOrThrow(yield* store.review(id, 20));
      const dropped = yield* store.review(issueOf(alpha), 1);
      const next = yield* store.deleteEvent(id, "laptop", "laptop-0");
      const last = yield* store.deleteEvent(id, "laptop", "laptop-1");

      return {
        id,
        expired,
        one,
        afterOne,
        host,
        afterHost,
        dropped,
        next,
        last,
        gone: yield* store.review(id, 1),
      };
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    expect(result.id).toBe(issueOf(beta));
    expect(result.expired).toBe(3);
    expect(result.one).toEqual({ deleted: 1, issueDeleted: false });
    expect(result.afterOne.issue.count).toBe(9);
    expect(result.afterOne.issue.title).toContain("alpha");
    expect(result.afterOne.suggestions.map(({ model }) => model)).toEqual([
      "other",
    ]);
    // Four still stored, and the three that expired
    expect(result.host).toEqual({ deleted: 7, issueDeleted: false });
    expect(result.afterHost.issue.count).toBe(2);
    expect(result.afterHost.issue.title).toContain("beta");
    expect(result.afterHost.issue.lastSeen).toBe(later.timestamp);
    expect(result.afterHost.fingerprints).toHaveLength(1);
    expect(Option.isNone(result.dropped)).toBe(true);
    expect(result.next).toEqual({ deleted: 1, issueDeleted: false });
    expect(result.last).toEqual({ deleted: 1, issueDeleted: true });
    expect(Option.isNone(result.gone)).toBe(true);
  });

  test("leaves deleted text in neither the database nor its log", async () => {
    const secret = "kingfisher-under-the-bridge";
    const unit = `${secret}.service`;
    // The unit failure's own issue is hidden once a rule joins it to the crash,
    // and it's titled after the unit too
    const event = crash(unit);

    const found = await withFile((filename) =>
      Effect.gen(function* () {
        const store = yield* Store;
        const fs = yield* FileSystem.FileSystem;

        const holds = Effect.forEach([filename, `${filename}-wal`], (path) =>
          Effect.map(fs.readFile(path), (bytes) =>
            Buffer.from(bytes).includes(secret),
          ),
        );

        yield* store.add([failure(unit, "joined", now + 1)]);
        yield* store.add([event, error("b", "beta")]);
        yield* store.addWarnings([warned("app", unit)]);

        const before = yield* holds;

        yield* store.deleteIssue(issueOf(event));

        return { before, after: yield* holds };
      }),
    );

    expect(found.before).toContain(true);
    expect(found.after).toEqual([false, false]);
  });

  test("refuses a merged issue's old link, and unmerges from a deleted one", async () => {
    const crashed = crash("app.service");
    const joined = failure("app.service", "joined", now + 1);
    const alone = failure("app.service", "alone", now - 60_000);

    const merged = [
      error("a", "alpha", { timestamp: now - 1000 }),
      error("b", "beta"),
    ] as const;

    const result = await Effect.gen(function* () {
      const store = yield* Store;

      yield* store.add([...merged, alone]);
      yield* store.add([crashed, joined]);
      yield* store.merge(merged.map(issueOf), "test");

      const refused = yield* Effect.flip(store.deleteIssue(issueOf(merged[1])));

      // The failure's own issue goes, leaving the one the rule joined
      yield* store.deleteIssue(issueOf(alone));

      const back = yield* store.unmerge(
        issueOf(crashed),
        Issue.fromEvent(joined).fingerprint,
        "test",
      );

      return {
        refused,
        back,
        recreated: Option.getOrThrow(yield* store.review(back, 5)),
      };
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    expect(result.refused).toBeInstanceOf(IssueRedirected);
    expect(result.refused).toMatchObject({ targetId: issueOf(merged[0]) });
    expect(result.back).toBe(issueOf(joined));
    expect(result.recreated.issue.kind).toBe("UnitFailure");
    expect(result.recreated.issue.count).toBe(1);
  });

  test("starts a fresh issue when a freed fingerprint's natural ID is taken by an issue or redirect", async () => {
    const first = error("a1", "alpha", {
      host: "desktop",
      timestamp: now - 20_000,
    });

    const second = error("b1", "beta", {
      host: "laptop",
      timestamp: now - 10_000,
    });

    const recurring = error("a2", "alpha", {
      host: "desktop",
      timestamp: now,
    });

    const burst = error("a3", "alpha", {
      host: "desktop",
      message: "alpha follow-up",
      timestamp: now + 100,
    });

    const earlier = error("c1", "gamma", {
      host: "server",
      timestamp: now - 30_000,
    });

    const takenByIssue = await Effect.gen(function* () {
      const store = yield* Store;
      const kept = issueOf(first);

      yield* store.add([first, second]);
      yield* store.merge([kept, issueOf(second)], "test");
      yield* store.setStatus(kept, "resolved", { by: "test" });
      yield* store.deleteHostEvents(kept, "desktop");
      yield* store.add([recurring, burst]);

      const issues = yield* store.issues({ limit: 10 });
      const old = Option.getOrThrow(yield* store.review(kept, 10));

      return { issues, old };
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    const freshFromIssue = takenByIssue.issues.find(
      (issue) => issue.id !== issueOf(first),
    );

    expect(takenByIssue.issues).toHaveLength(2);
    expect(takenByIssue.old.issue.state).toBe("resolved");
    expect(takenByIssue.old.issue.count).toBe(1);
    expect(takenByIssue.old.fingerprints).toEqual([
      { fingerprint: Issue.fromEvent(second).fingerprint, count: 1 },
    ]);
    expect(freshFromIssue).toMatchObject({
      state: "new",
      count: 2,
      title: Issue.fromEvent(recurring).title,
    });

    const takenByRedirect = await Effect.gen(function* () {
      const store = yield* Store;
      const kept = issueOf(first);
      const oldest = issueOf(earlier);

      yield* store.add([earlier, first, second]);
      yield* store.merge([kept, issueOf(second)], "test");

      const unmerged = yield* store.unmerge(
        kept,
        Issue.fromEvent(first).fingerprint,
        "test",
      );

      yield* store.merge([oldest, kept], "test");
      yield* store.deleteIssue(unmerged);
      yield* store.add([recurring]);

      const issues = yield* store.issues({ limit: 10 });
      const created = issues.find((issue) => issue.id !== oldest);

      return {
        issues,
        created,
        redirect: Option.getOrThrow(yield* store.review(kept, 10)).issue.id,
        reviewed:
          created === undefined
            ? undefined
            : Option.getOrThrow(yield* store.review(created.id, 10)).issue.id,
        deleted:
          created === undefined ? 0 : yield* store.deleteIssue(created.id),
      };
    }).pipe(Effect.provide(Store.layerFile(":memory:")), Effect.runPromise);

    expect(takenByRedirect.issues).toHaveLength(2);
    expect(takenByRedirect.created?.id).not.toBe(issueOf(first));
    expect(takenByRedirect.redirect).toBe(issueOf(earlier));
    expect(takenByRedirect.reviewed).toBe(takenByRedirect.created?.id);
    expect(takenByRedirect.deleted).toBe(1);
  });
});

describe("Store merge suggestions", () => {
  // The same words with other punctuation, so each two of these are suggested.
  // Far enough apart that no rule joins them as one log burst
  const failing = (id: string, end: string, age: number) =>
    error(id, "sync", {
      message: `Couldn't sync the repository${end}`,
      timestamp: now - age * 60_000,
    });

  const first = failing("a", ":", 1);
  const second = failing("b", "", 2);
  const third = failing("c", "!", 3);

  const suggested = (id: string) =>
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.suggestMerges;
      const review = Option.getOrThrow(yield* store.review(id, 1));

      return review.mergeSuggestions.map((other) => other.id).toSorted();
    });

  test("never suggests a dismissed pair again, merged or unmerged", async () => {
    const result = await withFile(() =>
      Effect.gen(function* () {
        const store = yield* Store;

        yield* store.add([first, second, third]);
        const before = yield* suggested(issueOf(second));

        yield* store.dismissMergeSuggestion(
          issueOf(first),
          issueOf(second),
          "test",
        );
        const dismissed = yield* suggested(issueOf(second));

        // The dismissed one joins the third, which the second still matches
        yield* store.merge([issueOf(first), issueOf(third)], "test");
        const merged = yield* suggested(issueOf(second));

        yield* store.unmerge(
          issueOf(third),
          Issue.fromEvent(first).fingerprint,
          "test",
        );
        const unmerged = yield* suggested(issueOf(first));

        return { before, dismissed, merged, unmerged };
      }),
    );

    expect(result).toEqual({
      before: [issueOf(first), issueOf(third)].toSorted(),
      dismissed: [issueOf(third)],
      merged: [],
      // Unmerging dismisses the two it split, and the earlier dismissal holds
      unmerged: [],
    });
  });

  test("deletes an issue's suggestions with it, those merged into it too", async () => {
    const oldest = failing("d", "?", 4);

    const left = await withFile((filename) =>
      Effect.gen(function* () {
        const store = yield* Store;

        yield* store.add([first, second, third, oldest]);
        yield* store.suggestMerges;
        yield* store.dismissMergeSuggestion(
          issueOf(first),
          issueOf(second),
          "test",
        );
        yield* store.merge([issueOf(first), issueOf(oldest)], "test");
        yield* store.deleteIssue(issueOf(oldest));

        using db = new Database(filename, { readonly: true });

        return db
          .query<{ issue_a: string; issue_b: string }, []>(
            "SELECT issue_a, issue_b FROM merge_suggestions",
          )
          .all();
      }),
    );

    expect(left.map((row) => [row.issue_a, row.issue_b])).toEqual([
      [issueOf(second), issueOf(third)].toSorted(),
    ]);
  });
});

describe("Store container levels", () => {
  test("resolves containers' warnings and regroups the other log errors, losing nothing a person did", async () => {
    // Stored as placeholders, whose fingerprints stand for the old ones, then
    // given their real messages
    const lines: ReadonlyArray<
      readonly [id: string, program: string, was: string, message: string]
    > = [
      ["warned", "caddy", "one", "level=warn slow upstream"],
      ["muted", "caddy", "two", "level=warn retrying"],
      ["worth", "caddy", "three", "level=warn disk slow"],
      ["noted", "caddy", "four", "level=info cache miss"],
      ["mixed-warn", "caddy", "five", "level=warn closing"],
      ["mixed-error", "caddy", "five", "upstream exploded"],
      ["expired", "caddy", "six", "level=warn dropped"],
      ["early", "app", "seven", "sync failed at 2026-12-24T14:03:45Z"],
      ["late", "app", "eight", "sync failed at 2026-12-25T09:10:11Z"],
      ["kept", "app", "nine", "push failed at 2026-12-24T14:03:45Z"],
      ["apart", "app", "ten", "push failed at 2026-12-25T09:10:11Z"],
    ];

    const events = lines.map(([id, program, was], index) =>
      error(id, program, {
        message: was,
        timestamp: now - (lines.length - index) * 10_000,
      }),
    );

    const issueFor = (id: string) =>
      issueOf(events.find((event) => event.id === id) ?? error(id, id));

    const snapshot = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      return {
        issues: yield* sql<{
          id: string;
          status: string;
          count: number;
          title: string;
        }>`SELECT id, status, count, title FROM issues ORDER BY first_seen`,
        notes: yield* sql<{ issue_id: string; created_by: string | null }>`
          SELECT issue_id, created_by FROM notes ORDER BY rowid
        `,
        labels: yield* sql`SELECT * FROM labels ORDER BY issue_id`,
        redirects: yield* sql`SELECT * FROM issue_redirects ORDER BY id`,
        events: yield* sql`
          SELECT id, issue_id, fingerprint FROM events ORDER BY id
        `,
        tallies: yield* sql`SELECT * FROM event_tallies ORDER BY fingerprint`,
        fingerprints: yield* sql`
          SELECT * FROM issue_fingerprints ORDER BY fingerprint
        `,
      };
    });

    const { first, second, joined } = await withFile((filename) =>
      Effect.gen(function* () {
        const store = yield* Store;
        const database = SqliteClient.layer({ filename });

        yield* store.add(events);
        yield* store.setStatus(issueFor("muted"), "muted", { by: "cli" });
        yield* store.label(issueFor("worth"), true);
        yield* store.addNote(issueFor("noted"), "Looking at it", "cli");
        yield* store.label(issueFor("late"), false);
        yield* store.addNote(issueFor("late"), "Seen it", "cli");
        yield* store.addNote(
          issueFor("apart"),
          `Unmerged from ${issueFor("kept")}`,
          "cli",
        );

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;

          for (const [id, , , message] of lines) {
            yield* sql`
              UPDATE events SET data = json_set(data, '$.message', ${message})
              WHERE id = ${id}
            `;
          }

          // Three expired events of a line still stored, and some of one that
          // no stored event speaks for
          yield* sql`
            INSERT INTO event_tallies (issue_id, fingerprint, host, count,
              first_seen, last_seen)
            SELECT issue_id, fingerprint, host, 3, timestamp, timestamp
            FROM events WHERE id = 'late'
            UNION ALL
            SELECT issue_id, 'log|caddy|gone', host, 2, timestamp, timestamp
            FROM events WHERE id = 'expired'
          `;
          yield* sql`
            UPDATE issues SET count = count + 3
            WHERE id = ${issueFor("late")}
          `;
          yield* sql`
            UPDATE issues SET count = count + 2
            WHERE id = ${issueFor("expired")}
          `;

          yield* settleContainerLevels().pipe(sql.withTransaction);
        }).pipe(Effect.provide(database));

        const first = yield* snapshot.pipe(Effect.provide(database));

        yield* settleContainerLevels().pipe(Effect.provide(database));

        const second = yield* snapshot.pipe(Effect.provide(database));

        yield* store.add([
          error("next", "app", {
            message: "sync failed at 2027-01-01T00:00:00Z",
          }),
        ]);

        return {
          first,
          second,
          joined: yield* snapshot.pipe(Effect.provide(database)),
        };
      }),
    );

    const statuses = (state: typeof first) =>
      Object.fromEntries(
        state.issues.map((issue) => [issue.id, [issue.status, issue.count]]),
      );

    expect(statuses(first)).toEqual({
      [issueFor("warned")]: ["resolved", 1],
      [issueFor("muted")]: ["muted", 1],
      [issueFor("worth")]: ["open", 1],
      [issueFor("noted")]: ["open", 1],
      [issueFor("mixed-warn")]: ["open", 2],
      [issueFor("expired")]: ["open", 3],
      // Merged into the one seen first, with the expired events counted
      [issueFor("early")]: ["open", 5],
      [issueFor("kept")]: ["open", 1],
      [issueFor("apart")]: ["open", 1],
    });
    expect(
      first.issues.find((issue) => issue.id === issueFor("early"))?.title,
    ).toBe("app: sync failed at <timestamp>");
    expect(first.redirects).toEqual([
      { id: issueFor("late"), issue_id: issueFor("early") },
    ]);
    expect(first.labels).toContainEqual(
      expect.objectContaining({ issue_id: issueFor("early"), worth: 0 }),
    );
    expect(first.notes).toContainEqual({
      issue_id: issueFor("early"),
      created_by: "cli",
    });
    expect(first.notes).toContainEqual({
      issue_id: issueFor("warned"),
      created_by: "server",
    });
    expect(second).toEqual(first);
    expect(statuses(joined)).toEqual({
      ...statuses(first),
      [issueFor("early")]: ["open", 6],
    });
  }, 30_000);
});
