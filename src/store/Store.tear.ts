/**
 * A tear model of the store's issues: events coming in, again and after
 * they're gone, issues merging, unmerging and being deleted, old events
 * expiring, and suggestions made, dismissed and saved late, in step or two at
 * once. It checks what the store shows and holds, never how it got there.
 */
import { Database } from "bun:sqlite";
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { BunServices } from "@effect/platform-bun";
import { Event, Issue } from "@timmo001/effect-triage";
import {
  Cause,
  Effect,
  Exit,
  FileSystem,
  Layer,
  ManagedRuntime,
  Option,
} from "effect";
import { TestClock } from "effect/testing";
import { Store } from "./Store.js";

const minute = 60_000;
const day = 24 * 60 * minute;
const now = Date.UTC(2026, 11, 31);

const names = ["colon", "comma", "crash"] as const;
const machines = ["desktop", "laptop"] as const;

type Name = (typeof names)[number];

type Machine = (typeof machines)[number];

/** Two more than an issue keeps of a fingerprint once they're old enough. */
const oldSlots = [0, 1, 2, 3, 4, 5, 6];
const newSlots = [7];

const timeOf = (slot: number) =>
  slot < oldSlots.length
    ? now - 100 * day + slot * minute
    : now - slot * minute;

/**
 * The same host, name and slot is always the same event. The two errors share
 * every word, so they can be suggested as one, and every other time the second
 * is close enough behind the first to join it as a burst.
 */
const eventOf = (name: Name, machine: Machine, slot: number): Event.Event => {
  const shared = {
    id: `${name}-${slot}`,
    host: machine,
    source: "journal",
  } as const;

  return name === "crash"
    ? Event.Event.cases.Crash.make({
        ...shared,
        timestamp: timeOf(slot) + 40_000,
        severity: "crit",
        unit: "app.service",
        message: "app crashed",
        executable: "/usr/bin/app",
        signal: "SIGSEGV",
        frames: [{ function: "connect", module: "app" }],
      })
    : Event.Event.cases.LogError.make({
        ...shared,
        timestamp:
          timeOf(slot) +
          (name === "colon" ? 0 : slot % 2 === 0 ? 20_000 : 1000),
        severity: "err",
        identifier: "app",
        message:
          name === "colon"
            ? "connect failed: socket closed"
            : "connect failed, socket closed",
      });
};

type Act =
  | {
      op: "add";
      name: Name;
      machine: Machine;
      slots: ReadonlyArray<number>;
    }
  | { op: "merge"; ids: ReadonlyArray<string> }
  | { op: "unmerge"; id: string; fingerprint: string }
  | { op: "suggest" }
  | { op: "dismiss"; ids: readonly [string, string] }
  | { op: "restore"; ids: readonly [string, string] }
  | { op: "deleteIssue"; id: string }
  | { op: "deleteEvent"; id: string; machine: string; event: string }
  | { op: "deleteHost"; id: string; machine: string }
  | { op: "expire" }
  | { op: "read"; id: string }
  | { op: "save" };

/** What an action came to: a number when it counts something. */
type Reply =
  | { readonly ok: true; readonly count: number }
  | { readonly ok: false; readonly error: string; readonly why: string };

interface EventRow {
  readonly host: string;
  readonly id: string;
  readonly issue_id: string;
  readonly fingerprint: string;
  readonly rule: string | null;
}

interface PairRow {
  readonly issue_a: string;
  readonly issue_b: string;
  readonly status: string;
}

interface Listed {
  readonly id: string;
  readonly count: number;
  readonly firstSeen: number;
  readonly lastSeen: number;
  readonly hosts: ReadonlyArray<string>;
}

interface Look {
  /** What the store shows. */
  readonly listed: ReadonlyArray<Listed>;
  readonly details: ReadonlyArray<{
    readonly id: string;
    readonly count: number;
    readonly expired: number;
    readonly events: ReadonlyArray<string>;
    readonly onHosts: number;
  }>;
  readonly total: number;
  readonly onHosts: number;
  /** What it holds, read from a copy of its database. */
  readonly issues: ReadonlyArray<{
    readonly id: string;
    readonly count: number;
    readonly held: number;
  }>;
  readonly redirects: ReadonlyArray<{
    readonly id: string;
    readonly issue_id: string;
  }>;
  readonly owners: ReadonlyArray<{
    readonly fingerprint: string;
    readonly issue_id: string;
  }>;
  readonly events: ReadonlyArray<EventRow>;
  readonly tallied: ReadonlyArray<string>;
  readonly pairs: ReadonlyArray<PairRow>;
  readonly fixes: ReadonlyArray<{
    readonly issue_id: string;
    readonly evidence: string;
  }>;
}

interface Snap extends Look {
  /** The look before the latest actions, and what they came to. */
  readonly before: Look | null;
  readonly round: ReadonlyArray<{
    readonly action: Act;
    readonly reply: Reply;
  }>;
  /** The events ever stored, less those deleted, by the store's own answers. */
  readonly ledger: number;
}

const keyOf = (event: { readonly host: string; readonly id: string }) =>
  `${event.host}/${event.id}`;

// Set before the store opens, or it prunes once for every day since 1970
const clock = Layer.effectDiscard(TestClock.setTime(now)).pipe(
  Layer.provideMerge(TestClock.layer()),
);

const makeRuntime = () =>
  ManagedRuntime.make(
    Store.layerFile(":memory:").pipe(
      Layer.provideMerge(clock),
      Layer.provideMerge(BunServices.layer),
    ),
  );

interface App {
  readonly runtime: ReturnType<typeof makeRuntime>;
  before: Look | null;
  look: Look | null;
  round: Array<{ readonly action: Act; readonly reply: Reply }>;
  ledger: number;
  /** The issue a model is writing a fix for, and the events it read. */
  reading: { readonly issueId: string; readonly evidence: string } | null;
}

const open = (): App => ({
  runtime: makeRuntime(),
  before: null,
  look: null,
  round: [],
  ledger: 0,
  reading: null,
});

const perform = (app: App, action: Act) =>
  Effect.gen(function* () {
    const store = yield* Store;

    switch (action.op) {
      case "add": {
        const added = yield* store.add(
          action.slots.map((slot) =>
            eventOf(action.name, action.machine, slot),
          ),
        );

        app.ledger += added;

        return added;
      }

      case "merge":
        return (yield* store.merge(action.ids, "tear")).merged.length;
      case "unmerge":
        yield* store.unmerge(action.id, action.fingerprint, "tear");

        return 1;
      case "suggest":
        return yield* store.suggestMerges;
      case "dismiss":
        yield* store.dismissMergeSuggestion(...action.ids, "tear");

        return 1;
      case "restore":
        yield* store.restoreMergeSuggestion(...action.ids);

        return 1;
      case "deleteIssue": {
        const deleted = yield* store.deleteIssue(action.id);

        app.ledger -= deleted;

        return deleted;
      }

      case "deleteEvent": {
        const { deleted } = yield* store.deleteEvent(
          action.id,
          action.machine,
          action.event,
        );

        app.ledger -= deleted;

        return deleted;
      }

      case "deleteHost": {
        const { deleted } = yield* store.deleteHostEvents(
          action.id,
          action.machine,
        );

        app.ledger -= deleted;

        return deleted;
      }

      case "expire":
        return yield* store.expire(now - 90 * day);
      case "read": {
        const review = yield* store.review(action.id, 2);

        if (Option.isNone(review)) return 0;

        const events = review.value.events.map(({ host, id }) => ({
          host,
          id,
        }));

        app.reading = {
          issueId: review.value.issue.id,
          evidence: JSON.stringify(events),
        };

        return events.length;
      }

      case "save":
        if (app.reading === null) return 0;

        yield* store.saveSuggestion(
          {
            ...app.reading,
            model: "suggester",
            issueCount: 1,
            text: "Turn it off and on",
          },
          "tear",
        );

        return 1;
    }
  });

const readCopy = (filename: string) => {
  const db = new Database(filename, { readonly: true });

  try {
    return {
      issues: db
        .query<Look["issues"][number], []>(
          `SELECT id, count,
            (SELECT COUNT(*) FROM events WHERE issue_id = issues.id)
              + (SELECT coalesce(SUM(tallies.count), 0)
                FROM event_tallies AS tallies WHERE issue_id = issues.id) AS held
          FROM issues ORDER BY id`,
        )
        .all(),
      redirects: db
        .query<Look["redirects"][number], []>(
          "SELECT id, issue_id FROM issue_redirects ORDER BY id",
        )
        .all(),
      owners: db
        .query<Look["owners"][number], []>(
          "SELECT fingerprint, issue_id FROM issue_fingerprints ORDER BY fingerprint",
        )
        .all(),
      events: db
        .query<EventRow, []>(
          "SELECT host, id, issue_id, fingerprint, rule FROM events ORDER BY host, id",
        )
        .all(),
      tallied: db
        .query<{ issue_id: string }, []>(
          "SELECT DISTINCT issue_id FROM event_tallies ORDER BY issue_id",
        )
        .all()
        .map((row) => row.issue_id),
      pairs: db
        .query<PairRow, []>(
          "SELECT issue_a, issue_b, status FROM merge_suggestions ORDER BY issue_a, issue_b",
        )
        .all(),
      fixes: db
        .query<Look["fixes"][number], []>(
          `SELECT issue_id, json_extract(value, '$.host') || '/'
            || json_extract(value, '$.id') AS evidence
          FROM suggestions, json_each(suggestions.evidence)
          ORDER BY issue_id, evidence`,
        )
        .all(),
    };
  } finally {
    db.close();
  }
};

/** More than every event there can be. */
const page = { limit: 100, offset: 0 };

const lookAtStore = Effect.gen(function* () {
  const store = yield* Store;
  const fs = yield* FileSystem.FileSystem;
  const listed = yield* store.issues({ limit: 100 });

  const details = yield* Effect.forEach(listed, ({ id }) =>
    Effect.map(
      Effect.all([store.review(id, 100), store.events(id, page)]),
      ([review, events]) =>
        Option.map(Option.all([review, events]), ([detail, all]) => ({
          id,
          count: detail.issue.count,
          expired: all.expired,
          events: all.events.map(keyOf),
          onHosts: detail.hosts.reduce((sum, { count }) => sum + count, 0),
        })),
    ),
  );

  const { total } = yield* store.issueCounts({});
  const hosts = yield* store.hosts;

  const filename = `${yield* fs.makeTempDirectoryScoped()}/copy.db`;

  yield* store.copyTo(filename);

  return {
    listed: listed
      .map(({ id, count, firstSeen, lastSeen, hosts: on }) => ({
        id,
        count,
        firstSeen,
        lastSeen,
        hosts: on.toSorted(),
      }))
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
    details: details.flatMap(Option.toArray),
    total,
    onHosts: hosts.reduce((sum, { events }) => sum + events, 0),
    ...readCopy(filename),
  };
}).pipe(Effect.scoped);

const store = host<App, Act, Reply, Snap>({
  open,
  act: async (app, action) => {
    // The first action since the last look starts a round
    if (app.look !== null) {
      app.before = app.look;
      app.look = null;
      app.round = [];
    }

    const exit = await app.runtime.runPromiseExit(perform(app, action));

    const reply: Reply = Exit.match(exit, {
      onSuccess: (count) => ({ ok: true, count }),
      onFailure: (cause) => {
        const error = Option.getOrUndefined(Cause.findErrorOption(cause));

        return {
          ok: false,
          error: error?._tag ?? "Defect",
          why: Cause.pretty(cause).split("\n").slice(0, 3).join(" "),
        };
      },
    });

    app.round.push({ action, reply });

    return reply;
  },
  observe: async (app) => {
    app.look ??= await app.runtime.runPromise(lookAtStore);

    return {
      ...app.look,
      before: app.before,
      round: [...app.round],
      ledger: app.ledger,
    };
  },
  close: (app) => app.runtime.dispose(),
});

const isDelete = ({ op }: Act) =>
  op === "deleteIssue" || op === "deleteEvent" || op === "deleteHost";

/** Every two of these, once. */
const pairsOf = (ids: ReadonlyArray<string>) =>
  ids.flatMap((first, index) =>
    ids.slice(index + 1).map((second) => [first, second] as const),
  );

const adds: ReadonlyArray<Choice<Act>> = names.flatMap((name) =>
  machines.flatMap((machine) => [
    choice<Act>({ op: "add", name, machine, slots: oldSlots }, 2),
    ...[1, ...newSlots].map((slot) =>
      choice<Act>({ op: "add", name, machine, slots: [slot] }),
    ),
  ]),
);

const choices = (snap: Snap): Array<Choice<Act>> => {
  const ids = snap.listed.map(({ id }) => id);

  return [
    ...adds,
    ...pairsOf(ids).map((pair) => choice<Act>({ op: "merge", ids: pair }, 4)),
    ...snap.owners.flatMap(({ fingerprint, issue_id: id }) =>
      snap.owners.some(
        (other) => other.issue_id === id && other.fingerprint !== fingerprint,
      )
        ? [choice<Act>({ op: "unmerge", id, fingerprint }, 4)]
        : [],
    ),
    choice<Act>({ op: "suggest" }, 4),
    ...pairsOf(ids).map((pair) => choice<Act>({ op: "dismiss", ids: pair }, 2)),
    ...snap.pairs.flatMap(({ issue_a, issue_b, status }) =>
      status === "dismissed"
        ? [choice<Act>({ op: "restore", ids: [issue_a, issue_b] })]
        : [],
    ),
    // A merged issue's ID leads to the one it joined, except to delete
    ...[...ids, ...snap.redirects.map(({ id }) => id)].map((id) =>
      choice<Act>({ op: "deleteIssue", id }, 2),
    ),
    // The latest event is one a fix is based on
    ...snap.details.flatMap(({ id, events }) =>
      [...new Set([events.at(0), events.at(-1)])].flatMap((key) => {
        const [machine, event] = key?.split("/") ?? [];

        return machine === undefined || event === undefined
          ? []
          : [choice<Act>({ op: "deleteEvent", id, machine, event })];
      }),
    ),
    ...snap.listed.flatMap(({ id, hosts }) =>
      hosts.map((machine) => choice<Act>({ op: "deleteHost", id, machine })),
    ),
    choice<Act>({ op: "expire" }, 4),
    ...ids.map((id) => choice<Act>({ op: "read", id }, 2)),
    choice<Act>({ op: "save" }, 4),
  ];
};

export default test<Act, undefined, { store: typeof store }>({
  id: "store-issues",
  maxSteps: 20,
  concurrency: 2,
  hosts: { store },
  choices: (w) => choices(w.snapshots.store),
  act: (w, action) => {
    w.hosts.store.send(action);
  },
  check: (w) => {
    const snap = w.snapshots.store;
    const { before, round } = snap;
    const ids = new Set(snap.issues.map(({ id }) => id));

    const leadsTo = new Map(
      snap.redirects.map(({ id, issue_id }) => [id, issue_id]),
    );

    const current = (id: string) => leadsTo.get(id) ?? id;

    for (const { action, reply } of round) {
      w.collect(`${action.op}${reply.ok ? "" : ` ${reply.error}`}`, "action");

      // Two at once can leave one with nothing to act on, which it says
      assert(
        reply.ok || !["StoreError", "Defect"].includes(reply.error),
        "store-never-fails",
        JSON.stringify({ action, reply }),
      );
    }

    // Ids
    for (const { id, issue_id } of snap.redirects) {
      assert(!ids.has(id), "id-is-issue-or-redirect", id);
      assert(
        ids.has(issue_id),
        "redirect-leads-to-issue",
        `${id}: ${issue_id}`,
      );
    }

    const owners = new Map(
      snap.owners.map(({ fingerprint, issue_id }) => [fingerprint, issue_id]),
    );

    expect(owners.size, "fingerprint-in-one-issue").toEqual(snap.owners.length);

    for (const { fingerprint, issue_id } of snap.owners) {
      assert(
        ids.has(issue_id),
        "fingerprint-has-issue",
        `${fingerprint}: ${issue_id}`,
      );
    }

    for (const event of snap.events) {
      assert(ids.has(event.issue_id), "event-has-issue", keyOf(event));

      assert(
        event.rule !== null || owners.get(event.fingerprint) === event.issue_id,
        "event-with-its-fingerprint",
        `${keyOf(event)} is in ${event.issue_id}`,
      );
    }

    expect(
      snap.details.flatMap(({ events }) => events).sort(),
      "event-in-one-issue",
    ).toEqual(snap.events.map(keyOf).sort());

    if (before !== null && round.every(({ action }) => action.op === "add")) {
      assert(
        before.issues.every(({ id }) => ids.has(id)) &&
          before.redirects.every(
            ({ id, issue_id }) => current(id) === issue_id,
          ),
        "add-keeps-ids",
        "adding events changed what an id leads to",
      );
    }

    // Suggestions
    for (const { issue_a, issue_b, status } of snap.pairs) {
      assert(
        ids.has(current(issue_a)) && ids.has(current(issue_b)),
        "pair-has-issues",
        `${issue_a} ${issue_b} ${status}`,
      );

      assert(
        status !== "open" || (ids.has(issue_a) && ids.has(issue_b)),
        "open-pair-has-issues",
        `${issue_a} ${issue_b}`,
      );
    }

    const stored = new Set(snap.events.map(keyOf));

    for (const { issue_id, evidence } of snap.fixes) {
      assert(ids.has(issue_id), "fix-has-issue", issue_id);
      assert(stored.has(evidence), "fix-has-its-events", evidence);
    }

    if (
      before !== null &&
      !round.some(({ action }) => action.op === "restore" || isDelete(action))
    ) {
      const live = new Set(before.issues.map(({ id }) => id));

      for (const { issue_a, issue_b, status } of before.pairs) {
        const [a = "", b = ""] = [current(issue_a), current(issue_b)].sort();

        if (
          status !== "dismissed" ||
          !live.has(issue_a) ||
          !live.has(issue_b) ||
          a === b
        ) {
          continue;
        }

        assert(
          snap.pairs.some(
            (pair) =>
              pair.issue_a === a &&
              pair.issue_b === b &&
              pair.status === "dismissed",
          ),
          "dismissed-stays-dismissed",
          `${a} ${b}`,
        );
      }
    }

    // Counts
    for (const { id, count, held } of snap.issues) {
      expect(count, "count-is-what-it-holds").toEqual(held);
      assert(count > 0 || !leadsTo.has(id), "empty-issue-has-no-redirect", id);
    }

    for (const id of snap.tallied) {
      assert(ids.has(id), "tally-has-issue", id);
    }

    expect(
      snap.details
        .map(({ id, count }) => ({ id, count }))
        .sort((a, b) => (a.id < b.id ? -1 : 1)),
      "detail-agrees-with-list",
    ).toEqual(snap.listed.map(({ id, count }) => ({ id, count })));

    for (const { count, expired, events, onHosts } of snap.details) {
      expect(events.length + expired, "detail-adds-up").toEqual(count);
      expect(onHosts, "hosts-add-up").toEqual(count);
    }

    const sum = snap.listed.reduce((all, { count }) => all + count, 0);

    expect(snap.total, "total-agrees-with-list").toEqual(snap.listed.length);
    expect(snap.onHosts, "host-totals-agree-with-list").toEqual(sum);
    expect(snap.ledger, "nothing-lost-or-counted-twice").toEqual(sum);

    if (before !== null) {
      const had = new Set(before.events.map(keyOf));

      const isRepeat = (action: Act) =>
        action.op === "add" &&
        action.slots.every((slot) =>
          had.has(keyOf(eventOf(action.name, action.machine, slot))),
        );

      const quiet = new Set(
        round.map(({ action }) =>
          isRepeat(action)
            ? "repeat"
            : ["add", "merge", "unmerge"].includes(action.op) ||
                isDelete(action)
              ? "change"
              : action.op,
        ),
      );

      // A repeat of an event that expires first counts again, as the docs say
      if (
        !quiet.has("change") &&
        !(quiet.has("repeat") && quiet.has("expire"))
      ) {
        const expired = round.some(
          ({ action, reply }) =>
            action.op === "expire" && reply.ok && reply.count > 0,
        );

        if (quiet.has("repeat")) w.collect("repeat", "case");

        if (expired) w.collect("some expired", "case");

        expect(
          snap.listed,
          quiet.has("repeat")
            ? "repeat-changes-nothing"
            : quiet.has("expire")
              ? "expire-changes-no-count"
              : "suggesting-changes-no-count",
        ).toEqual(before.listed);
      }
    }

    const expired = snap.details.some((detail) => detail.expired > 0);
    const merged = snap.redirects.length > 0;

    if (expired) w.collect("holds expired", "case");

    if (merged) w.collect("holds merged", "case");

    if (expired && merged) w.collect("holds expired and merged", "case");

    if (snap.fixes.length > 0) w.collect("holds a fix", "case");

    if (snap.pairs.some(({ status }) => status === "open")) {
      w.collect("holds a suggestion", "case");
    }

    const natural = new Set(
      names.map((name) => Issue.fromEvent(eventOf(name, "desktop", 0)).id),
    );

    if (snap.issues.some(({ id }) => !natural.has(id))) {
      w.collect("issue under another ID", "case");
    }

    if (snap.owners.length > new Set(owners.values()).size && !merged) {
      w.collect("burst joined", "case");
    }
  },
});
