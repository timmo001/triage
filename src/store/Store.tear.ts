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

const names = ["colon", "comma", "crash", "failure"] as const;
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
 * is close enough behind the first to join it as a burst. A failure is just
 * behind the crash in its slot, so a rule joins it to that.
 */
const eventOf = (name: Name, machine: Machine, slot: number): Event.Event => {
  const shared = {
    id: `${name}-${slot}`,
    host: machine,
    source: "journal",
  } as const;

  switch (name) {
    case "crash":
      return Event.Event.cases.Crash.make({
        ...shared,
        timestamp: timeOf(slot) + 40_000,
        severity: "crit",
        unit: "app.service",
        message: "app crashed",
        executable: "/usr/bin/app",
        signal: "SIGSEGV",
        frames: [{ function: "connect", module: "app" }],
      });
    case "failure":
      return Event.Event.cases.UnitFailure.make({
        ...shared,
        timestamp: timeOf(slot) + 41_000,
        severity: "err",
        unit: "app.service",
        result: "core-dump",
        message: "app.service failed",
      });
    default:
      return Event.Event.cases.LogError.make({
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
  }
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
  readonly tallied: ReadonlyArray<{
    readonly fingerprint: string;
    readonly issue_id: string;
  }>;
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
  /** The issues the latest actions deleted, by the store's own answers. */
  readonly deleted: ReadonlyArray<string>;
  /** Whether a model has read events and not saved its fix yet. */
  readonly reading: boolean;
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
  deleted: Array<string>;
  /** The issue a model is writing a fix for, and the events it read. */
  reading: { readonly issueId: string; readonly evidence: string } | null;
}

const open = (): App => ({
  runtime: makeRuntime(),
  before: null,
  look: null,
  round: [],
  ledger: 0,
  deleted: [],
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
        app.deleted.push(action.id);

        return deleted;
      }

      case "deleteEvent": {
        const { deleted, issueDeleted } = yield* store.deleteEvent(
          action.id,
          action.machine,
          action.event,
        );

        app.ledger -= deleted;

        if (issueDeleted) app.deleted.push(action.id);

        return deleted;
      }

      case "deleteHost": {
        const { deleted, issueDeleted } = yield* store.deleteHostEvents(
          action.id,
          action.machine,
        );

        app.ledger -= deleted;

        if (issueDeleted) app.deleted.push(action.id);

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

      case "save": {
        const { reading } = app;

        if (reading === null) return 0;

        app.reading = null;

        yield* store.saveSuggestion(
          {
            ...reading,
            model: "suggester",
            issueCount: 1,
            text: "Turn it off and on",
          },
          "tear",
        );

        return 1;
      }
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
        .query<Look["tallied"][number], []>(
          "SELECT DISTINCT fingerprint, issue_id FROM event_tallies ORDER BY fingerprint, issue_id",
        )
        .all(),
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
      Effect.all([store.review(id, 1), store.events(id, page)]),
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
      app.deleted = [];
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
      deleted: [...app.deleted],
      reading: app.reading !== null,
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

const fingerprints = names.map((name) => ({
  name,
  fingerprint: Issue.fromEvent(eventOf(name, "desktop", 0)).fingerprint,
}));

/**
 * Mostly events no issue has the fingerprint of, as when one was deleted, then
 * new ones, and repeats least. Failures are all on one host, or few would have
 * a crash to join.
 */
const adds = (snap: Snap): Array<Choice<Act>> => {
  const stored = new Set(snap.events.map(keyOf));

  return fingerprints.flatMap(({ name, fingerprint }) => {
    const owned = snap.owners.some(
      (owner) => owner.fingerprint === fingerprint,
    );

    const on = name === "failure" ? machines.slice(0, 1) : machines;

    return on.flatMap((machine) =>
      [oldSlots, [1], newSlots].map((slots) => {
        const isRepeat = slots.every((slot) =>
          stored.has(keyOf(eventOf(name, machine, slot))),
        );

        return choice<Act>(
          { op: "add", name, machine, slots },
          isRepeat ? 1 : owned ? 4 : 9,
        );
      }),
    );
  });
};

/** What each issue holds of a fingerprint, stored or expired, once each. */
const held = (look: Look) => [
  ...new Map(
    [...look.events, ...look.tallied].map(
      ({ fingerprint, issue_id }) =>
        [`${issue_id} ${fingerprint}`, { id: issue_id, fingerprint }] as const,
    ),
  ).values(),
];

const choices = (snap: Snap): Array<Choice<Act>> => {
  const ids = snap.listed.map(({ id }) => id);

  const owners = new Map(
    snap.owners.map(({ fingerprint, issue_id }) => [fingerprint, issue_id]),
  );

  const leadsTo = new Map(
    snap.redirects.map(({ id, issue_id }) => [id, issue_id]),
  );

  const holds = held(snap);

  return [
    ...adds(snap),
    ...pairsOf(ids).map((pair) => choice<Act>({ op: "merge", ids: pair }, 12)),
    ...snap.owners.flatMap(({ fingerprint, issue_id: id }) =>
      snap.owners.some(
        (other) => other.issue_id === id && other.fingerprint !== fingerprint,
      )
        ? [choice<Act>({ op: "unmerge", id, fingerprint }, 16)]
        : [],
    ),
    // What a rule joined to another issue than its own, mostly once that's all
    // the issue has
    ...holds.flatMap(({ id, fingerprint }) =>
      owners.get(fingerprint) === id
        ? []
        : [
            choice<Act>(
              { op: "unmerge", id, fingerprint },
              holds.some(
                (part) => part.id === id && part.fingerprint !== fingerprint,
              )
                ? 2
                : 30,
            ),
          ],
    ),
    choice<Act>({ op: "suggest" }, 4),
    ...pairsOf(ids).map((pair) => choice<Act>({ op: "dismiss", ids: pair }, 2)),
    ...snap.pairs.flatMap(({ issue_a, issue_b, status }) =>
      status === "dismissed" &&
      [issue_a, issue_b].every((id) => ids.includes(leadsTo.get(id) ?? id))
        ? [choice<Act>({ op: "restore", ids: [issue_a, issue_b] })]
        : [],
    ),
    // A merged issue's ID leads to the one it joined, except to delete
    ...[...ids, ...snap.redirects.map(({ id }) => id)].map((id) =>
      choice<Act>({ op: "deleteIssue", id }),
    ),
    // The latest event is one a fix is based on. Mostly from an issue with few
    // left, as more goes with a fingerprint's last one
    ...snap.details.flatMap(({ id, count, events }) =>
      [...new Set([events.at(0), events.at(-1)])].flatMap((key) => {
        const [machine, event] = key?.split("/") ?? [];

        return machine === undefined || event === undefined
          ? []
          : [
              choice<Act>(
                { op: "deleteEvent", id, machine, event },
                count > 3 ? 1 : 8,
              ),
            ];
      }),
    ),
    ...snap.listed.flatMap(({ id, hosts }) =>
      hosts.map((machine) => choice<Act>({ op: "deleteHost", id, machine }, 4)),
    ),
    choice<Act>({ op: "expire" }, 4),
    ...ids.map((id) => choice<Act>({ op: "read", id }, 3)),
    ...(snap.reading ? [choice<Act>({ op: "save" }, 10)] : []),
  ];
};

export default test<Act, undefined, { store: typeof store }>({
  id: "store-issues",
  maxSteps: 60,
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

      // Two at once can leave one with nothing to act on, which it says. One
      // alone can only be refused for deleting a merged issue's ID
      const mergedAway =
        action.op === "deleteIssue" &&
        before?.redirects.some(({ id }) => id === action.id) === true;

      assert(
        round.length > 1
          ? reply.ok || !["StoreError", "Defect"].includes(reply.error)
          : mergedAway
            ? !reply.ok && reply.error === "IssueRedirected"
            : reply.ok,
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

    if (before !== null) {
      const live = new Set(before.issues.map(({ id }) => id));

      const led = new Map(
        before.redirects.map(({ id, issue_id }) => [id, issue_id]),
      );

      // By the issues its IDs led to before the round or lead to now, as the
      // other action can have merged or unmerged one on either side of it
      const isRestored = (pair: readonly [string, string]) =>
        round.some(
          ({ action }) =>
            action.op === "restore" &&
            [(id: string) => led.get(id) ?? id, current].some(
              (lead) =>
                action.ids.map(lead).sort().join() ===
                pair.map(lead).sort().join(),
            ),
        );

      const holds = held(before);

      // Started again under the same ID, it's another issue. One with nothing
      // left goes with a delete, or the unmerge that took the last of it
      const removed = (id: string) =>
        snap.deleted.includes(id) ||
        round.some(
          ({ action }) =>
            (isDelete(action) || action.op === "unmerge") &&
            (!ids.has(current(id)) ||
              !holds.some(
                (part) =>
                  part.id === id &&
                  !(
                    action.op === "unmerge" &&
                    action.id === id &&
                    action.fingerprint === part.fingerprint
                  ),
              )),
        );

      for (const { issue_a, issue_b, status } of before.pairs) {
        const pair = [issue_a, issue_b] as const;
        // A merge in the same round moves the pair to the issue it kept
        const [a = "", b = ""] = pair.map(current).sort();

        if (
          status !== "dismissed" ||
          !pair.every((id) => live.has(id)) ||
          a === b ||
          isRestored(pair) ||
          [...pair, a, b].some(removed)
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
    const somewhere = new Set(
      [...snap.events, ...snap.tallied].map(({ fingerprint }) => fingerprint),
    );

    for (const { fingerprint, issue_id } of snap.owners) {
      assert(
        somewhere.has(fingerprint),
        "fingerprint-has-events",
        `${fingerprint}: ${issue_id}`,
      );
    }

    // Merging, unmerging and adding can give a fingerprint another owner
    if (
      before !== null &&
      round.some(({ action }) => isDelete(action)) &&
      !round.some(({ action }) =>
        ["add", "merge", "unmerge"].includes(action.op),
      )
    ) {
      for (const { fingerprint, issue_id } of before.owners) {
        assert(
          !somewhere.has(fingerprint) ||
            snap.deleted.includes(issue_id) ||
            owners.get(fingerprint) === issue_id,
          "delete-keeps-fingerprint-owner",
          `${fingerprint}: ${issue_id}`,
        );
      }
    }

    for (const { id, count, held } of snap.issues) {
      expect(count, "count-is-what-it-holds").toEqual(held);

      // One is kept empty only while a rule holds its events in another
      assert(
        count > 0 ||
          snap.owners.some(
            (owner) =>
              owner.issue_id === id && somewhere.has(owner.fingerprint),
          ),
        "empty-issue-has-events-elsewhere",
        id,
      );
    }

    for (const { issue_id } of snap.tallied) {
      assert(ids.has(issue_id), "tally-has-issue", issue_id);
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

    if (snap.issues.some(({ count }) => count === 0)) {
      w.collect("issue joined elsewhere", "case");
    }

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
