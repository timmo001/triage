import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-bun";
import {
  Api,
  Event,
  Fingerprint,
  Issue,
  Warning,
} from "@timmo001/effect-triage";
import {
  Array as Arr,
  Clock,
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schedule,
  Schema,
} from "effect";
import {
  SqlClient,
  type SqlError,
  SqlSchema,
  type Statement,
} from "effect/sql";
import {
  isKind,
  type Redaction,
  RedactionVault,
  redactDashedIps,
  redactGeneric,
} from "../redact.js";
import * as Suggestions from "./mergeSuggestions.js";
import * as Rules from "./rules.js";
import { isContainerInfoOrWarning } from "../level.js";

export class StoreError extends Schema.TaggedError<StoreError>()("StoreError", {
  cause: Schema.Defect(),
}) {}

export class IssueNotFound extends Schema.TaggedError<IssueNotFound>()(
  "IssueNotFound",
  { issueId: Schema.String },
) {
  override get message() {
    return `There's no issue ${this.issueId}`;
  }
}

/** A delete named an issue that was merged into another, which it won't follow. */
export class IssueRedirected extends Schema.TaggedError<IssueRedirected>()(
  "IssueRedirected",
  { issueId: Schema.String, targetId: Schema.String },
) {
  override get message() {
    return `Issue ${this.issueId} was merged into ${this.targetId}`;
  }
}

export class EventNotFound extends Schema.TaggedError<EventNotFound>()(
  "EventNotFound",
  { issueId: Schema.String, host: Schema.String, eventId: Schema.String },
) {
  override get message() {
    return `Issue ${this.issueId} has no event ${this.eventId} from ${this.host}`;
  }
}

export class HostEventsNotFound extends Schema.TaggedError<HostEventsNotFound>()(
  "HostEventsNotFound",
  { issueId: Schema.String, host: Schema.String },
) {
  override get message() {
    return `Issue ${this.issueId} has no events from ${this.host}`;
  }
}

export class NothingToMerge extends Schema.TaggedError<NothingToMerge>()(
  "NothingToMerge",
  { issueIds: Schema.Array(Schema.String) },
) {
  override get message() {
    return "Pick at least two different issues to merge";
  }
}

export class FingerprintNotFound extends Schema.TaggedError<FingerprintNotFound>()(
  "FingerprintNotFound",
  { issueId: Schema.String, fingerprint: Schema.String },
) {
  override get message() {
    return `Issue ${this.issueId} has no fingerprint ${this.fingerprint}`;
  }
}

export class NothingToUnmerge extends Schema.TaggedError<NothingToUnmerge>()(
  "NothingToUnmerge",
  { issueId: Schema.String },
) {
  override get message() {
    return `Issue ${this.issueId} has only one fingerprint, so there's nothing to unmerge`;
  }
}

/** The issue that issues were merged into, and the IDs that now redirect to it. */
export type Merged = Api.Merged;

/** Which issue's kind and title a merged issue takes: crashes first, as the cause. */
const causeOrder: ReadonlyArray<Issue.Kind> = [
  "Crash",
  "OutOfMemory",
  "UnitFailure",
  "LogError",
];

export interface ListOptions extends Api.IssueFilters {
  /** The most issues to return. */
  readonly limit: number;
  /** How many issues to skip first. */
  readonly offset?: number | undefined;
  readonly state?: ReadonlyArray<Issue.State> | undefined;
  /** What to sort by, the latest seen first by default. */
  readonly sort?: Api.IssueSort | undefined;
  readonly order?: Api.SortOrder | undefined;
  /** Keep issues with the same value together, before sorting. */
  readonly group?: Api.IssueGrouping | undefined;
}

export interface Pending {
  /** Events not yet uploaded, oldest first. */
  readonly events: ReadonlyArray<Event.Event>;
  /** The position to mark as uploaded once they're sent. */
  readonly last: number;
}

export interface PendingWarnings {
  readonly warnings: ReadonlyArray<Warning.Warning>;
  /** Each count's ID and version, to mark as uploaded once they're sent. */
  readonly versions: ReadonlyArray<{
    readonly id: number;
    readonly version: number;
  }>;
}

export const TokenScope = Api.TokenScope;

export type TokenScope = Api.TokenScope;

export const Token = Api.Token;

export type Token = Api.Token;

/** What a decision model made of an issue, for comparing models and labels. */
export type StoredDecision = Api.Decision;

/** Where an issue comes in a list with the most recently seen first. */
export type Position = Pick<Issue.Issue, "lastSeen" | "id">;

/** A language model's suggestion for fixing an issue. */
export type StoredSuggestion = Api.Suggestion;

/** A model's decision on an issue next to the hand label for it. */
export const LabelledDecision = Schema.Struct({
  model: Schema.String,
  /** The probability the model gave that the issue is worth fixing. */
  worth: Schema.Finite,
  /** Whether the issue was labelled worth fixing. */
  label: Schema.BooleanFromBit,
});

export interface LabelledDecision extends Schema.Schema.Type<
  typeof LabelledDecision
> {}

const EventJson = Schema.fromJsonString(Event.Event);

const encodeEvent = Schema.encodeEffect(EventJson);

const IssueRow = Schema.Struct({
  id: Schema.String,
  fingerprint: Schema.String,
  kind: Issue.Kind,
  title: Schema.String,
  first_seen: Schema.Finite,
  last_seen: Schema.Finite,
  count: Schema.Int,
  status: Issue.Status,
  regressed_at: Schema.NullOr(Schema.Finite),
});

/** How long issues stay new, and how long without events before they're quiet. */
interface Windows {
  readonly newMillis: number;
  readonly quietMillis: number;
}

const hours = (name: string, fallback: number) =>
  Config.schema(Schema.Int.check(Schema.isGreaterThan(0)), name).pipe(
    Config.withDefault(fallback / (60 * 60 * 1000)),
    Config.map((value) => value * 60 * 60 * 1000),
  );

/**
 * The state windows from `$TRIAGE_NEW_HOURS` and `$TRIAGE_QUIET_HOURS`, which
 * is also how long an issue stays regressed.
 */
const stateWindows = Config.all({
  newMillis: hours("TRIAGE_NEW_HOURS", Issue.newMillis),
  quietMillis: hours("TRIAGE_QUIET_HOURS", Issue.recentMillis),
});

const state = (
  row: typeof IssueRow.Type,
  now: number,
  windows: Windows,
): Issue.State => {
  if (row.status !== "open") {
    return row.status;
  }

  if (
    row.regressed_at !== null &&
    now - row.regressed_at < windows.quietMillis
  ) {
    return "regressed";
  }

  if (now - row.first_seen < windows.newMillis) {
    return "new";
  }

  return now - row.last_seen < windows.quietMillis ? "ongoing" : "quiet";
};

const toIssue = (
  row: typeof IssueRow.Type,
  now: number,
  windows: Windows,
): Issue.Issue => ({
  id: row.id,
  fingerprint: row.fingerprint,
  kind: row.kind,
  title: row.title,
  firstSeen: row.first_seen,
  lastSeen: row.last_seen,
  count: row.count,
  state: state(row, now, windows),
});

const SummaryRow = Schema.Struct({
  ...IssueRow.fields,
  worth: Schema.NullOr(Schema.Finite),
  label: Schema.NullOr(Schema.BooleanFromBit),
  hosts: Schema.fromJsonString(Schema.Array(Schema.String)),
});

const toSummary = (
  row: typeof SummaryRow.Type,
  now: number,
  windows: Windows,
): Api.IssueSummary =>
  Object.assign(
    toIssue(row, now, windows),
    { hosts: row.hosts },
    row.worth === null ? {} : { worth: row.worth },
    row.label === null
      ? {}
      : { label: row.label ? ("worth" as const) : ("noise" as const) },
  );

const HostCountRow = Schema.Struct({
  host: Schema.String,
  count: Schema.Int,
  first_seen: Schema.Finite,
  last_seen: Schema.Finite,
});

const HostRow = Schema.Struct({
  host: Schema.String,
  events: Schema.Int,
  issues: Schema.Int,
  last_seen: Schema.Finite,
});

const DecisionRow = Schema.Struct({
  model: Schema.String,
  decided_at: Schema.Finite,
  decided_by: Schema.NullOr(Schema.String),
  issue_count: Schema.Int,
  worth: Schema.Finite,
  severity: Schema.Finite,
  cause: Schema.String,
});

const SuggestionRow = Schema.Struct({
  model: Schema.String,
  suggested_at: Schema.Finite,
  suggested_by: Schema.NullOr(Schema.String),
  issue_count: Schema.Int,
  text: Schema.String,
});

const toSuggestion = (row: typeof SuggestionRow.Type): Api.IssueSuggestion => ({
  model: row.model,
  suggestedAt: row.suggested_at,
  by: row.suggested_by,
  issueCount: row.issue_count,
  text: row.text,
});

const NoteRow = Schema.Struct({
  id: Schema.Int,
  created_at: Schema.Finite,
  created_by: Schema.NullOr(Schema.String),
  status: Schema.NullOr(Api.NoteStatus),
  text: Schema.String,
});

const toNote = (row: typeof NoteRow.Type): Api.IssueNote => ({
  id: row.id,
  createdAt: row.created_at,
  by: row.created_by,
  status: row.status,
  text: row.text,
});

/** Who changed an issue's status, and why. */
export interface StatusChange {
  /** The admin, or `cli` or `mcp` on the server's own machine. */
  readonly by: string;
  /** Why, such as what fixed it. */
  readonly note?: string | undefined;
}

/** How merged issues end up: the status, and when each change happened. */
const mergedStatus = (
  rows: ReadonlyArray<{
    readonly status: string;
    readonly resolved_at: number | null;
    readonly regressed_at: number | null;
  }>,
) => {
  const latest = (values: ReadonlyArray<number | null>) =>
    values.reduce<number | null>(
      (max, value) =>
        value !== null && (max === null || value > max) ? value : max,
      null,
    );

  return {
    status:
      ["muted", "open"].find((s) => rows.some((row) => row.status === s)) ??
      "resolved",
    resolvedAt: latest(rows.map((row) => row.resolved_at)),
    regressedAt: latest(rows.map((row) => row.regressed_at)),
  };
};

/**
 * Move an issue's events, decisions, label and suggestions to another issue,
 * keeping the latest decision and suggestion from each model and the latest
 * label, then delete it.
 */
const moveIssue = Effect.fnUntraced(function* (from: string, to: string) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    INSERT INTO decisions (issue_id, model, decided_at, decided_by,
      issue_count, worth, severity, cause, answers)
    SELECT ${to}, model, decided_at, decided_by, issue_count, worth,
      severity, cause, answers
    FROM decisions WHERE issue_id = ${from}
    ON CONFLICT (issue_id, model) DO UPDATE SET
      decided_at = excluded.decided_at, decided_by = excluded.decided_by,
      issue_count = excluded.issue_count, worth = excluded.worth,
      severity = excluded.severity, cause = excluded.cause,
      answers = excluded.answers
    WHERE excluded.decided_at > decisions.decided_at
  `;
  yield* sql`
    INSERT INTO labels (issue_id, worth, labelled_at)
    SELECT ${to}, worth, labelled_at FROM labels WHERE issue_id = ${from}
    ON CONFLICT (issue_id) DO UPDATE SET
      worth = excluded.worth, labelled_at = excluded.labelled_at
    WHERE excluded.labelled_at > labels.labelled_at
  `;
  yield* sql`
    INSERT INTO suggestions (issue_id, model, suggested_at, suggested_by,
      issue_count, text, evidence)
    SELECT ${to}, model, suggested_at, suggested_by, issue_count, text,
      evidence
    FROM suggestions WHERE issue_id = ${from}
    ON CONFLICT (issue_id, model) DO UPDATE SET
      suggested_at = excluded.suggested_at,
      suggested_by = excluded.suggested_by,
      issue_count = excluded.issue_count, text = excluded.text,
      evidence = excluded.evidence
    WHERE excluded.suggested_at > suggestions.suggested_at
  `;
  yield* sql`UPDATE events SET issue_id = ${to} WHERE issue_id = ${from}`;
  yield* sql`DELETE FROM decisions WHERE issue_id = ${from}`;
  yield* sql`DELETE FROM labels WHERE issue_id = ${from}`;
  yield* sql`DELETE FROM suggestions WHERE issue_id = ${from}`;
  yield* sql`DELETE FROM issues WHERE id = ${from}`;
});

/**
 * Merge issues into the issue for a fingerprint, creating it when it doesn't
 * exist. The merged issue is muted if any of them was, open if any was and
 * resolved otherwise, and keeps the latest decision and suggestion from each
 * model and the latest label.
 */
const mergeIssues = Effect.fnUntraced(function* (
  key: string,
  ids: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const next = Fingerprint.issueId(key);
  const sources = ids.filter((id) => id !== next);

  if (sources.length === 0) {
    return;
  }

  const merged = mergedStatus(
    yield* sql<{
      status: string;
      resolved_at: number | null;
      regressed_at: number | null;
    }>`
      SELECT status, resolved_at, regressed_at FROM issues
      WHERE id IN ${sql.in([next, ...sources])}
    `,
  );

  yield* sql`
    INSERT OR IGNORE INTO issues (id, fingerprint, kind, title, first_seen,
      last_seen, count)
    SELECT ${next}, ${key}, kind, title, first_seen, last_seen, count
    FROM issues WHERE id = ${sources[0]}
  `;

  for (const id of sources) {
    yield* moveIssue(id, next);
  }

  yield* sql`
    UPDATE issues SET
      first_seen = (SELECT MIN(timestamp) FROM events WHERE issue_id = ${next}),
      last_seen = (SELECT MAX(timestamp) FROM events WHERE issue_id = ${next}),
      count = (SELECT COUNT(*) FROM events WHERE issue_id = ${next}),
      status = ${merged.status},
      resolved_at = ${merged.resolvedAt},
      regressed_at = ${merged.regressedAt}
    WHERE id = ${next}
  `;
});

/** Merge issues whose fingerprints now map to the same one. */
const mergeGroups = Effect.fnUntraced(function* (
  issues: ReadonlyArray<{ id: string; fingerprint: string }>,
  rekey: (fingerprint: string) => string,
) {
  const groups = Map.groupBy(issues, (issue) => rekey(issue.fingerprint));

  for (const [key, group] of groups) {
    yield* mergeIssues(
      key,
      group.map((issue) => issue.id),
    );
  }
});

/**
 * Merge one issue into another: its fingerprints, notes and redirects, then
 * its events, decisions, label and suggestions, leaving its ID leading to the
 * one it joined. The caller counts the kept issue again.
 */
const absorb = Effect.fnUntraced(function* (from: string, to: string) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE issue_fingerprints SET issue_id = ${to} WHERE issue_id = ${from}`;
  yield* sql`UPDATE notes SET issue_id = ${to} WHERE issue_id = ${from}`;
  yield* sql`UPDATE issue_redirects SET issue_id = ${to} WHERE issue_id = ${from}`;
  yield* moveIssue(from, to);
  yield* sql`INSERT INTO issue_redirects ${sql.insert({ id: from, issue_id: to })}`;
});

/**
 * Count an issue's events again from the events table alone, for the
 * migrations up to `0023_rules`, which run before any event can expire and
 * before `event_tallies` exists.
 */
const recountFromEvents = Effect.fnUntraced(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    UPDATE issues SET
      first_seen = coalesce((SELECT MIN(timestamp) FROM events WHERE issue_id = ${id}), first_seen),
      last_seen = coalesce((SELECT MAX(timestamp) FROM events WHERE issue_id = ${id}), last_seen),
      count = (SELECT COUNT(*) FROM events WHERE issue_id = ${id})
    WHERE id = ${id}
  `;
});

/**
 * Count an issue's events again, after some moved in or out: those still
 * stored and the tallies of those that expired.
 */
const recountIssue = Effect.fnUntraced(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    UPDATE issues SET
      first_seen = coalesce((
        SELECT MIN(seen) FROM (
          SELECT MIN(timestamp) AS seen FROM events WHERE issue_id = ${id}
          UNION ALL
          SELECT MIN(first_seen) FROM event_tallies WHERE issue_id = ${id}
        )
      ), first_seen),
      last_seen = coalesce((
        SELECT MAX(seen) FROM (
          SELECT MAX(timestamp) AS seen FROM events WHERE issue_id = ${id}
          UNION ALL
          SELECT MAX(last_seen) FROM event_tallies WHERE issue_id = ${id}
        )
      ), last_seen),
      count = (SELECT COUNT(*) FROM events WHERE issue_id = ${id})
        + (SELECT coalesce(SUM(count), 0) FROM event_tallies WHERE issue_id = ${id})
    WHERE id = ${id}
  `;
});

/**
 * Move the tallies of an issue's expired events to another issue, adding them
 * to any it has. Only one fingerprint's when given, only those a rule joined
 * with `ruledOnly`, and no longer joined by their rule with `clearRule`, just
 * like the events still stored. Returns how many tallies moved.
 */
const moveTallies = Effect.fnUntraced(function* (move: {
  readonly from: string;
  readonly to: string;
  readonly fingerprint?: string | undefined;
  readonly ruledOnly?: boolean | undefined;
  readonly clearRule?: boolean | undefined;
}) {
  const sql = yield* SqlClient.SqlClient;

  const where = sql.and([
    sql`issue_id = ${move.from}`,
    ...(move.fingerprint === undefined
      ? []
      : [sql`fingerprint = ${move.fingerprint}`]),
    ...(move.ruledOnly === true ? [sql`rule != ''`] : []),
  ]);

  const rule = move.clearRule === true ? sql`''` : sql`rule`;

  yield* sql`
    INSERT INTO event_tallies (issue_id, fingerprint, host, rule, count,
      first_seen, last_seen)
    SELECT ${move.to}, fingerprint, host, ${rule}, SUM(count), MIN(first_seen),
      MAX(last_seen)
    FROM event_tallies WHERE ${where}
    GROUP BY fingerprint, host, ${rule}
    ON CONFLICT (issue_id, fingerprint, host, rule) DO UPDATE SET
      count = count + excluded.count,
      first_seen = min(first_seen, excluded.first_seen),
      last_seen = max(last_seen, excluded.last_seen)
  `;

  const moved =
    yield* sql`DELETE FROM event_tallies WHERE ${where} RETURNING 1`;

  return moved.length;
});

const decodeEvent = Schema.decodeUnknownEffect(EventJson);

const isEventRule = (rule: string | null): rule is Rules.EventRule =>
  rule === "cause" || rule === "systemd";

/** Stored events, leaving out any that no longer decode. */
const toStored = Effect.fnUntraced(function* (
  rows: ReadonlyArray<{
    host: string;
    id: string;
    issue_id: string;
    fingerprint: string;
    rule: string | null;
    data: string;
  }>,
) {
  const stored: Array<Rules.Stored> = [];

  for (const row of rows) {
    const event = yield* Effect.option(decodeEvent(row.data));

    if (Option.isSome(event)) {
      stored.push({
        host: row.host,
        id: row.id,
        issueId: row.issue_id,
        fingerprint: row.fingerprint,
        rule: isEventRule(row.rule) ? row.rule : null,
        event: event.value,
      });
    }
  }

  return stored;
});

/** A host's events from `millis` before `timestamp` to `millis` after, oldest first. */
const eventsAround = Effect.fnUntraced(function* (
  host: string,
  timestamp: number,
  before: number,
  after: number,
) {
  const sql = yield* SqlClient.SqlClient;

  return yield* toStored(
    yield* sql<{
      host: string;
      id: string;
      issue_id: string;
      fingerprint: string;
      rule: string | null;
      data: string;
    }>`
      SELECT host, id, issue_id, fingerprint, rule, data FROM events
      WHERE host = ${host}
        AND timestamp BETWEEN ${timestamp - before} AND ${timestamp + after}
      ORDER BY timestamp, rowid
    `,
  );
});

type StoredFailure = Rules.Stored & {
  readonly event: Extract<Event.Event, { readonly _tag: "UnitFailure" }>;
};

const isFailure = (stored: Rules.Stored): stored is StoredFailure =>
  Event.Event.guards.UnitFailure(stored.event);

/** What the rules moved: each event's new issue, and the issues to count again. */
interface Moves {
  /** Each moved event's issue, by host and event ID. */
  readonly moved: Map<string, string>;
  readonly touched: Set<string>;
}

const eventKey = (host: string, id: string) => `${host}\u0000${id}`;

/**
 * Move an event into an issue by a rule, unless it's there already or a person
 * split its fingerprint out of that issue before.
 */
const moveByRule = Effect.fnUntraced(function* (
  stored: Rules.Stored,
  issueId: string,
  rule: Rules.EventRule,
  moves: Moves,
) {
  const sql = yield* SqlClient.SqlClient;

  if (stored.issueId === issueId) {
    return stored;
  }

  const split = yield* sql`
    SELECT 1 FROM rule_splits
    WHERE fingerprint = ${stored.fingerprint} AND issue_id = ${issueId}
  `;

  if (split.length > 0) {
    return stored;
  }

  yield* sql`
    UPDATE events SET issue_id = ${issueId}, rule = ${rule}
    WHERE host = ${stored.host} AND id = ${stored.id}
  `;

  moves.touched.add(stored.issueId).add(issueId);
  moves.moved.set(eventKey(stored.host, stored.id), issueId);

  return { ...stored, issueId, rule };
});

/**
 * Put a unit failure in the issue of the crash or OOM kill behind it, and
 * systemd's own errors about the unit around then in whichever issue the
 * failure is in.
 */
const settleFailure = Effect.fnUntraced(function* (
  failure: StoredFailure,
  moves: Moves,
) {
  const near = yield* eventsAround(
    failure.host,
    failure.event.timestamp,
    Rules.causeWindowMillis,
    Rules.causeWindowMillis,
  );

  // Read back where it is now, since an earlier rule may have moved it.
  const current = near.find((stored) => stored.id === failure.id) ?? failure;

  const cause =
    current.rule === null ? Rules.causeOf(failure.event, near) : undefined;

  const settled =
    cause === undefined
      ? current
      : yield* moveByRule(current, cause.issueId, "cause", moves);

  for (const stored of near) {
    if (Rules.isSystemdAbout(stored.event, failure.event)) {
      yield* moveByRule(stored, settled.issueId, "systemd", moves);
    }
  }
});

/**
 * Apply the rules for new events: a unit failure joins the crash or OOM kill
 * that caused it, whichever arrived first, and systemd's errors about the unit
 * follow the failure. Returns what moved.
 */
const applyEventRules = Effect.fnUntraced(function* (
  added: ReadonlyArray<Rules.Stored>,
) {
  const failures = new Map<string, StoredFailure>();

  for (const stored of added) {
    if (isFailure(stored)) {
      failures.set(stored.id, stored);
      continue;
    }

    const { event } = stored;

    const isCause =
      (Event.Event.guards.Crash(event) ||
        Event.Event.guards.OutOfMemory(event)) &&
      event.unit !== undefined;

    const isSystemd =
      Event.Event.guards.LogError(event) &&
      event.identifier === "systemd" &&
      event.unit !== undefined;

    if (!isCause && !isSystemd) {
      continue;
    }

    const near = yield* eventsAround(
      stored.host,
      event.timestamp,
      Rules.causeWindowMillis,
      Rules.causeWindowMillis,
    );

    for (const other of near) {
      if (
        isFailure(other) &&
        (isCause
          ? other.rule === null && Rules.isCauseOf(event, other.event)
          : Rules.isSystemdAbout(event, other.event))
      ) {
        failures.set(other.id, other);
      }
    }
  }

  const moves: Moves = { moved: new Map(), touched: new Set() };

  for (const failure of failures.values()) {
    yield* settleFailure(failure, moves);
  }

  return moves;
});

/**
 * The issue a new log error's fingerprint joins as part of a burst: that of
 * the earliest line from the same host and program in the burst window before
 * it, among the batch's earlier lines and those already stored. Undefined
 * when it opens a burst, or isn't a log error.
 */
const burstIssue = Effect.fnUntraced(function* (
  event: Event.Event,
  earlier: ReadonlyArray<{
    readonly event: Event.Event;
    readonly issueId: string;
  }>,
) {
  const program = Rules.burstProgram(event);

  if (program === undefined) {
    return undefined;
  }

  const stored = yield* eventsAround(
    event.host,
    event.timestamp,
    Rules.burstWindowMillis,
    0,
  );

  // Stored lines first, so on a tie with the batch they count as earlier.
  const [leader] = [
    ...stored.map((line) => ({ event: line.event, issueId: line.issueId })),
    ...earlier,
  ]
    .filter(
      (line) =>
        line.event.host === event.host &&
        line.event.timestamp >= event.timestamp - Rules.burstWindowMillis &&
        line.event.timestamp <= event.timestamp &&
        Rules.burstProgram(line.event) === program,
    )
    .sort((a, b) => a.event.timestamp - b.event.timestamp);

  return leader?.issueId;
});

/**
 * Group stored log errors into bursts: lines from the same host and program,
 * each within the burst window of the one before. Then merge each issue whose
 * events all fall in bursts another issue's line opens into that issue, which
 * keeps its title, the burst's first line. Returns how many were merged.
 * Runs once, in the `0023_rules` migration, and is exported for its test.
 */
export const mergeBursts = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Per issue: how many log errors it has, and how many of them sit in a
  // burst opened by each other issue.
  const totals = new Map<string, number>();
  const ledBy = new Map<string, Map<string, number>>();

  const hosts = yield* sql<{ host: string }>`SELECT DISTINCT host FROM events`;

  for (const { host } of hosts) {
    const open = new Map<string, { opener: string; last: number }>();
    let after = Number.NEGATIVE_INFINITY;
    let afterRow = 0;

    while (true) {
      const rows = yield* sql<{
        rowid: number;
        host: string;
        id: string;
        issue_id: string;
        fingerprint: string;
        rule: string | null;
        timestamp: number;
        data: string;
      }>`
        SELECT rowid, host, id, issue_id, fingerprint, rule, timestamp, data
        FROM events
        WHERE host = ${host}
          AND json_extract(data, '$._tag') = 'LogError'
          AND (timestamp > ${after} OR (timestamp = ${after} AND rowid > ${afterRow}))
        ORDER BY timestamp, rowid
        LIMIT 1000
      `;

      const last = rows.at(-1);

      if (last === undefined) {
        break;
      }

      after = last.timestamp;
      afterRow = last.rowid;

      for (const line of yield* toStored(rows)) {
        const program = Rules.burstProgram(line.event);

        if (program === undefined) {
          continue;
        }

        totals.set(line.issueId, (totals.get(line.issueId) ?? 0) + 1);

        const burst = open.get(program);

        if (
          burst === undefined ||
          line.event.timestamp - burst.last > Rules.burstWindowMillis
        ) {
          open.set(program, {
            opener: line.issueId,
            last: line.event.timestamp,
          });
          continue;
        }

        burst.last = line.event.timestamp;

        if (burst.opener !== line.issueId) {
          const counts = ledBy.get(line.issueId) ?? new Map<string, number>();

          counts.set(burst.opener, (counts.get(burst.opener) ?? 0) + 1);
          ledBy.set(line.issueId, counts);
        }
      }
    }
  }

  const counts = new Map(
    (yield* sql<{
      id: string;
      count: number;
    }>`SELECT id, count FROM issues`).map((row) => [row.id, row.count]),
  );

  // Only issues made of nothing but log errors, every one in the same
  // opener's bursts.
  const into = new Map<string, Array<string>>();

  for (const [issueId, openers] of ledBy) {
    const total = totals.get(issueId) ?? 0;

    for (const [opener, inBursts] of openers) {
      if (inBursts === total && counts.get(issueId) === total) {
        into.set(opener, [...(into.get(opener) ?? []), issueId]);
      }
    }
  }

  let merged = 0;

  for (const [kept, ids] of into) {
    const statuses = yield* sql<{
      status: string;
      resolved_at: number | null;
      regressed_at: number | null;
    }>`
      SELECT status, resolved_at, regressed_at FROM issues
      WHERE id IN ${sql.in([kept, ...ids])}
    `;

    const status = mergedStatus(statuses);

    for (const id of ids) {
      yield* sql`
        UPDATE issue_fingerprints SET rule = 'burst' WHERE issue_id = ${id}
      `;
      yield* absorb(id, kept);
    }

    yield* recountFromEvents(kept);
    yield* sql`
      UPDATE issues SET
        status = ${status.status},
        resolved_at = ${status.resolvedAt},
        regressed_at = ${status.regressedAt}
      WHERE id = ${kept}
    `;
    yield* sql`
      INSERT INTO notes ${sql.insert({
        issue_id: kept,
        created_at: yield* Clock.currentTimeMillis,
        created_by: "server",
        status: null,
        text: `Merged ${ids.join(", ")} by rule`,
      })}
    `;

    merged += ids.length;
  }

  return merged;
});

/** The note on an issue that `0025_container_levels` resolves. */
const containerNote =
  "Resolved by Triage: every line in this issue is information or a warning that a container wrote to its error output, not an error. Triage no longer collects these as errors.";

/**
 * Whether every stored event of an issue is a container's info or warning
 * line, reading no further than the first that isn't.
 */
const onlyContainerInfoOrWarning = Effect.fnUntraced(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;
  let after = { timestamp: Number.MIN_SAFE_INTEGER, rowid: 0 };

  while (true) {
    const rows = yield* sql<{
      rowid: number;
      timestamp: number;
      data: string;
    }>`
      SELECT rowid, timestamp, data FROM events
      WHERE issue_id = ${id}
        AND (timestamp, rowid) > (${after.timestamp}, ${after.rowid})
      ORDER BY timestamp, rowid LIMIT 100
    `;

    for (const row of rows) {
      const event = yield* Effect.option(decodeEvent(row.data));

      if (Option.isNone(event) || !isContainerInfoOrWarning(event.value)) {
        return false;
      }
    }

    const end = rows.at(-1);

    if (end === undefined) {
      return true;
    }

    after = end;
  }
});

/**
 * Resolve open issues made only of containers' info and warning lines, and
 * return the IDs of those resolved for it. An issue a person muted, labelled
 * worth fixing or wrote on stays, as does one with expired events that no
 * stored event speaks for.
 */
const resolveContainerLines = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;

  const candidates = yield* sql<{ id: string }>`
    SELECT id FROM issues
    WHERE status = 'open' AND kind = 'LogError'
      AND EXISTS (SELECT 1 FROM events WHERE events.issue_id = issues.id)
      AND NOT EXISTS (
        SELECT 1 FROM labels
        WHERE labels.issue_id = issues.id AND labels.worth = 1
      )
      AND NOT EXISTS (
        SELECT 1 FROM notes
        WHERE notes.issue_id = issues.id AND notes.text != ''
          AND coalesce(notes.created_by, '') != 'server'
      )
      AND NOT EXISTS (
        SELECT 1 FROM event_tallies AS tally
        WHERE tally.issue_id = issues.id AND NOT EXISTS (
          SELECT 1 FROM events
          WHERE events.issue_id = tally.issue_id
            AND events.fingerprint = tally.fingerprint
        )
      )
  `;

  const now = yield* Clock.currentTimeMillis;

  for (const { id } of candidates) {
    if (!(yield* onlyContainerInfoOrWarning(id))) {
      continue;
    }

    yield* sql`
      UPDATE issues SET status = 'resolved', resolved_at = ${now},
        regressed_at = NULL
      WHERE id = ${id}
    `;
    yield* sql`
      INSERT INTO notes ${sql.insert({
        issue_id: id,
        created_at: now,
        created_by: "server",
        status: "resolved",
        text: containerNote,
      })}
    `;
  }

  // Every issue resolved for this, so a second run leaves them alone too
  const resolved = yield* sql<{ id: string }>`
    SELECT id FROM issues
    WHERE status = 'resolved' AND EXISTS (
      SELECT 1 FROM notes
      WHERE notes.issue_id = issues.id AND notes.created_by = 'server'
        AND notes.text = ${containerNote}
    )
  `;

  return new Set(resolved.map(({ id }) => id));
});

/** How many events a fingerprint's became each new one. */
type Became = Map<string, Map<string, number>>;

const countBecame = (became: Became, key: string, fingerprint: string) => {
  const counts = became.get(key) ?? new Map<string, number>();

  counts.set(fingerprint, (counts.get(fingerprint) ?? 0) + 1);
  became.set(key, counts);
};

/** The fingerprint most of them became. */
const mostBecame = (counts: ReadonlyMap<string, number> | undefined) =>
  counts === undefined
    ? undefined
    : [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];

const issueFingerprintKey = (issueId: string, fingerprint: string) =>
  `${issueId}\u0000${fingerprint}`;

/**
 * Work out the log errors' fingerprints again and store them on their events,
 * for every issue but those in `leave`. Returns what each old fingerprint
 * became, over all and in each issue, leaving out those that stay as they are.
 */
const refingerprintEvents = Effect.fnUntraced(function* (
  leave: ReadonlySet<string>,
) {
  const sql = yield* SqlClient.SqlClient;

  // One pass over the table: by its indexes this reads it all out of order
  const groups = (yield* sql<{
    issue_id: string;
    fingerprint: string;
    earliest: number;
    latest: number;
  }>`
    SELECT issue_id, fingerprint, MIN(rowid) AS earliest, MAX(rowid) AS latest
    FROM events NOT INDEXED
    WHERE fingerprint >= 'log|' AND fingerprint < 'log}'
    GROUP BY issue_id, fingerprint
  `).filter((group) => !leave.has(group.issue_id));

  // A group's lines share a template, so its ends show whether it changes
  // without reading every event
  const changing = new Set<string>();

  for (const rowids of Arr.chunksOf(
    groups.flatMap((group) => [group.earliest, group.latest]),
    500,
  )) {
    const rows = yield* sql<{ fingerprint: string; data: string }>`
      SELECT fingerprint, data FROM events WHERE rowid IN ${sql.in(rowids)}
    `;

    for (const row of rows) {
      const event = yield* Effect.option(decodeEvent(row.data));

      if (
        Option.isSome(event) &&
        Fingerprint.fingerprint(event.value) !== row.fingerprint
      ) {
        changing.add(row.fingerprint);
      }
    }
  }

  const became: Became = new Map();
  const becameIn: Became = new Map();

  if (changing.size === 0) {
    return { became, becameIn };
  }

  const changingJson = JSON.stringify([...changing]);
  let last = 0;

  while (true) {
    const rows = yield* sql<{
      rowid: number;
      issue_id: string;
      fingerprint: string;
      data: string;
    }>`
      SELECT rowid, issue_id, fingerprint, data FROM events NOT INDEXED
      WHERE rowid > ${last}
        AND fingerprint IN (SELECT value FROM json_each(${changingJson}))
      ORDER BY rowid LIMIT 1000
    `;

    const end = rows.at(-1);

    if (end === undefined) {
      return { became, becameIn };
    }

    last = end.rowid;

    const moved = new Map<string, Array<number>>();

    for (const row of rows) {
      if (leave.has(row.issue_id)) {
        continue;
      }

      const event = yield* Effect.option(decodeEvent(row.data));

      const next = Option.match(event, {
        onNone: () => row.fingerprint,
        onSome: Fingerprint.fingerprint,
      });

      countBecame(became, row.fingerprint, next);
      countBecame(
        becameIn,
        issueFingerprintKey(row.issue_id, row.fingerprint),
        next,
      );

      if (next !== row.fingerprint) {
        const rowids = moved.get(next) ?? [];

        rowids.push(row.rowid);
        moved.set(next, rowids);
      }
    }

    for (const [fingerprint, rowids] of moved) {
      yield* sql`
        UPDATE events SET fingerprint = ${fingerprint}
        WHERE rowid IN ${sql.in(rowids)}
      `;
    }
  }
});

/**
 * Pairs of issues a person took apart, which a new fingerprint mustn't bring
 * back together.
 */
const keptApart = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;

  const redirects = new Map(
    (yield* sql<{ id: string; issue_id: string }>`
      SELECT id, issue_id FROM issue_redirects
    `).map((row) => [row.id, row.issue_id]),
  );

  const pairs = yield* sql<{ one: string; other: string }>`
    SELECT issue_id AS one, substr(text, length('Unmerged from ') + 1) AS other
    FROM notes
    WHERE text LIKE 'Unmerged from %' AND coalesce(created_by, '') != 'server'
    UNION ALL
    SELECT rule_splits.issue_id AS one, issue_fingerprints.issue_id AS other
    FROM rule_splits
    JOIN issue_fingerprints USING (fingerprint)
  `;

  const apart = new Map<string, Set<string>>();

  for (const pair of pairs) {
    const one = redirects.get(pair.one) ?? pair.one;
    const other = redirects.get(pair.other) ?? pair.other;

    if (one !== other) {
      apart.set(one, (apart.get(one) ?? new Set()).add(other));
      apart.set(other, (apart.get(other) ?? new Set()).add(one));
    }
  }

  return apart;
});

/**
 * Merge issues that share a new fingerprint, as `Store.merge` does, keeping
 * the one seen first.
 */
const mergeSameFault = Effect.fnUntraced(function* (
  ids: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<{
    id: string;
    fingerprint: string;
    kind: Issue.Kind;
    title: string;
    first_seen: number;
    count: number;
    status: string;
    resolved_at: number | null;
    regressed_at: number | null;
  }>`SELECT * FROM issues WHERE id IN ${sql.in(ids)}`;

  const [kept, ...rest] = [...rows].sort(
    (a, b) =>
      a.first_seen - b.first_seen ||
      b.count - a.count ||
      (a.id < b.id ? -1 : 1),
  );

  if (kept === undefined || rest.length === 0) {
    return;
  }

  const cause = rest.reduce(
    (best, row) =>
      causeOrder.indexOf(row.kind) < causeOrder.indexOf(best.kind) ? row : best,
    kept,
  );

  const merged = mergedStatus(rows);

  for (const { id } of rest) {
    yield* absorb(id, kept.id);
    yield* moveTallies({ from: id, to: kept.id });
    yield* sql`
      INSERT OR IGNORE INTO rule_splits (fingerprint, issue_id)
      SELECT fingerprint, ${kept.id} FROM rule_splits WHERE issue_id = ${id}
    `;
    yield* sql`DELETE FROM rule_splits WHERE issue_id = ${id}`;
  }

  yield* sql`
    UPDATE issues SET
      fingerprint = ${cause.fingerprint},
      kind = ${cause.kind},
      title = ${cause.title},
      status = ${merged.status},
      resolved_at = ${merged.resolvedAt},
      regressed_at = ${merged.regressedAt}
    WHERE id = ${kept.id}
  `;
  yield* recountIssue(kept.id);
  yield* sql`
    INSERT INTO notes ${sql.insert({
      issue_id: kept.id,
      created_at: yield* Clock.currentTimeMillis,
      created_by: "server",
      status: null,
      text: `Merged ${rest.map((row) => row.id).join(", ")} as the same fault`,
    })}
  `;
});

/**
 * Group the log errors of every issue but those in `leave` by their new
 * fingerprints, in every table that holds one, merging the issues that now
 * share one.
 */
const regroupLogErrors = Effect.fnUntraced(function* (
  leave: ReadonlySet<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const apart = yield* keptApart();
  const { became, becameIn } = yield* refingerprintEvents(leave);

  const nextIn = (issueId: string, fingerprint: string) =>
    leave.has(issueId)
      ? fingerprint
      : (mostBecame(becameIn.get(issueFingerprintKey(issueId, fingerprint))) ??
        mostBecame(became.get(fingerprint)) ??
        fingerprint);

  const tallies = yield* sql<{ issue_id: string; fingerprint: string }>`
    SELECT DISTINCT issue_id, fingerprint FROM event_tallies
  `;

  for (const tally of tallies) {
    const next = nextIn(tally.issue_id, tally.fingerprint);

    if (next === tally.fingerprint) {
      continue;
    }

    yield* sql`
      INSERT INTO event_tallies (issue_id, fingerprint, host, rule, count,
        first_seen, last_seen)
      SELECT issue_id, ${next}, host, rule, count, first_seen, last_seen
      FROM event_tallies
      WHERE issue_id = ${tally.issue_id}
        AND fingerprint = ${tally.fingerprint}
      ON CONFLICT (issue_id, fingerprint, host, rule) DO UPDATE SET
        count = count + excluded.count,
        first_seen = min(first_seen, excluded.first_seen),
        last_seen = max(last_seen, excluded.last_seen)
    `;
    yield* sql`
      DELETE FROM event_tallies
      WHERE issue_id = ${tally.issue_id}
        AND fingerprint = ${tally.fingerprint}
    `;
  }

  const splits = yield* sql<{ fingerprint: string; issue_id: string }>`
    SELECT fingerprint, issue_id FROM rule_splits
  `;

  for (const split of splits) {
    const next = [...(became.get(split.fingerprint)?.keys() ?? [])];

    for (const fingerprint of next) {
      yield* sql`
        INSERT OR IGNORE INTO rule_splits ${sql.insert({
          fingerprint,
          issue_id: split.issue_id,
        })}
      `;
    }

    if (next.length > 0 && !next.includes(split.fingerprint)) {
      yield* sql`
        DELETE FROM rule_splits
        WHERE fingerprint = ${split.fingerprint}
          AND issue_id = ${split.issue_id}
      `;
    }
  }

  const identities = yield* sql<{ id: string; fingerprint: string }>`
    SELECT id, fingerprint FROM issues
  `;

  for (const issue of identities) {
    const next = nextIn(issue.id, issue.fingerprint);

    if (next !== issue.fingerprint) {
      yield* sql`UPDATE issues SET fingerprint = ${next} WHERE id = ${issue.id}`;
    }
  }

  // Who claims each fingerprint now, and whether by itself or only by a burst
  const owned = yield* sql<{
    fingerprint: string;
    issue_id: string;
    rule: string | null;
  }>`SELECT fingerprint, issue_id, rule FROM issue_fingerprints`;

  const claims = new Map<string, Array<(typeof owned)[number]>>();
  const changed = new Set<string>();
  const stale: Array<string> = [];

  for (const row of owned) {
    const counts = leave.has(row.issue_id)
      ? undefined
      : became.get(row.fingerprint);

    const next = [...(counts?.keys() ?? [row.fingerprint])];

    if (next.some((fingerprint) => fingerprint !== row.fingerprint)) {
      stale.push(row.fingerprint);

      for (const fingerprint of next) {
        changed.add(fingerprint);
      }
    }

    for (const fingerprint of next) {
      const claimed = claims.get(fingerprint) ?? [];

      claimed.push(row);
      claims.set(fingerprint, claimed);
    }
  }

  // Which issues are to be one: those that each have a claim of their own on
  // the same fingerprint. A later line of a burst isn't reason enough.
  const groupOf = new Map<string, Set<string>>();

  const group = (id: string) => groupOf.get(id) ?? new Set([id]);

  for (const fingerprint of changed) {
    const [first, ...others] = (claims.get(fingerprint) ?? []).filter(
      (claim) => claim.rule === null,
    );

    if (first === undefined) {
      continue;
    }

    for (const other of others) {
      const into = group(first.issue_id);
      const from = group(other.issue_id);

      if (
        into.has(other.issue_id) ||
        [...into].some((id) =>
          [...from].some((foreign) => apart.get(id)?.has(foreign) === true),
        )
      ) {
        continue;
      }

      const joined = new Set([...into, ...from]);

      for (const id of joined) {
        groupOf.set(id, joined);
      }
    }
  }

  for (const ids of new Set(groupOf.values())) {
    yield* mergeSameFault([...ids]);
  }

  // Each changed fingerprint goes to one issue: its own claim before a burst's,
  // then the issue seen first
  for (const fingerprints of Arr.chunksOf([...stale, ...changed], 500)) {
    yield* sql`
      DELETE FROM issue_fingerprints
      WHERE ${sql.in("fingerprint", fingerprints)}
    `;
  }

  for (const fingerprint of changed) {
    const claimed = claims.get(fingerprint) ?? [];
    const own = claimed.filter((claim) => claim.rule === null);

    const wanted = (own.length > 0 ? own : claimed).flatMap((claim) => [
      ...group(claim.issue_id),
    ]);

    const [owner] = yield* sql<{ id: string }>`
      SELECT id FROM issues WHERE id IN ${sql.in(wanted)}
      ORDER BY first_seen, count DESC, id LIMIT 1
    `;

    // A claim can be left over from an issue that's gone
    const issueId = owner?.id ?? claimed[0]?.issue_id;

    if (issueId !== undefined) {
      yield* sql`
        INSERT INTO issue_fingerprints ${sql.insert({
          fingerprint,
          issue_id: issueId,
          rule: own.length > 0 ? null : (claimed[0]?.rule ?? null),
        })}
      `;
    }
  }
});

/**
 * Title each log error again from its latest event, but those in `leave`,
 * since titles leave out more of what changes between lines now.
 */
const retitleLogErrors = Effect.fnUntraced(function* (
  leave: ReadonlySet<string>,
) {
  const sql = yield* SqlClient.SqlClient;

  const issues = yield* sql<{
    id: string;
    fingerprint: string;
    title: string;
  }>`SELECT id, fingerprint, title FROM issues WHERE kind = 'LogError'`;

  for (const issue of issues) {
    if (leave.has(issue.id)) {
      continue;
    }

    const [row] = yield* sql<{ data: string }>`
      SELECT data FROM events
      WHERE issue_id = ${issue.id} AND fingerprint = ${issue.fingerprint}
      ORDER BY timestamp DESC LIMIT 1
    `;

    if (row === undefined) {
      continue;
    }

    const event = yield* Effect.option(decodeEvent(row.data));
    const title = Option.map(event, Issue.title);

    if (Option.isSome(title) && title.value !== issue.title) {
      yield* sql`UPDATE issues SET title = ${title.value} WHERE id = ${issue.id}`;
    }
  }
});

/**
 * Containers' lines are read by their own level now, so issues that were only
 * their info and warnings are resolved, and the rest of the log errors grouped
 * and titled by their new fingerprints. What's resolved keeps its old
 * fingerprints: nothing new joins it. Runs once, in the
 * `0025_container_levels` migration, and is exported for its test.
 */
export const settleContainerLevels = Effect.fnUntraced(function* () {
  const resolved = yield* resolveContainerLines();

  yield* regroupLogErrors(resolved);
  yield* retitleLogErrors(resolved);
});

const migrationSteps = {
  "0001_events_and_issues": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE issues (
        id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        first_seen INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        count INTEGER NOT NULL
      )
    `;

    yield* sql`
      CREATE TABLE events (
        host TEXT NOT NULL,
        id TEXT NOT NULL,
        issue_id TEXT NOT NULL REFERENCES issues (id),
        timestamp INTEGER NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (host, id)
      )
    `;

    yield* sql`CREATE INDEX events_issue ON events (issue_id, timestamp)`;

    yield* sql`
      CREATE TABLE cursors (
        source TEXT PRIMARY KEY,
        cursor TEXT NOT NULL
      )
    `;
  }),
  "0002_hosts_and_uploads": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE hosts (
        name TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL
      )
    `;

    yield* sql`
      CREATE TABLE uploads (
        target TEXT PRIMARY KEY,
        last_event INTEGER NOT NULL
      )
    `;
  }),
  "0003_scoped_tokens": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE tokens (
        scope TEXT NOT NULL,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (scope, name)
      )
    `;

    yield* sql`
      INSERT INTO tokens (scope, name, token_hash, created_at)
      SELECT 'host', name, token_hash, created_at FROM hosts
    `;

    yield* sql`DROP TABLE hosts`;
  }),
  "0004_decisions": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE decisions (
        issue_id TEXT NOT NULL REFERENCES issues (id),
        model TEXT NOT NULL,
        decided_at INTEGER NOT NULL,
        issue_count INTEGER NOT NULL,
        worth REAL NOT NULL,
        severity REAL NOT NULL,
        cause TEXT NOT NULL,
        answers TEXT NOT NULL,
        PRIMARY KEY (issue_id, model)
      )
    `;
  }),
  "0005_labels": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE labels (
        issue_id TEXT PRIMARY KEY REFERENCES issues (id),
        worth INTEGER NOT NULL,
        labelled_at INTEGER NOT NULL
      )
    `;
  }),
  "0006_suggestions": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE suggestions (
        issue_id TEXT NOT NULL REFERENCES issues (id),
        model TEXT NOT NULL,
        suggested_at INTEGER NOT NULL,
        issue_count INTEGER NOT NULL,
        text TEXT NOT NULL,
        PRIMARY KEY (issue_id, model)
      )
    `;
  }),
  "0007_suggestion_evidence": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      ALTER TABLE suggestions ADD COLUMN evidence TEXT NOT NULL DEFAULT '[]'
    `;
  }),
  "0008_issue_states": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE issues ADD COLUMN status TEXT NOT NULL DEFAULT 'open'`;
    yield* sql`ALTER TABLE issues ADD COLUMN resolved_at INTEGER`;
    yield* sql`ALTER TABLE issues ADD COLUMN regressed_at INTEGER`;
  }),
  "0009_decided_by": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE decisions ADD COLUMN decided_by TEXT`;
    yield* sql`ALTER TABLE suggestions ADD COLUMN suggested_by TEXT`;
  }),
  // Errors and OOM kills now group per host. Each one's events move to an issue
  // for their host, which keeps the old issue's state, decisions, label and
  // suggestions.
  "0010_per_host_issues": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const pairs = yield* sql<{ id: string; fingerprint: string; host: string }>`
      SELECT DISTINCT issues.id, issues.fingerprint, events.host
      FROM issues JOIN events ON events.issue_id = issues.id
      WHERE issues.kind IN ('LogError', 'OutOfMemory')
    `;

    for (const { id, fingerprint, host } of pairs) {
      const key = `${fingerprint}|${host}`;
      const next = Fingerprint.issueId(key);

      yield* sql`
        INSERT INTO issues (id, fingerprint, kind, title, first_seen, last_seen,
          count, status, resolved_at, regressed_at)
        SELECT ${next}, ${key}, kind, title,
          (SELECT MIN(timestamp) FROM events WHERE issue_id = ${id} AND host = ${host}),
          (SELECT MAX(timestamp) FROM events WHERE issue_id = ${id} AND host = ${host}),
          (SELECT COUNT(*) FROM events WHERE issue_id = ${id} AND host = ${host}),
          status, resolved_at, regressed_at
        FROM issues WHERE id = ${id}
      `;
      yield* sql`
        INSERT INTO decisions (issue_id, model, decided_at, decided_by,
          issue_count, worth, severity, cause, answers)
        SELECT ${next}, model, decided_at, decided_by, issue_count, worth,
          severity, cause, answers
        FROM decisions WHERE issue_id = ${id}
      `;
      yield* sql`
        INSERT INTO labels (issue_id, worth, labelled_at)
        SELECT ${next}, worth, labelled_at FROM labels WHERE issue_id = ${id}
      `;
      yield* sql`
        INSERT INTO suggestions (issue_id, model, suggested_at, suggested_by,
          issue_count, text, evidence)
        SELECT ${next}, model, suggested_at, suggested_by, issue_count, text,
          evidence
        FROM suggestions WHERE issue_id = ${id}
      `;
      yield* sql`
        UPDATE events SET issue_id = ${next}
        WHERE issue_id = ${id} AND host = ${host}
      `;
    }

    for (const id of new Set(pairs.map((pair) => pair.id))) {
      yield* sql`DELETE FROM decisions WHERE issue_id = ${id}`;
      yield* sql`DELETE FROM labels WHERE issue_id = ${id}`;
      yield* sql`DELETE FROM suggestions WHERE issue_id = ${id}`;
      yield* sql`DELETE FROM issues WHERE id = ${id}`;
    }
  }),
  // Crash frames now name their module by its file name, so a crash reported
  // with the module's full path joins the issue for the same crash without it.
  "0011_crash_module_names": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const crashes = yield* sql<{ id: string; fingerprint: string }>`
      SELECT id, fingerprint FROM issues
      WHERE kind = 'Crash' AND fingerprint LIKE '%|/%'
    `;

    yield* mergeGroups(crashes, (fingerprint) =>
      fingerprint
        .split("|")
        .map((part) =>
          part.startsWith("/") ? part.slice(part.lastIndexOf("/") + 1) : part,
        )
        .join("|"),
    );
  }),
  // Errors and OOM kills group across hosts again, like crashes and unit
  // failures, so each one's issues on different hosts merge into one.
  "0012_cross_host_issues": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const issues = yield* sql<{ id: string; fingerprint: string }>`
      SELECT id, fingerprint FROM issues
      WHERE kind IN ('LogError', 'OutOfMemory')
    `;

    yield* mergeGroups(issues, (fingerprint) =>
      fingerprint.slice(0, fingerprint.lastIndexOf("|")),
    );
  }),
  // Issues keep notes and the history of their status. Resolutions and
  // regressions from before then start it, without a note or who did them.
  "0013_notes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE notes (
        id INTEGER PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues (id),
        created_at INTEGER NOT NULL,
        created_by TEXT,
        status TEXT,
        text TEXT NOT NULL
      )
    `;

    yield* sql`CREATE INDEX notes_issue ON notes (issue_id, created_at)`;

    yield* sql`
      INSERT INTO notes (issue_id, created_at, status, text)
      SELECT id, resolved_at, 'resolved', '' FROM issues
      WHERE resolved_at IS NOT NULL
    `;

    yield* sql`
      INSERT INTO notes (issue_id, created_at, status, text)
      SELECT id, regressed_at, 'regressed', '' FROM issues
      WHERE regressed_at IS NOT NULL
    `;
  }),
  // An issue can own several fingerprints, so merged issues keep getting their
  // events, and each event keeps its own fingerprint to unmerge by. A merged
  // issue's ID redirects to the one it joined.
  "0014_issue_fingerprints": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const decodeEvent = Schema.decodeUnknownEffect(EventJson);

    yield* sql`
      CREATE TABLE issue_fingerprints (
        fingerprint TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues (id)
      )
    `;

    yield* sql`CREATE INDEX issue_fingerprints_issue ON issue_fingerprints (issue_id)`;

    yield* sql`
      CREATE TABLE issue_redirects (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues (id)
      )
    `;

    yield* sql`ALTER TABLE events ADD COLUMN fingerprint TEXT NOT NULL DEFAULT ''`;

    yield* sql`
      UPDATE events SET fingerprint = (
        SELECT fingerprint FROM issues WHERE issues.id = events.issue_id
      )
    `;

    // Events merged in by 0011 or 0012 have a fingerprint of their own.
    let last = 0;

    while (true) {
      const rows = yield* sql<{ rowid: number; data: string }>`
        SELECT rowid, data FROM events WHERE rowid > ${last}
        ORDER BY rowid LIMIT 1000
      `;

      if (rows.length === 0) {
        break;
      }

      for (const row of rows) {
        const event = yield* Effect.option(decodeEvent(row.data));

        if (Option.isSome(event)) {
          yield* sql`
            UPDATE events SET fingerprint = ${Fingerprint.fingerprint(event.value)}
            WHERE rowid = ${row.rowid}
          `;
        }
      }

      last = rows.at(-1)?.rowid ?? last;
    }

    // An issue's own fingerprint wins, since that's where ingest sends it now.
    yield* sql`
      INSERT INTO issue_fingerprints (fingerprint, issue_id)
      SELECT fingerprint, id FROM issues
    `;

    yield* sql`
      INSERT OR IGNORE INTO issue_fingerprints (fingerprint, issue_id)
      SELECT DISTINCT fingerprint, issue_id FROM events
    `;

    const owned = yield* sql<{ fingerprint: string; issue_id: string }>`
      SELECT fingerprint, issue_id FROM issue_fingerprints
    `;

    for (const { fingerprint, issue_id } of owned) {
      const id = Fingerprint.issueId(fingerprint);

      if (id !== issue_id) {
        yield* sql`
          INSERT OR IGNORE INTO issue_redirects (id, issue_id)
          SELECT ${id}, ${issue_id}
          WHERE NOT EXISTS (SELECT 1 FROM issues WHERE id = ${id})
        `;
      }
    }
  }),
  // Warning counts for each host, boot, program and template. A host keeps
  // every program's for a while and sends those for programs with an issue;
  // `version` changes with each count, so it knows which to send again.
  "0015_warnings": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE warnings (
        id INTEGER PRIMARY KEY,
        host TEXT NOT NULL,
        boot_id TEXT NOT NULL,
        identifier TEXT NOT NULL,
        unit TEXT NOT NULL,
        template TEXT NOT NULL,
        example TEXT NOT NULL,
        count INTEGER NOT NULL,
        first_seen INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        version INTEGER NOT NULL,
        UNIQUE (host, boot_id, identifier, unit, template)
      )
    `;

    yield* sql`CREATE INDEX warnings_identifier ON warnings (identifier)`;
    yield* sql`CREATE INDEX warnings_unit ON warnings (unit)`;
    yield* sql`CREATE INDEX warnings_last_seen ON warnings (last_seen)`;

    yield* sql`
      CREATE TABLE warning_uploads (
        target TEXT NOT NULL,
        warning_id INTEGER NOT NULL REFERENCES warnings (id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        PRIMARY KEY (target, warning_id)
      )
    `;
  }),
  // For the issues that happened on a host around the same time as another.
  "0016_events_by_host_time": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`CREATE INDEX events_host_time ON events (host, timestamp)`;
  }),
  // Crash frames no longer keep systemd-coredump's n/a as their module, which
  // fingerprinted as `a` once modules were cut to their file name, so such a
  // frame counts as `?`. Each event's new fingerprint goes to the issue that
  // already has it, so its next events still join it, and an issue's own
  // fingerprint changes to match.
  "0017_crash_frames_without_modules": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const decodeEvent = Schema.decodeUnknownEffect(EventJson);
    let last = 0;

    while (true) {
      const rows = yield* sql<{
        rowid: number;
        issue_id: string;
        data: string;
      }>`
        SELECT rowid, issue_id, data FROM events
        WHERE rowid > ${last} AND data LIKE '%"module":"n/a"%'
        ORDER BY rowid LIMIT 1000
      `;

      if (rows.length === 0) {
        break;
      }

      for (const row of rows) {
        const crash = Option.filter(
          yield* Effect.option(decodeEvent(row.data)),
          Event.Event.guards.Crash,
        );

        if (Option.isNone(crash)) {
          continue;
        }

        const event = Event.Event.cases.Crash.make({
          ...crash.value,
          frames: crash.value.frames.map((frame) =>
            frame.module === "n/a"
              ? frame.function === undefined
                ? {}
                : { function: frame.function }
              : frame,
          ),
        });

        const fingerprint = Fingerprint.fingerprint(event);

        yield* sql`
          UPDATE events SET data = ${yield* encodeEvent(event)},
            fingerprint = ${fingerprint}
          WHERE rowid = ${row.rowid}
        `;

        yield* sql`
          INSERT OR IGNORE INTO issue_fingerprints (fingerprint, issue_id)
          VALUES (${fingerprint}, ${row.issue_id})
        `;
      }

      last = rows.at(-1)?.rowid ?? last;
    }

    const issues = yield* sql<{ id: string; fingerprint: string }>`
      SELECT id, fingerprint FROM issues
      WHERE kind = 'Crash' AND '|' || fingerprint || '|' LIKE '%|n/a|%'
    `;

    for (const issue of issues) {
      const [kind, executable, signal, ...frames] =
        issue.fingerprint.split("|");

      const fingerprint = [
        kind,
        executable,
        signal,
        ...frames.map((frame) => (frame === "n/a" ? "?" : frame)),
      ].join("|");

      yield* sql`UPDATE issues SET fingerprint = ${fingerprint} WHERE id = ${issue.id}`;

      yield* sql`
        INSERT OR IGNORE INTO issue_fingerprints (fingerprint, issue_id)
        VALUES (${fingerprint}, ${issue.id})
      `;
    }
  }),
  // Redacted values become tokens, such as <ip:71d0a3c2e94b>, from a key that
  // never leaves this store, and the values behind them are kept here so this
  // machine can show them. Neither is ever uploaded.
  "0018_redactions": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE redaction_key (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        key BLOB NOT NULL
      )
    `;

    yield* sql`
      CREATE TABLE redactions (
        token TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        value TEXT NOT NULL,
        first_seen INTEGER NOT NULL
      )
    `;
  }),
  // Which values behind tokens a host has sent to each server, which it only
  // does for a server on its own network when told to.
  "0019_redaction_uploads": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE redaction_uploads (
        target TEXT NOT NULL,
        token TEXT NOT NULL REFERENCES redactions (token) ON DELETE CASCADE,
        PRIMARY KEY (target, token)
      )
    `;
  }),
  // An entity ID's token only stands for its object ID, since its domain stays
  // in the text, so a value kept as the whole entity ID showed the domain
  // twice. Names, which have spaces or capitals, are left alone.
  "0020_entity_object_ids": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* sql<{ token: string; value: string }>`
      SELECT token, value FROM redactions WHERE kind = 'entity'
    `;

    for (const { token, value } of rows) {
      if (/^[a-z0-9_]+\.[a-z0-9_]+$/.test(value)) {
        yield* sql`
          UPDATE redactions SET value = ${value.slice(value.indexOf(".") + 1)}
          WHERE token = ${token}
        `;
      }
    }
  }),
  // IPv4 addresses written with dashes in a host name, as in Plex's
  // a-b-c-d.<id>.plex.direct, weren't redacted. Stored ones become a plain
  // <ip>, since there's no token to give them now, and each event's new
  // fingerprint goes to the issue that already has it, so its next events,
  // redacted when they're captured, still join it.
  "0021_dashed_ips": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const decodeEvent = Schema.decodeUnknownEffect(EventJson);
    let last = 0;

    while (true) {
      const rows = yield* sql<{
        rowid: number;
        issue_id: string;
        data: string;
      }>`
        SELECT rowid, issue_id, data FROM events
        WHERE rowid > ${last} AND data GLOB '*[0-9]-[0-9]*-[0-9]*-[0-9]*.*'
        ORDER BY rowid LIMIT 1000
      `;

      if (rows.length === 0) {
        break;
      }

      for (const row of rows) {
        const data = redactDashedIps(row.data);

        if (data === row.data) {
          continue;
        }

        const event = yield* Effect.option(decodeEvent(data));

        if (Option.isNone(event)) {
          continue;
        }

        const fingerprint = Fingerprint.fingerprint(event.value);

        yield* sql`
          UPDATE events SET data = ${data}, fingerprint = ${fingerprint}
          WHERE rowid = ${row.rowid}
        `;

        yield* sql`
          INSERT OR IGNORE INTO issue_fingerprints (fingerprint, issue_id)
          VALUES (${fingerprint}, ${row.issue_id})
        `;
      }

      last = rows.at(-1)?.rowid ?? last;
    }

    const warnings = yield* sql<{ id: number; example: string }>`
      SELECT id, example FROM warnings
      WHERE example GLOB '*[0-9]-[0-9]*-[0-9]*-[0-9]*.*'
    `;

    for (const warning of warnings) {
      const example = redactDashedIps(warning.example);

      if (example !== warning.example) {
        yield* sql`UPDATE warnings SET example = ${example} WHERE id = ${warning.id}`;
      }
    }
  }),
  // The hosts an issue happened on, from the index alone, without reading
  // each event. Listing issues, filtering them by host and the hosts summary
  // all read it, where before the host filter read every one of a host's
  // events for every issue.
  "0022_events_by_issue_host": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`CREATE INDEX events_issue_host ON events (issue_id, host, timestamp)`;
  }),
  // Events can join an issue by rule as well as by fingerprint: a unit
  // failure the crash or OOM kill behind it, systemd's errors about the unit
  // the failure, and the lines of a log burst the issue of its first line.
  // A fingerprint split back out of an issue isn't joined to it again.
  "0023_rules": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`ALTER TABLE events ADD COLUMN rule TEXT`;
    yield* sql`ALTER TABLE issue_fingerprints ADD COLUMN rule TEXT`;
    yield* sql`
      CREATE TABLE rule_splits (
        fingerprint TEXT NOT NULL,
        issue_id TEXT NOT NULL,
        PRIMARY KEY (fingerprint, issue_id)
      )
    `;

    const moves: Moves = { moved: new Map(), touched: new Set() };
    let last = 0;

    while (true) {
      const rows = yield* sql<{
        rowid: number;
        host: string;
        id: string;
        issue_id: string;
        fingerprint: string;
        rule: string | null;
        data: string;
      }>`
        SELECT rowid, host, id, issue_id, fingerprint, rule, data FROM events
        WHERE rowid > ${last} AND json_extract(data, '$._tag') = 'UnitFailure'
        ORDER BY rowid LIMIT 1000
      `;

      const end = rows.at(-1);

      if (end === undefined) {
        break;
      }

      last = end.rowid;

      for (const stored of yield* toStored(rows)) {
        if (isFailure(stored)) {
          yield* settleFailure(stored, moves);
        }
      }
    }

    for (const id of moves.touched) {
      yield* recountFromEvents(id);
    }

    yield* mergeBursts();
  }),
  // Events older than the server keeps expire, past a few of each issue's
  // latest for each fingerprint. What they added to an issue stays in a tally
  // per fingerprint, host and the rule they joined by, if any, so counts,
  // first and last seen, hosts, merges and unmerges still add up. The rule is
  // '' rather than null so it can be part of the key.
  "0024_event_tallies": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE event_tallies (
        issue_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        host TEXT NOT NULL,
        rule TEXT NOT NULL DEFAULT '',
        count INTEGER NOT NULL,
        first_seen INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        PRIMARY KEY (issue_id, fingerprint, host, rule)
      )
    `;

    yield* sql`CREATE INDEX event_tallies_host ON event_tallies (host)`;
  }),
  // Containers' info and warnings resolved, and log errors regrouped
  "0025_container_levels": settleContainerLevels(),
  // Pairs of issues that may be the same problem, the lower ID first. No
  // foreign keys, so a decision outlasts its issues being merged away. A rule
  // is left out of a pair dismissed before any rule suggested it.
  "0026_merge_suggestions": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE merge_suggestions (
        issue_a TEXT NOT NULL,
        issue_b TEXT NOT NULL,
        rule TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        created_at INTEGER NOT NULL,
        decided_at INTEGER,
        decided_by TEXT,
        PRIMARY KEY (issue_a, issue_b),
        CHECK (issue_a < issue_b)
      )
    `;

    yield* sql`CREATE INDEX merge_suggestions_b ON merge_suggestions (issue_b)`;
  }),
};

const migrations = SqliteMigrator.fromRecord(migrationSteps);

/** The newest migration this version knows, which a backup can't be past. */
export const latestMigration = Math.max(
  ...Object.keys(migrationSteps).map((key) => Number.parseInt(key, 10)),
);

/** How long a host keeps warning counts, sent or not. */
const warningRetention = 7 * 24 * 60 * 60 * 1000;

/** Redaction tokens, such as `<ip:71d0a3c2e94b>`, as stored text holds them. */
const storedTokens = /<[a-z]+:[0-9a-f]{12}>/g;

/**
 * How long a redaction value is kept before it can be forgotten, since it's
 * written a moment before the event that holds its token.
 */
const pruneGrace = 60 * 60 * 1000;

/** When an open store first forgets unused redaction values, then how often. */
const firstPrune = "10 minutes";

const pruneEvery = "1 day";

/** How many of each issue's latest events for each fingerprint never expire. */
export const keptSamples = 5;

/**
 * How many expired events one transaction folds into tallies and deletes, so
 * an expiry never holds the database for long.
 */
const expireBatch = 5000;

const warningKey = (warning: Warning.Warning) =>
  JSON.stringify([
    warning.host,
    warning.bootId,
    warning.identifier ?? "",
    warning.unit ?? "",
    warning.template,
  ]);

/** Add up occurrences of the same warning, keeping the latest example. */
const sumWarnings = (warnings: ReadonlyArray<Warning.Warning>) => {
  const sums = new Map<string, Warning.Warning>();

  for (const warning of warnings) {
    const key = warningKey(warning);
    const sum = sums.get(key);

    sums.set(
      key,
      sum === undefined
        ? warning
        : Object.assign({}, sum, {
            example:
              warning.lastSeen >= sum.lastSeen ? warning.example : sum.example,
            count: sum.count + warning.count,
            firstSeen: Math.min(sum.firstSeen, warning.firstSeen),
            lastSeen: Math.max(sum.lastSeen, warning.lastSeen),
          }),
    );
  }

  return [...sums.values()];
};

const WarningRow = Schema.Struct({
  id: Schema.Int,
  host: Schema.String,
  boot_id: Schema.String,
  identifier: Schema.String,
  unit: Schema.String,
  template: Schema.String,
  example: Schema.String,
  count: Schema.Int,
  first_seen: Schema.Finite,
  last_seen: Schema.Finite,
  version: Schema.Int,
});

const toWarning = (row: typeof WarningRow.Type): Warning.Warning => ({
  host: row.host,
  bootId: row.boot_id,
  ...(row.identifier !== "" && { identifier: row.identifier }),
  ...(row.unit !== "" && { unit: row.unit }),
  template: row.template,
  example: row.example,
  count: row.count,
  firstSeen: row.first_seen,
  lastSeen: row.last_seen,
});

/** Each host's counts of a warning, added up across boots, most first. */
const issueWarnings = (
  rows: ReadonlyArray<typeof WarningRow.Type>,
): ReadonlyArray<Api.IssueWarning> =>
  sumWarnings(
    rows.map((row) => ({
      host: row.host,
      bootId: "",
      template: row.template,
      example: row.example,
      count: row.count,
      firstSeen: row.first_seen,
      lastSeen: row.last_seen,
    })),
  )
    .sort((a, b) => b.count - a.count || b.lastSeen - a.lastSeen)
    .slice(0, Api.maxIssueWarnings)
    .map(({ host, template, example, count, firstSeen, lastSeen }) => ({
      host,
      template,
      example,
      count,
      firstSeen,
      lastSeen,
    }));

/** The programs the given fingerprints belong to. */
const programsOf = (fingerprints: ReadonlyArray<string>) => [
  ...new Set(
    fingerprints.flatMap((key) => {
      const name = Fingerprint.program(key);

      return name === undefined ? [] : [name];
    }),
  ),
];

/** A store's file in `$XDG_STATE_HOME/triage`, unless `variable` names another. */
const stateFile = (file: string, variable: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const home = yield* Config.String("HOME").pipe(Config.withDefault(""));

    const stateHome = yield* Config.String("XDG_STATE_HOME").pipe(
      Config.withDefault(path.join(home, ".local", "state")),
    );

    return yield* Config.String(variable).pipe(
      Config.withDefault(path.join(stateHome, "triage", file)),
    );
  });

/**
 * Where triage keeps events and the issues they group into. Events are stored
 * once, so reading the same journal entries again changes nothing.
 */
export class Store extends Context.Service<
  Store,
  {
    /** Where reading a source should resume, if it has been read before. */
    cursor(source: string): Effect.Effect<Option.Option<string>, StoreError>;
    /**
     * The key redaction tokens are made with, made the first time it's asked
     * for. It never leaves this store.
     */
    readonly redactionKey: Effect.Effect<Uint8Array, StoreError>;
    /**
     * Keep the values behind redaction tokens, the first one seen for each,
     * so this machine can show them. Returns how many were new. A host only
     * sends its own to a server on its own network when told to.
     */
    remember(
      redactions: ReadonlyArray<Redaction>,
    ): Effect.Effect<number, StoreError>;
    /** The values behind these redaction tokens, leaving out any not kept here. */
    resolve(
      tokens: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyArray<Redaction>, StoreError>;
    /** Up to `limit` values behind tokens not yet sent to `target`. */
    pendingRedactions(
      target: string,
      limit: number,
    ): Effect.Effect<ReadonlyArray<Redaction>, StoreError>;
    /** Mark values behind these tokens as sent to `target`. */
    redactionsUploaded(
      target: string,
      tokens: ReadonlyArray<string>,
    ): Effect.Effect<void, StoreError>;
    /**
     * Forget values behind tokens no stored event or warning holds any more,
     * such as one from a warning's example that a newer one replaced, kept
     * since before `before`. Returns how many were forgotten. Runs by itself
     * every day while the store is open.
     */
    pruneRedactions(before: number): Effect.Effect<number, StoreError>;
    /**
     * Expire events from before `before`, keeping the latest few of each
     * issue's for each fingerprint and those a suggestion was based on. What
     * they added to their issue's counts, first and last seen and hosts stays
     * in a tally. Then gives the freed space back to the disk, switching the
     * database to incremental auto-vacuum the first time. Returns how many
     * events expired.
     */
    expire(before: number): Effect.Effect<number, StoreError>;
    /**
     * Store events, warnings and the cursor after them together, so a source
     * never skips or double counts them. Warnings add to the counts so far,
     * and counts older than a week are dropped. Returns how many events were
     * new.
     */
    record(
      source: string,
      events: ReadonlyArray<Event.Event>,
      cursor: string,
      warnings?: ReadonlyArray<Warning.Warning>,
    ): Effect.Effect<number, StoreError>;
    /** Store events sent by a host. Returns how many events were new. */
    add(events: ReadonlyArray<Event.Event>): Effect.Effect<number, StoreError>;
    /**
     * Store warning counts sent by a host, each replacing the last one for
     * its boot, keeping only those for a program with an issue that isn't
     * muted. Returns how many were kept.
     */
    addWarnings(
      warnings: ReadonlyArray<Warning.Warning>,
    ): Effect.Effect<number, StoreError>;
    issues(
      options: ListOptions,
    ): Effect.Effect<ReadonlyArray<Api.IssueSummary>, StoreError>;
    /** How many issues match the filters, in all and in each state. */
    issueCounts(
      filters: Api.IssueFilters,
    ): Effect.Effect<Api.IssueCounts, StoreError>;
    /** Every host that has sent events, most recently seen first. */
    readonly hosts: Effect.Effect<ReadonlyArray<Api.HostSummary>, StoreError>;
    /**
     * An issue with its latest events, newest first, and the warnings its
     * program logged.
     */
    issue(
      id: string,
      events: number,
    ): Effect.Effect<Option.Option<Api.IssueDetail>, StoreError>;
    /** An issue with its latest events and each model's latest answers. */
    review(
      id: string,
      events: number,
    ): Effect.Effect<Option.Option<Api.IssueReview>, StoreError>;
    /** A page of an issue's events, newest first. */
    events(
      id: string,
      page: { readonly limit: number; readonly offset: number },
    ): Effect.Effect<Option.Option<Api.IssueEvents>, StoreError>;
    /**
     * Other issues in the same fingerprint family as an issue, with their
     * suggested fixes: resolved ones first, then the latest seen.
     */
    similar(
      id: string,
      limit: number,
    ): Effect.Effect<
      Option.Option<ReadonlyArray<Api.SimilarIssue>>,
      StoreError
    >;
    /**
     * Work out which open issues may be the same problem, keeping every pair
     * that was dismissed. Returns how many pairs are suggested.
     */
    readonly suggestMerges: Effect.Effect<number, StoreError>;
    /** Never suggest that two issues are the same again. */
    dismissMergeSuggestion(
      issueId: string,
      otherId: string,
      by: string,
    ): Effect.Effect<void, IssueNotFound | StoreError>;
    /** Take back a dismissal, so the two can be suggested again. */
    restoreMergeSuggestion(
      issueId: string,
      otherId: string,
    ): Effect.Effect<void, IssueNotFound | StoreError>;
    /** Add a token. Returns false when the name is already taken in its scope. */
    addToken(
      scope: TokenScope,
      name: string,
      tokenHash: string,
    ): Effect.Effect<boolean, StoreError>;
    /** The name a token belongs to in a scope, by the token's hash. */
    tokenName(
      scope: TokenScope,
      tokenHash: string,
    ): Effect.Effect<Option.Option<string>, StoreError>;
    /** The tokens in a scope, oldest first. */
    tokens(scope: TokenScope): Effect.Effect<ReadonlyArray<Token>, StoreError>;
    /** Remove a token. Returns false when there was none by that name. */
    removeToken(
      scope: TokenScope,
      name: string,
    ): Effect.Effect<boolean, StoreError>;
    /** Events not yet uploaded to a server. */
    pending(target: string, limit: number): Effect.Effect<Pending, StoreError>;
    /** Mark events up to `last` as uploaded to a server. */
    uploaded(target: string, last: number): Effect.Effect<void, StoreError>;
    /**
     * Warning counts for programs with an issue that isn't muted, which
     * changed since they were last uploaded to a server.
     */
    pendingWarnings(
      target: string,
      limit: number,
    ): Effect.Effect<PendingWarnings, StoreError>;
    /** Mark warning counts as uploaded to a server. */
    warningsUploaded(
      target: string,
      versions: PendingWarnings["versions"],
    ): Effect.Effect<void, StoreError>;
    /**
     * Open issues a model hasn't decided on since they were first seen or
     * last regressed, most recently seen first, from the one after `after`.
     */
    undecided(
      model: string,
      limit: number,
      after?: Position,
    ): Effect.Effect<ReadonlyArray<Issue.Issue>, StoreError>;
    /** How many decisions a model has made since `since`, in milliseconds. */
    decidedSince(
      model: string,
      since: number,
    ): Effect.Effect<number, StoreError>;
    /**
     * Store a model's decision, replacing any earlier one for the issue. `by`
     * is the worker that asked the model, or `server` or `cli`.
     */
    saveDecision(
      decision: StoredDecision,
      by: string,
    ): Effect.Effect<void, StoreError>;
    /** Label an issue by hand, replacing any earlier label. */
    label(
      issueId: string,
      worth: boolean,
    ): Effect.Effect<void, IssueNotFound | StoreError>;
    /**
     * Resolve, mute or reopen an issue, keeping who did it and why in its
     * notes.
     */
    setStatus(
      issueId: string,
      status: Issue.Status,
      change: StatusChange,
    ): Effect.Effect<void, IssueNotFound | StoreError>;
    /** Add a note to an issue. `by` is the admin, or `cli` or `mcp`. */
    addNote(
      issueId: string,
      text: string,
      by: string,
    ): Effect.Effect<void, IssueNotFound | StoreError>;
    /**
     * Merge issues into one: the issue seen first is kept, then the one with
     * more events, then the lower ID. It takes the kind and title
     * of the cause, a crash before an OOM kill, a unit failure or an error,
     * and is muted if any of them was, open if any was and resolved otherwise.
     * Each merged issue's ID redirects to it. `by` is the admin, or `cli` or
     * `mcp`.
     */
    merge(
      issueIds: ReadonlyArray<string>,
      by: string,
    ): Effect.Effect<Merged, IssueNotFound | NothingToMerge | StoreError>;
    /**
     * Move a fingerprint's events out of an issue into an issue of their own,
     * which keeps the issue's status but none of its decisions, label or
     * suggestions. Returns the new issue's ID: the fingerprint's own, unless
     * the issue already has it. When a rule brought the fingerprint's events
     * in without the issue owning it, they go back to the issue that does,
     * and the rule won't join them to this one again. `by` is the admin, or
     * `cli` or `mcp`.
     */
    unmerge(
      issueId: string,
      fingerprint: string,
      by: string,
    ): Effect.Effect<
      string,
      IssueNotFound | FingerprintNotFound | NothingToUnmerge | StoreError
    >;
    /**
     * Delete an issue and everything it owns, freeing its fingerprints. Returns
     * how many events it had, stored and expired.
     */
    deleteIssue(
      issueId: string,
    ): Effect.Effect<number, IssueNotFound | IssueRedirected | StoreError>;
    /**
     * Delete one of an issue's events, and the suggested fixes based on it. An
     * issue left with no events is deleted.
     */
    deleteEvent(
      issueId: string,
      host: string,
      eventId: string,
    ): Effect.Effect<
      Api.DeletedEvents,
      IssueNotFound | IssueRedirected | EventNotFound | StoreError
    >;
    /** The same for all of an issue's events from a host, expired ones too. */
    deleteHostEvents(
      issueId: string,
      host: string,
    ): Effect.Effect<
      Api.DeletedEvents,
      IssueNotFound | IssueRedirected | HostEventsNotFound | StoreError
    >;
    /** Every decision on a labelled issue. */
    labelledDecisions: Effect.Effect<
      ReadonlyArray<LabelledDecision>,
      StoreError
    >;
    /**
     * Open issues `decisionModel` rated at least `worth` that `model` hasn't
     * suggested a fix for yet, most recently seen first, from the one after
     * `after`.
     */
    unsuggested(options: {
      readonly model: string;
      readonly decisionModel: string;
      readonly worth: number;
      readonly limit: number;
      readonly after?: Position | undefined;
    }): Effect.Effect<ReadonlyArray<Issue.Issue>, StoreError>;
    /** How many suggestions a model has made since `since`, in milliseconds. */
    suggestedSince(
      model: string,
      since: number,
    ): Effect.Effect<number, StoreError>;
    /**
     * Store a model's suggestion, replacing any earlier one for the issue,
     * unless an event it was based on is no longer stored.
     * `by` is the worker that asked the model, or `server` or `cli`.
     */
    saveSuggestion(
      suggestion: StoredSuggestion,
      by: string,
    ): Effect.Effect<void, StoreError>;
    /**
     * Write a consistent copy of the whole store to `path`, which mustn't
     * exist yet, while it stays in use.
     */
    copyTo(path: string): Effect.Effect<void, StoreError>;
  }
>()("triage/store/Store") {
  static readonly make = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const windows = yield* stateWindows;

    // Overwrite what's deleted, rather than leaving it readable in the file
    yield* sql`PRAGMA secure_delete = ON`;

    const cursor = Effect.fn("Store.cursor")(
      function* (source: string) {
        const rows = yield* sql<{
          cursor: string;
        }>`SELECT cursor FROM cursors WHERE source = ${source}`;

        return Option.fromNullishOr(rows[0]?.cursor);
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const redactionKey = Effect.gen(function* () {
      const rows = yield* sql<{
        key: Uint8Array;
      }>`SELECT key FROM redaction_key WHERE id = 1`;

      const existing = rows[0]?.key;

      if (existing !== undefined) {
        return existing;
      }

      const key = crypto.getRandomValues(new Uint8Array(32));

      yield* sql`INSERT OR IGNORE INTO redaction_key (id, key) VALUES (1, ${key})`;

      // Another process may have made one first, so read back whichever won.
      const [kept] = yield* sql<{
        key: Uint8Array;
      }>`SELECT key FROM redaction_key WHERE id = 1`;

      return kept?.key ?? key;
    }).pipe(
      Effect.mapError((cause) => new StoreError({ cause })),
      Effect.withSpan("Store.redactionKey"),
    );

    const remember = Effect.fn("Store.remember")(
      function* (redactions: ReadonlyArray<Redaction>) {
        if (!Arr.isReadonlyArrayNonEmpty(redactions)) {
          return 0;
        }

        const now = yield* Clock.currentTimeMillis;

        const added = yield* sql<{ token: string }>`
          INSERT OR IGNORE INTO redactions ${sql.insert(
            Arr.map(redactions, ({ token, kind, value }) => ({
              token,
              kind,
              value,
              first_seen: now,
            })),
          )}
          RETURNING token
        `;

        return added.length;
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const resolve = Effect.fn("Store.resolve")(
      function* (tokens: ReadonlyArray<string>) {
        if (tokens.length === 0) {
          return [];
        }

        const rows = yield* sql<{ token: string; kind: string; value: string }>`
          SELECT token, kind, value FROM redactions
          WHERE ${sql.in("token", tokens)}
        `;

        return rows.flatMap((row) =>
          isKind(row.kind) ? [{ ...row, kind: row.kind }] : [],
        );
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const pendingRedactions = Effect.fn("Store.pendingRedactions")(
      function* (target: string, limit: number) {
        const rows = yield* sql<{ token: string; kind: string; value: string }>`
          SELECT redactions.token, redactions.kind, redactions.value
          FROM redactions
          LEFT JOIN redaction_uploads
            ON redaction_uploads.token = redactions.token
            AND redaction_uploads.target = ${target}
          WHERE redaction_uploads.token IS NULL
          ORDER BY redactions.first_seen, redactions.token
          LIMIT ${limit}
        `;

        return rows.flatMap((row) =>
          isKind(row.kind) ? [{ ...row, kind: row.kind }] : [],
        );
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const redactionsUploaded = Effect.fn("Store.redactionsUploaded")(
      function* (target: string, tokens: ReadonlyArray<string>) {
        if (!Arr.isReadonlyArrayNonEmpty(tokens)) {
          return;
        }

        yield* sql`
          INSERT OR IGNORE INTO redaction_uploads ${sql.insert(
            Arr.map(tokens, (token) => ({ target, token })),
          )}
        `;
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const pruneRedactions = Effect.fn("Store.pruneRedactions")(
      function* (before: number) {
        const candidates = yield* sql<{ token: string }>`
          SELECT token FROM redactions WHERE first_seen < ${before}
        `;

        if (candidates.length === 0) {
          return 0;
        }

        // Every token still held, from events a page at a time and warnings.
        const held = new Set<string>();

        const hold = (text: string) => {
          for (const token of text.match(storedTokens) ?? []) {
            held.add(token);
          }
        };

        let last = 0;

        while (true) {
          const rows = yield* sql<{ rowid: number; data: string }>`
            SELECT rowid, data FROM events WHERE rowid > ${last}
            ORDER BY rowid LIMIT 5000
          `;

          if (rows.length === 0) {
            break;
          }

          for (const row of rows) {
            hold(row.data);
          }

          last = rows.at(-1)?.rowid ?? last;
        }

        const warnings = yield* sql<{
          example: string;
          identifier: string;
          unit: string;
        }>`SELECT example, identifier, unit FROM warnings`;

        for (const warning of warnings) {
          hold(`${warning.example} ${warning.identifier} ${warning.unit}`);
        }

        const unheld = candidates
          .map(({ token }) => token)
          .filter((token) => !held.has(token));

        for (let start = 0; start < unheld.length; start += 500) {
          const chunk = unheld.slice(start, start + 500);

          yield* sql`DELETE FROM redaction_uploads WHERE ${sql.in("token", chunk)}`;
          yield* sql`DELETE FROM redactions WHERE ${sql.in("token", chunk)}`;
        }

        if (unheld.length > 0) {
          yield* clearDeleted;
        }

        return unheld.length;
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    /**
     * Fold up to a batch of an issue's events from before `before` into
     * tallies and delete them, leaving its latest few for each fingerprint
     * and those any suggestion was based on. Returns how many expired.
     */
    const expireSome = Effect.fnUntraced(function* (
      issueId: string,
      before: number,
    ) {
      const rows = yield* sql<{ row: number }>`
        WITH evidence AS (
          SELECT host, id FROM (
            SELECT json_extract(value, '$.host') AS host,
              json_extract(value, '$.id') AS id
            FROM suggestions, json_each(suggestions.evidence)
          )
          -- A null would make NOT IN below match nothing
          WHERE host IS NOT NULL AND id IS NOT NULL
        )
        SELECT row FROM (
          SELECT rowid AS row, host, id, timestamp, ROW_NUMBER() OVER (
            PARTITION BY fingerprint ORDER BY timestamp DESC, rowid DESC
          ) AS latest
          FROM events WHERE issue_id = ${issueId}
        )
        WHERE latest > ${keptSamples} AND timestamp < ${before}
          AND (host, id) NOT IN (SELECT host, id FROM evidence)
        LIMIT ${expireBatch}
      `;

      for (const chunk of chunks(rows.map(({ row }) => row))) {
        yield* sql`
          INSERT INTO event_tallies (issue_id, fingerprint, host, rule, count,
            first_seen, last_seen)
          SELECT issue_id, fingerprint, host, coalesce(rule, ''), COUNT(*),
            MIN(timestamp), MAX(timestamp)
          FROM events WHERE ${sql.in("rowid", chunk)}
          GROUP BY issue_id, fingerprint, host, coalesce(rule, '')
          ON CONFLICT (issue_id, fingerprint, host, rule) DO UPDATE SET
            count = count + excluded.count,
            first_seen = min(first_seen, excluded.first_seen),
            last_seen = max(last_seen, excluded.last_seen)
        `;
        yield* sql`DELETE FROM events WHERE ${sql.in("rowid", chunk)}`;
      }

      return rows.length;
    }, sql.withTransaction);

    const incrementalVacuum = Effect.map(
      sql<{ auto_vacuum: number }>`PRAGMA auto_vacuum`,
      // 2 is incremental
      ([mode]) => mode?.auto_vacuum === 2,
    );

    /**
     * After a delete has committed, give its pages back when that doesn't take
     * rewriting the database, and empty the write-ahead log, which still holds
     * what was there before.
     */
    const clearDeleted = Effect.gen(function* () {
      if (yield* incrementalVacuum) {
        yield* sql`PRAGMA incremental_vacuum`;
      }

      const [checkpoint] = yield* sql<{
        busy: number;
      }>`PRAGMA wal_checkpoint(TRUNCATE)`;

      if (checkpoint?.busy !== 0) {
        yield* Effect.logWarning(
          "Couldn't empty the write-ahead log while it was in use, so it may still hold what was deleted",
        );
      }
    }).pipe(
      // The delete has happened, so it mustn't be reported as failed
      Effect.catch((error) =>
        Effect.logWarning(
          `Couldn't clear deleted data from the database's files: ${error.message}`,
        ),
      ),
    );

    /**
     * Give space freed by deleted rows back to the disk. The first time, switch
     * the database to incremental auto-vacuum, which takes rewriting it once.
     */
    const freeSpace = Effect.gen(function* () {
      if (yield* incrementalVacuum) {
        yield* sql`PRAGMA incremental_vacuum`;

        return;
      }

      yield* Effect.logInfo(
        "Switching the database to incremental auto-vacuum, which rewrites it once",
      );
      yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
      yield* sql`VACUUM`;
    });

    const expire = Effect.fn("Store.expire")(
      function* (before: number) {
        // Issues keep their latest events past `before`, so this lists them
        // every time, but each one's check after that reads only its own.
        const issues = yield* sql<{ issue_id: string }>`
          SELECT DISTINCT issue_id FROM events WHERE timestamp < ${before}
        `;

        let expired = 0;

        for (const { issue_id } of issues) {
          while (true) {
            const count = yield* expireSome(issue_id, before);

            expired += count;

            if (count < expireBatch) {
              break;
            }
          }
        }

        if (expired > 0) {
          yield* freeSpace;
        }

        return expired;
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    // Daily, starting a while after the store opens, so a short command such
    // as listing issues never waits on it.
    yield* Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => pruneRedactions(now - pruneGrace)),
      Effect.tap((pruned) =>
        pruned === 0
          ? Effect.void
          : Effect.logDebug(
              `Forgot the values behind ${pruned} redaction tokens nothing holds any more`,
            ),
      ),
      Effect.catch((error) =>
        Effect.logWarning(
          `Couldn't forget unused redaction values: ${error.message}`,
        ),
      ),
      Effect.delay(firstPrune),
      Effect.repeat(Schedule.spaced(pruneEvery)),
      Effect.forkScoped,
    );

    /** The rows written in one statement, well within SQLite's variable limit. */
    const chunkRows = 500;

    const chunks = <A>(items: ReadonlyArray<A>) =>
      Arr.chunksOf(items, chunkRows);

    /** What's known of the issue a fingerprint belongs to. */
    interface Owner {
      readonly issueId: string;
      readonly status: string | null;
      readonly resolvedAt: number | null;
    }

    /** What a batch adds to an issue, and who reopened it if it was resolved. */
    interface Added {
      count: number;
      firstSeen: number;
      lastSeen: number;
      regressedBy: string | undefined;
    }

    /**
     * An unused ID for a fingerprint starting an issue: its natural ID when
     * free, otherwise salted until neither `issues`, `issue_redirects` nor
     * `reserved` holds it. Redirects to `reclaimFrom` stay free to reclaim.
     */
    const freeIssueId = Effect.fnUntraced(function* (
      fingerprint: string,
      options: {
        readonly reserved?: ReadonlySet<string>;
        readonly reclaimFrom?: string;
      } = {},
    ) {
      const taken = Effect.fnUntraced(function* (id: string) {
        if (options.reserved?.has(id) === true) {
          return true;
        }

        const rows =
          options.reclaimFrom === undefined
            ? yield* sql`
                SELECT 1 FROM issues WHERE id = ${id}
                UNION ALL
                SELECT 1 FROM issue_redirects WHERE id = ${id}
                LIMIT 1
              `
            : yield* sql`
                SELECT 1 FROM issues WHERE id = ${id}
                UNION ALL
                SELECT 1 FROM issue_redirects
                WHERE id = ${id} AND issue_id != ${options.reclaimFrom}
                LIMIT 1
              `;

        return rows.length > 0;
      });

      const natural = Fingerprint.issueId(fingerprint);

      if (!(yield* taken(natural))) {
        return natural;
      }

      const now = yield* Clock.currentTimeMillis;

      for (let attempt = 0; ; attempt++) {
        const id = Fingerprint.issueId(
          attempt === 0
            ? `${fingerprint}|${now}`
            : `${fingerprint}|${now}|${attempt}`,
        );

        if (!(yield* taken(id))) {
          return id;
        }
      }
    });

    /**
     * Store events a batch at a time: one lookup of their fingerprints'
     * issues, one insert of the issues they start, one of the events
     * themselves, and an update per issue they add to, rather than three or
     * four statements for every event. Returns how many were new.
     */
    const insertAll = Effect.fnUntraced(
      function* (events: ReadonlyArray<Event.Event>) {
        if (events.length === 0) {
          return 0;
        }

        const pairs = events.map((event) => ({
          event,
          issue: Issue.fromEvent(event),
        }));

        const owners = new Map<string, Owner>();

        for (const keys of chunks([
          ...new Set(pairs.map(({ issue }) => issue.fingerprint)),
        ])) {
          const rows = yield* sql<{
            fingerprint: string;
            issue_id: string;
            status: string | null;
            resolved_at: number | null;
          }>`
          SELECT issue_fingerprints.fingerprint, issue_fingerprints.issue_id,
            issues.status, issues.resolved_at
          FROM issue_fingerprints
          LEFT JOIN issues ON issues.id = issue_fingerprints.issue_id
          WHERE ${sql.in("issue_fingerprints.fingerprint", keys)}
        `;

          for (const row of rows) {
            owners.set(row.fingerprint, {
              issueId: row.issue_id,
              status: row.status,
              resolvedAt: row.resolved_at,
            });
          }
        }

        // Natural IDs already taken by another issue or a redirect, so a
        // fingerprint freed by deleting or unmerging starts an issue of its
        // own instead of colliding with an existing one.
        const taken = new Set<string>();

        for (const ids of chunks([
          ...new Set(
            pairs.flatMap(({ issue }) =>
              owners.has(issue.fingerprint) ? [] : [issue.id],
            ),
          ),
        ])) {
          const rows = yield* sql<{ id: string }>`
            SELECT id FROM issues WHERE ${sql.in("id", ids)}
            UNION
            SELECT id FROM issue_redirects WHERE ${sql.in("id", ids)}
          `;

          for (const row of rows) {
            taken.add(row.id);
          }
        }

        // The issues the batch starts, from the first event with each new
        // fingerprint, and the new fingerprints a log burst brings into the
        // issue of its first line. Lines go oldest first, so each looks back
        // only at those before it.
        const started = new Map<
          string,
          { readonly id: string; readonly issue: Issue.Issue }
        >();

        const joined = new Map<string, Owner>();

        const issueOf = (fingerprint: string) =>
          owners.get(fingerprint)?.issueId ??
          joined.get(fingerprint)?.issueId ??
          started.get(fingerprint)?.id;

        const ordered = pairs
          .map((pair, index) => ({ ...pair, index }))
          .sort(
            (a, b) =>
              a.event.timestamp - b.event.timestamp || a.index - b.index,
          );

        for (const [position, { event, issue }] of ordered.entries()) {
          if (issueOf(issue.fingerprint) !== undefined) {
            continue;
          }

          const earlier: Array<{ event: Event.Event; issueId: string }> = [];

          for (let back = position - 1; back >= 0; back--) {
            const line = ordered[back];

            if (
              line === undefined ||
              line.event.timestamp < event.timestamp - Rules.burstWindowMillis
            ) {
              break;
            }

            const issueId = issueOf(line.issue.fingerprint);

            if (issueId !== undefined) {
              earlier.push({ event: line.event, issueId });
            }
          }

          const leader = yield* burstIssue(event, earlier);

          if (leader === undefined) {
            const id = taken.has(issue.id)
              ? yield* freeIssueId(issue.fingerprint, { reserved: taken })
              : issue.id;

            taken.add(id);
            started.set(issue.fingerprint, { id, issue });
            continue;
          }

          const [status] = yield* sql<{
            status: string;
            resolved_at: number | null;
          }>`SELECT status, resolved_at FROM issues WHERE id = ${leader}`;

          joined.set(issue.fingerprint, {
            issueId: leader,
            status: status?.status ?? "open",
            resolvedAt: status?.resolved_at ?? null,
          });
        }

        for (const batch of chunks([...started.values()])) {
          yield* sql`
          INSERT INTO issues ${sql.insert(
            Arr.map(batch, ({ id, issue }) => ({
              id,
              fingerprint: issue.fingerprint,
              kind: issue.kind,
              title: issue.title,
              first_seen: issue.firstSeen,
              last_seen: issue.lastSeen,
              count: 0,
            })),
          )}
        `;

          yield* sql`
          INSERT INTO issue_fingerprints ${sql.insert(
            Arr.map(batch, ({ id, issue }) => ({
              fingerprint: issue.fingerprint,
              issue_id: id,
            })),
          )}
        `;
        }

        for (const batch of chunks(
          [...joined].map(([fingerprint, owner]) => ({
            fingerprint,
            issue_id: owner.issueId,
            rule: "burst",
          })),
        )) {
          yield* sql`INSERT INTO issue_fingerprints ${sql.insert(batch)}`;
        }

        for (const { id, issue } of started.values()) {
          owners.set(issue.fingerprint, {
            issueId: id,
            status: "open",
            resolvedAt: null,
          });
        }

        for (const [fingerprint, owner] of joined) {
          owners.set(fingerprint, owner);
        }

        const ownerOf = (issue: Issue.Issue): Owner => {
          const owner = owners.get(issue.fingerprint);

          if (owner === undefined) {
            throw new Error("Every fingerprint has an issue by now");
          }

          return owner;
        };

        const byIssue = new Map(
          [...owners.values()].map((owner) => [owner.issueId, owner]),
        );

        const inserted: Array<{
          host: string;
          id: string;
          issue_id: string;
          timestamp: number;
        }> = [];

        for (const batch of chunks(pairs)) {
          const values = yield* Effect.forEach(batch, ({ event, issue }) =>
            Effect.map(encodeEvent(event), (data) => ({
              host: event.host,
              id: event.id,
              issue_id: ownerOf(issue).issueId,
              fingerprint: issue.fingerprint,
              timestamp: event.timestamp,
              data,
            })),
          );

          if (!Arr.isReadonlyArrayNonEmpty(values)) {
            continue;
          }

          const rows = yield* sql<{
            host: string;
            id: string;
            issue_id: string;
            timestamp: number;
          }>`
          INSERT INTO events ${sql.insert(values)}
          ON CONFLICT (host, id) DO NOTHING
          RETURNING host, id, issue_id, timestamp
        `;

          inserted.push(...rows);
        }

        // The rules run before the counts, so an event counts towards, and
        // can reopen, the issue it ends up in.
        const byKey = new Map(
          pairs.map(({ event, issue }) => [
            eventKey(event.host, event.id),
            { event, fingerprint: issue.fingerprint },
          ]),
        );

        const moves = yield* applyEventRules(
          inserted.flatMap((row) => {
            const found = byKey.get(eventKey(row.host, row.id));

            return found === undefined
              ? []
              : [
                  {
                    host: row.host,
                    id: row.id,
                    issueId: row.issue_id,
                    fingerprint: found.fingerprint,
                    rule: null,
                    event: found.event,
                  },
                ];
          }),
        );

        const added = new Map<string, Added>();

        for (const row of inserted) {
          const issueId =
            moves.moved.get(eventKey(row.host, row.id)) ?? row.issue_id;

          const sum = added.get(issueId) ?? {
            count: 0,
            firstSeen: row.timestamp,
            lastSeen: row.timestamp,
            regressedBy: undefined,
          };

          sum.count += 1;
          sum.firstSeen = Math.min(sum.firstSeen, row.timestamp);
          sum.lastSeen = Math.max(sum.lastSeen, row.timestamp);

          // Events from before an issue was resolved, sent late, don't
          // reopen it. The first new one from after it does.
          const owner = byIssue.get(issueId);

          if (
            sum.regressedBy === undefined &&
            owner?.status === "resolved" &&
            owner.resolvedAt !== null &&
            owner.resolvedAt < row.timestamp
          ) {
            sum.regressedBy = row.host;
          }

          added.set(issueId, sum);
        }

        for (const [issueId, sum] of added) {
          yield* sql`
          UPDATE issues SET
            count = count + ${sum.count},
            first_seen = min(first_seen, ${sum.firstSeen}),
            last_seen = max(last_seen, ${sum.lastSeen})
          WHERE id = ${issueId}
        `;

          if (sum.regressedBy === undefined) {
            continue;
          }

          const now = yield* Clock.currentTimeMillis;

          const regressed = yield* sql`
          UPDATE issues SET
            status = 'open',
            resolved_at = NULL,
            regressed_at = ${now}
          WHERE id = ${issueId}
            AND status = 'resolved'
            AND resolved_at < ${sum.lastSeen}
          RETURNING id
        `;

          if (regressed.length > 0) {
            yield* sql`
            INSERT INTO notes ${sql.insert({
              issue_id: issueId,
              created_at: now,
              created_by: sum.regressedBy,
              status: "regressed",
              text: "",
            })}
          `;
          }
        }

        // Events stored before this batch may have moved too.
        for (const issueId of moves.touched) {
          yield* recountIssue(issueId);
        }

        return inserted.length;
      },
      Effect.provideService(SqlClient.SqlClient, sql),
    );

    const countWarnings = Effect.fnUntraced(function* (
      warnings: ReadonlyArray<Warning.Warning>,
    ) {
      const cutoff = (yield* Clock.currentTimeMillis) - warningRetention;

      const recent = sumWarnings(
        warnings.filter((warning) => warning.lastSeen >= cutoff),
      );

      if (recent.length > 0) {
        // One version for the batch, above every count's so far, so each
        // count that changes is sent again. Read once rather than for every
        // count, as there's no index on it.
        const [latest] = yield* sql<{ version: number }>`
          SELECT coalesce(MAX(version), 0) + 1 AS version FROM warnings
        `;

        const version = latest?.version ?? 1;

        for (const warning of recent) {
          yield* sql`
            INSERT INTO warnings ${sql.insert({
              host: warning.host,
              boot_id: warning.bootId,
              identifier: warning.identifier ?? "",
              unit: warning.unit ?? "",
              template: warning.template,
              example: warning.example,
              count: warning.count,
              first_seen: warning.firstSeen,
              last_seen: warning.lastSeen,
              version,
            })}
            ON CONFLICT (host, boot_id, identifier, unit, template) DO UPDATE SET
              example = CASE WHEN excluded.last_seen >= last_seen
                THEN excluded.example ELSE example END,
              count = count + excluded.count,
              first_seen = min(first_seen, excluded.first_seen),
              last_seen = max(last_seen, excluded.last_seen),
              version = excluded.version
          `;
        }
      }

      const expired = yield* sql<{ id: number }>`
        SELECT id FROM warnings WHERE last_seen < ${cutoff} LIMIT 1
      `;

      if (expired.length > 0) {
        yield* sql`
          DELETE FROM warning_uploads WHERE warning_id IN (
            SELECT id FROM warnings WHERE last_seen < ${cutoff}
          )
        `;
        yield* sql`DELETE FROM warnings WHERE last_seen < ${cutoff}`;
      }
    });

    const record = Effect.fn("Store.record")(
      function* (
        source: string,
        events: ReadonlyArray<Event.Event>,
        next: string,
        warnings: ReadonlyArray<Warning.Warning> = [],
      ) {
        const added = yield* insertAll(events);

        yield* countWarnings(warnings);

        yield* sql`
          INSERT INTO cursors ${sql.insert({ source, cursor: next })}
          ON CONFLICT (source) DO UPDATE SET cursor = excluded.cursor
        `;

        return added;
      },
      sql.withTransaction,
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    /** The programs that have an issue that isn't muted. */
    const activePrograms = Effect.map(
      sql<{ fingerprint: string }>`
        SELECT issue_fingerprints.fingerprint FROM issue_fingerprints
        JOIN issues ON issues.id = issue_fingerprints.issue_id
        WHERE issues.status != 'muted' AND issues.count > 0
      `,
      (rows) => programsOf(rows.map((row) => row.fingerprint)),
    );

    /** Warnings that belong to one of the given programs. */
    const ofPrograms = (programs: ReadonlyArray<string>) =>
      sql`(identifier IN ${sql.in(programs)} OR unit IN ${sql.in(programs)})`;

    const addWarnings = Effect.fn("Store.addWarnings")(
      function* (warnings: ReadonlyArray<Warning.Warning>) {
        const programs = new Set(yield* activePrograms);

        const kept = sumWarnings(warnings).filter((warning) =>
          Warning.programs(warning).some((name) => programs.has(name)),
        );

        for (const warning of kept) {
          yield* sql`
            INSERT INTO warnings ${sql.insert({
              host: warning.host,
              boot_id: warning.bootId,
              identifier: warning.identifier ?? "",
              unit: warning.unit ?? "",
              template: warning.template,
              example: warning.example,
              count: warning.count,
              first_seen: warning.firstSeen,
              last_seen: warning.lastSeen,
              version: 0,
            })}
            ON CONFLICT (host, boot_id, identifier, unit, template) DO UPDATE SET
              example = excluded.example,
              count = excluded.count,
              first_seen = excluded.first_seen,
              last_seen = excluded.last_seen
          `;
        }

        return kept.length;
      },
      sql.withTransaction,
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const add = Effect.fn("Store.add")(
      function* (events: ReadonlyArray<Event.Event>) {
        return yield* insertAll(events);
      },
      sql.withTransaction,
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    /** The suggested pairs whose issues are both still open. */
    const openSuggestions = sql`(
      SELECT issue_a, issue_b, rule FROM merge_suggestions
      WHERE status = 'open' AND (
        SELECT COUNT(*) FROM issues AS side
        WHERE side.id IN (issue_a, issue_b)
          AND side.status = 'open' AND side.count > 0
      ) = 2
    )`;

    /** Issues as summaries, with each one's state worked out as of `now`. */
    const summaries = (filters: Api.IssueFilters, now: number) => {
      const where = [
        sql`count > 0`,
        ...(filters.host === undefined || filters.host.length === 0
          ? []
          : [
              sql`(EXISTS (
                SELECT 1 FROM events
                WHERE events.issue_id = issues.id
                  AND events.host IN ${sql.in(filters.host)}
              ) OR EXISTS (
                SELECT 1 FROM event_tallies
                WHERE event_tallies.issue_id = issues.id
                  AND event_tallies.host IN ${sql.in(filters.host)}
              ))`,
            ]),
        ...(filters.kind === undefined || filters.kind.length === 0
          ? []
          : [sql`kind IN ${sql.in(filters.kind)}`]),
        ...(filters.search === undefined || filters.search === ""
          ? []
          : [sql`instr(lower(title), lower(${filters.search})) > 0`]),
        ...(filters.suggested === true
          ? [
              sql`id IN (
                SELECT pair.issue_a FROM ${openSuggestions} AS pair
                UNION SELECT pair.issue_b FROM ${openSuggestions} AS pair
              )`,
            ]
          : []),
      ];

      return sql`
        SELECT issues.*, (
          SELECT worth FROM decisions
          WHERE decisions.issue_id = issues.id
          ORDER BY decided_at DESC
          LIMIT 1
        ) AS worth, (
          SELECT worth FROM labels WHERE labels.issue_id = issues.id
        ) AS label, (
          SELECT json_group_array(host) FROM (
            SELECT host FROM events WHERE events.issue_id = issues.id
            UNION
            SELECT host FROM event_tallies
            WHERE event_tallies.issue_id = issues.id
          )
        ) AS hosts, CASE
          WHEN status != 'open' THEN status
          WHEN regressed_at IS NOT NULL
            AND ${now} - regressed_at < ${windows.quietMillis} THEN 'regressed'
          WHEN ${now} - first_seen < ${windows.newMillis} THEN 'new'
          WHEN ${now} - last_seen < ${windows.quietMillis} THEN 'ongoing'
          ELSE 'quiet'
        END AS state
        FROM issues
        WHERE ${sql.and(where)}
      `;
    };

    const labelConditions: Record<Api.LabelFilter, string> = {
      none: "label IS NULL",
      worth: "label = 1",
      noise: "label = 0",
    };

    const labelled = (labels: ReadonlyArray<Api.LabelFilter> | undefined) =>
      labels === undefined || labels.length === 0
        ? sql`1`
        : sql.or(labels.map((label) => labelConditions[label]));

    const sortColumns: Record<Api.IssueSort, string> = {
      lastSeen: "last_seen",
      firstSeen: "first_seen",
      worth: "worth",
      count: "count",
      title: "title COLLATE NOCASE",
    };

    const groupColumns: Record<Api.IssueGrouping, string> = {
      state: `CASE state ${Issue.State.literals
        .map((state, index) => `WHEN '${state}' THEN ${index}`)
        .join(" ")} END`,
      kind: "kind",
      label: "CASE label WHEN 1 THEN 0 WHEN 0 THEN 1 ELSE 2 END",
    };

    const decodeSummaries = Schema.decodeUnknownEffect(
      Schema.Array(SummaryRow),
    );

    const decodeCounts = Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ state: Issue.State, count: Schema.Int })),
    );

    const issues = Effect.fn("Store.issues")(
      function* (options: ListOptions) {
        const now = yield* Clock.currentTimeMillis;
        const sort = options.sort ?? "lastSeen";

        const orderBy = [
          ...(options.group === undefined ? [] : [groupColumns[options.group]]),
          ...(sort === "worth" ? ["worth IS NULL"] : []),
          `${sortColumns[sort]} ${options.order === "asc" ? "ASC" : "DESC"}`,
          "id",
        ].join(", ");

        const rows = yield* decodeSummaries(
          yield* sql`
            SELECT * FROM (${summaries(options, now)})
            WHERE ${sql.and([
              labelled(options.label),
              ...(options.state === undefined || options.state.length === 0
                ? []
                : [sql`state IN ${sql.in(options.state)}`]),
            ])}
            ORDER BY ${sql.literal(orderBy)}
            LIMIT ${options.limit} OFFSET ${options.offset ?? 0}
          `,
        );

        return rows.map((row) => toSummary(row, now, windows));
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const issueCounts = Effect.fn("Store.issueCounts")(
      function* (filters: Api.IssueFilters) {
        const now = yield* Clock.currentTimeMillis;

        const rows = yield* decodeCounts(
          yield* sql`
            SELECT state, COUNT(*) AS count FROM (${summaries(filters, now)})
            WHERE ${labelled(filters.label)}
            GROUP BY state
          `,
        );

        const counts = new Map(rows.map((row) => [row.state, row.count]));

        return {
          total: rows.reduce((total, row) => total + row.count, 0),
          states: {
            new: counts.get("new") ?? 0,
            ongoing: counts.get("ongoing") ?? 0,
            quiet: counts.get("quiet") ?? 0,
            regressed: counts.get("regressed") ?? 0,
            resolved: counts.get("resolved") ?? 0,
            muted: counts.get("muted") ?? 0,
          },
        };
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    // The distinct issue and host pairs come from the index on them, and
    // each host's count and latest event from the index on host and time,
    // so no event itself is read. Expired events count through their tallies.
    const listHosts = SqlSchema.findAll({
      Request: Schema.Void,
      Result: HostRow,
      execute: () => sql`
        SELECT host,
          (SELECT COUNT(*) FROM events WHERE events.host = pairs.host)
            + (SELECT coalesce(SUM(count), 0) FROM event_tallies
              WHERE event_tallies.host = pairs.host) AS events,
          COUNT(*) AS issues,
          (SELECT MAX(seen) FROM (
            SELECT MAX(timestamp) AS seen FROM events WHERE events.host = pairs.host
            UNION ALL
            SELECT MAX(last_seen) FROM event_tallies
            WHERE event_tallies.host = pairs.host
          )) AS last_seen
        FROM (
          SELECT DISTINCT issue_id, host FROM events
          UNION
          SELECT issue_id, host FROM event_tallies
        ) AS pairs
        GROUP BY host ORDER BY last_seen DESC
      `,
    });

    const hosts = listHosts(undefined).pipe(
      Effect.map((rows) =>
        rows.map((row): Api.HostSummary => ({
          host: row.host,
          events: row.events,
          issues: row.issues,
          lastSeen: row.last_seen,
        })),
      ),
      Effect.mapError((cause) => new StoreError({ cause })),
      Effect.withSpan("Store.hosts"),
    );

    const issueHosts = SqlSchema.findAll({
      Request: Schema.String,
      Result: HostCountRow,
      execute: (id) => sql`
        SELECT host, SUM(count) AS count, MIN(first_seen) AS first_seen,
          MAX(last_seen) AS last_seen
        FROM (
          SELECT host, COUNT(*) AS count, MIN(timestamp) AS first_seen,
            MAX(timestamp) AS last_seen
          FROM events WHERE issue_id = ${id}
          GROUP BY host
          UNION ALL
          SELECT host, count, first_seen, last_seen
          FROM event_tallies WHERE issue_id = ${id}
        )
        GROUP BY host ORDER BY count DESC, host
      `,
    });

    /**
     * How many of an issue's events have each fingerprint and rule, stored
     * or expired, with the rule null for events no rule joined.
     */
    const countedByFingerprint = (id: string) => sql`
      SELECT fingerprint, rule, COUNT(*) AS count FROM events
      WHERE issue_id = ${id}
      GROUP BY fingerprint, rule
      UNION ALL
      SELECT fingerprint, nullif(rule, ''), SUM(count) FROM event_tallies
      WHERE issue_id = ${id}
      GROUP BY fingerprint, rule
    `;

    /** An issue's ID, or the ID of the issue it was merged into. */
    const target = (id: string) =>
      sql`coalesce((SELECT issue_id FROM issue_redirects WHERE id = ${id}), ${id})`;

    const findIssue = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: IssueRow,
      execute: (id) =>
        sql`SELECT * FROM issues WHERE id = ${target(id)} AND count > 0`,
    });

    const issueEvents = SqlSchema.findAll({
      Request: Schema.Struct({
        id: Schema.String,
        limit: Schema.Int,
        offset: Schema.Int,
      }),
      Result: Schema.Struct({ data: EventJson }),
      execute: ({ id, limit, offset }) =>
        sql`SELECT data FROM events WHERE issue_id = ${id} ORDER BY timestamp DESC, host, id LIMIT ${limit} OFFSET ${offset}`,
    });

    /** How many of an issue's events are still stored, not expired. */
    const storedEvents = Effect.fnUntraced(function* (id: string) {
      const [stored] = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM events WHERE issue_id = ${id}
      `;

      return stored?.count ?? 0;
    });

    const decodeWarnings = Schema.decodeUnknownEffect(Schema.Array(WarningRow));

    /** The warnings an issue's program logged on the hosts it happened on. */
    const warningsFor = Effect.fnUntraced(function* (id: string) {
      const owned = yield* sql<{ fingerprint: string }>`
        SELECT fingerprint FROM issue_fingerprints WHERE issue_id = ${id}
      `;

      const programs = programsOf(owned.map((row) => row.fingerprint));

      if (programs.length === 0) {
        return [];
      }

      return issueWarnings(
        yield* decodeWarnings(
          yield* sql`
            SELECT * FROM warnings
            WHERE ${ofPrograms(programs)}
              AND host IN (
                SELECT host FROM events WHERE issue_id = ${id}
                UNION
                SELECT host FROM event_tallies WHERE issue_id = ${id}
              )
            ORDER BY last_seen DESC
            LIMIT 1000
          `,
        ),
      );
    });

    const issue = Effect.fn("Store.issue")(
      function* (id: string, limit: number) {
        const row = yield* findIssue(id);

        if (Option.isNone(row)) {
          return Option.none();
        }

        const rows = yield* issueEvents({ id: row.value.id, limit, offset: 0 });
        const stored = yield* storedEvents(row.value.id);

        return Option.some({
          issue: toIssue(row.value, yield* Clock.currentTimeMillis, windows),
          events: rows.map((event) => event.data),
          warnings: yield* warningsFor(row.value.id),
          expired: Math.max(row.value.count - stored, 0),
        });
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const events = Effect.fn("Store.events")(
      function* (id: string, page: { limit: number; offset: number }) {
        const row = yield* findIssue(id);

        if (Option.isNone(row)) {
          return Option.none();
        }

        const rows = yield* issueEvents({ ...page, id: row.value.id });

        const total = yield* storedEvents(row.value.id);

        return Option.some<Api.IssueEvents>({
          total,
          expired: Math.max(row.value.count - total, 0),
          events: rows.map((event) => event.data),
        });
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const issueDecisions = SqlSchema.findAll({
      Request: Schema.String,
      Result: DecisionRow,
      execute: (id) => sql`
        SELECT model, decided_at, decided_by, issue_count, worth, severity, cause
        FROM decisions WHERE issue_id = ${id} ORDER BY decided_at DESC
      `,
    });

    const issueSuggestions = SqlSchema.findAll({
      Request: Schema.String,
      Result: SuggestionRow,
      execute: (id) => sql`
        SELECT model, suggested_at, suggested_by, issue_count, text
        FROM suggestions WHERE issue_id = ${id} ORDER BY suggested_at DESC
      `,
    });

    const issueLabel = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Schema.Struct({ worth: Schema.BooleanFromBit }),
      execute: (id) => sql`SELECT worth FROM labels WHERE issue_id = ${id}`,
    });

    const issueNotes = SqlSchema.findAll({
      Request: Schema.String,
      Result: NoteRow,
      execute: (id) => sql`
        SELECT id, created_at, created_by, status, text
        FROM notes WHERE issue_id = ${id} ORDER BY created_at DESC, id DESC
      `,
    });

    // The fingerprints an issue owns, then those of events a rule brought in,
    // counting expired events through their tallies.
    const listFingerprints = SqlSchema.findAll({
      Request: Schema.String,
      Result: Schema.Struct({
        fingerprint: Schema.String,
        count: Schema.Int,
        rule: Schema.NullOr(Api.JoinRule),
      }),
      execute: (id) => sql`
        WITH counted AS (${countedByFingerprint(id)})
        SELECT fingerprint, count, rule FROM (
          SELECT fingerprint, (
            SELECT coalesce(SUM(count), 0) FROM counted
            WHERE counted.fingerprint = issue_fingerprints.fingerprint
          ) AS count, rule
          FROM issue_fingerprints WHERE issue_id = ${id}
          UNION ALL
          SELECT fingerprint, SUM(count) AS count, MIN(rule) AS rule FROM counted
          WHERE rule IS NOT NULL
            AND fingerprint NOT IN (
              SELECT fingerprint FROM issue_fingerprints WHERE issue_id = ${id}
            )
          GROUP BY fingerprint
        )
        ORDER BY count DESC, fingerprint
      `,
    });

    const issueFingerprints = (id: string) =>
      Effect.map(listFingerprints(id), (rows) =>
        rows.map(({ fingerprint, count, rule }): Api.IssueFingerprint =>
          rule === null ? { fingerprint, count } : { fingerprint, count, rule },
        ),
      );

    /**
     * Other issues with events on the same host within `Api.nearbyMillis` of
     * one of this issue's latest events, those near the most first.
     */
    const nearbyIssues = Effect.fnUntraced(function* (id: string) {
      const near = yield* sql<{ id: string; near: number }>`
        SELECT other.issue_id AS id, COUNT(DISTINCT mine.id) AS near
        FROM (
          SELECT host, id, timestamp FROM events
          WHERE issue_id = ${id}
          ORDER BY timestamp DESC
          LIMIT ${Api.latestEvents}
        ) AS mine
        JOIN events AS other ON other.host = mine.host
          AND other.timestamp BETWEEN mine.timestamp - ${Api.nearbyMillis}
            AND mine.timestamp + ${Api.nearbyMillis}
          AND other.issue_id != ${id}
        GROUP BY other.issue_id
        ORDER BY near DESC, MAX(other.timestamp) DESC
        LIMIT ${Api.maxNearby}
      `;

      if (near.length === 0) {
        return [];
      }

      const counts = new Map(near.map((row) => [row.id, row.near]));
      const now = yield* Clock.currentTimeMillis;

      const rows = yield* decodeSummaries(
        yield* sql`
          SELECT * FROM (${summaries({}, now)})
          WHERE id IN ${sql.in([...counts.keys()])}
        `,
      );

      return rows
        .map((row): Api.NearbyIssue =>
          Object.assign(toSummary(row, now, windows), {
            near: counts.get(row.id) ?? 0,
          }),
        )
        .toSorted((a, b) => b.near - a.near || b.lastSeen - a.lastSeen);
    });

    /** The issues that may be the same problem as one, the likeliest first. */
    const mergeSuggestions = Effect.fnUntraced(function* (id: string) {
      const found = yield* sql<{ id: string; rule: Api.MergeSuggestionRule }>`
        SELECT pair.issue_b AS id, pair.rule FROM ${openSuggestions} AS pair
        WHERE pair.issue_a = ${id}
        UNION ALL
        SELECT pair.issue_a AS id, pair.rule FROM ${openSuggestions} AS pair
        WHERE pair.issue_b = ${id}
      `;

      if (found.length === 0) {
        return [];
      }

      const rules = new Map(found.map((row) => [row.id, row.rule]));
      const now = yield* Clock.currentTimeMillis;

      const rows = yield* decodeSummaries(
        yield* sql`
          SELECT * FROM (${summaries({}, now)})
          WHERE id IN ${sql.in([...rules.keys()])}
        `,
      );

      return rows
        .flatMap((row): Array<Api.MergeSuggestion> => {
          const rule = rules.get(row.id);

          return rule === undefined
            ? []
            : [Object.assign(toSummary(row, now, windows), { rule })];
        })
        .toSorted(
          (a, b) =>
            Suggestions.rulePriority.indexOf(a.rule) -
              Suggestions.rulePriority.indexOf(b.rule) ||
            b.count - a.count ||
            b.lastSeen - a.lastSeen,
        )
        .slice(0, Suggestions.maxPerIssue);
    });

    const toStoreError = (cause: SqlError.SqlError) =>
      Effect.fail(new StoreError({ cause }));

    /** Both issues of a pair, as they are now, the lower ID first. */
    const pairOf = Effect.fnUntraced(function* (
      issueId: string,
      otherId: string,
    ) {
      const ids: Array<string> = [];

      for (const requested of [issueId, otherId]) {
        const row = yield* findIssue(requested);

        if (Option.isNone(row)) {
          return yield* new IssueNotFound({ issueId: requested });
        }

        ids.push(row.value.id);
      }

      const [a = "", b = ""] = ids.toSorted();

      return { a, b };
    });

    /** Record that two issues, both by their current IDs, aren't the same. */
    const keepApart = Effect.fnUntraced(function* (
      first: string,
      second: string,
      by: string,
    ) {
      // Already one issue
      if (first === second) return;

      const [a = "", b = ""] = [first, second].toSorted();
      const now = yield* Clock.currentTimeMillis;

      yield* sql`
        INSERT INTO merge_suggestions
          (issue_a, issue_b, status, created_at, decided_at, decided_by)
        VALUES (${a}, ${b}, 'dismissed', ${now}, ${now}, ${by})
        ON CONFLICT (issue_a, issue_b) DO UPDATE SET status = 'dismissed',
          decided_at = excluded.decided_at, decided_by = excluded.decided_by
      `;
    });

    const dismissMergeSuggestion = Effect.fn("Store.dismissMergeSuggestion")(
      function* (issueId: string, otherId: string, by: string) {
        const { a, b } = yield* pairOf(issueId, otherId);

        yield* keepApart(a, b, by);
      },
      sql.withTransaction,
      Effect.catchTag("SqlError", toStoreError),
      Effect.catchTag("SchemaError", (cause) =>
        Effect.fail(new StoreError({ cause })),
      ),
    );

    const restoreMergeSuggestion = Effect.fn("Store.restoreMergeSuggestion")(
      function* (issueId: string, otherId: string) {
        const { a, b } = yield* pairOf(issueId, otherId);

        const dismissed = sql`
          issue_a = ${a} AND issue_b = ${b} AND status = 'dismissed'
        `;

        yield* sql`
          DELETE FROM merge_suggestions WHERE ${dismissed} AND rule IS NULL
        `;
        yield* sql`
          UPDATE merge_suggestions
          SET status = 'open', decided_at = NULL, decided_by = NULL
          WHERE ${dismissed}
        `;
      },
      sql.withTransaction,
      Effect.catchTag("SqlError", toStoreError),
      Effect.catchTag("SchemaError", (cause) =>
        Effect.fail(new StoreError({ cause })),
      ),
    );

    /** Keep the stored suggestions to exactly the pairs found. */
    const saveSuggestions = Effect.fnUntraced(function* (
      found: ReadonlyArray<Suggestions.Pair>,
    ) {
      const now = yield* Clock.currentTimeMillis;

      const wanted = new Map(
        found.map((pair) => [`${pair.a} ${pair.b}`, pair]),
      );

      const stored = yield* sql<{
        issue_a: string;
        issue_b: string;
        rule: string;
      }>`
        SELECT issue_a, issue_b, rule FROM merge_suggestions
        WHERE status = 'open'
      `;

      for (const row of stored) {
        const key = `${row.issue_a} ${row.issue_b}`;
        const next = wanted.get(key);

        if (next === undefined) {
          yield* sql`
            DELETE FROM merge_suggestions
            WHERE issue_a = ${row.issue_a} AND issue_b = ${row.issue_b}
          `;
        } else if (next.rule === row.rule) {
          wanted.delete(key);
        }
      }

      for (const { a, b, rule } of wanted.values()) {
        // Either issue may have been deleted or merged away since it was read
        yield* sql`
          INSERT INTO merge_suggestions (issue_a, issue_b, rule, created_at)
          SELECT ${a}, ${b}, ${rule}, ${now}
          WHERE (SELECT COUNT(*) FROM issues WHERE id IN (${a}, ${b})) = 2
          ON CONFLICT (issue_a, issue_b) DO UPDATE SET rule = excluded.rule
          WHERE merge_suggestions.status = 'open'
        `;
      }
    });

    /** How many of an issue's latest events had one of another's nearby. */
    const eventsNear = Effect.fnUntraced(function* (
      mine: string,
      other: string,
    ) {
      const [row] = yield* sql<{ near: number }>`
        SELECT COUNT(*) AS near FROM (
          SELECT host, timestamp FROM events WHERE issue_id = ${mine}
          ORDER BY timestamp DESC LIMIT ${Api.latestEvents}
        ) AS latest
        WHERE EXISTS (
          SELECT 1 FROM events WHERE issue_id = ${other}
            AND host = latest.host
            AND timestamp BETWEEN latest.timestamp - ${Api.nearbyMillis}
              AND latest.timestamp + ${Api.nearbyMillis}
        )
      `;

      yield* Effect.yieldNow;

      return row?.near ?? 0;
    });

    // The oldest of the fingerprint an issue is titled from: it stays the same
    // between passes, and is reached without reading past everything an issue
    // took in after it
    const sampleEvent = SqlSchema.findOneOption({
      Request: Schema.Struct({ id: Schema.String, fingerprint: Schema.String }),
      Result: Schema.Struct({ data: EventJson }),
      execute: ({ id, fingerprint }) => sql`
        SELECT data FROM events WHERE issue_id = ${id} AND fingerprint = ${fingerprint}
        ORDER BY timestamp LIMIT 1
      `,
    });

    // Read an issue at a time, outside any transaction, so uploads carry on
    // between the reads
    const suggestMerges = Effect.gen(function* () {
      const open = yield* sql<{
        id: string;
        fingerprint: string;
        title: string;
        count: number;
      }>`
        SELECT id, fingerprint, title, count FROM issues
        WHERE status = 'open' AND count > 0
      `;

      const candidates: Array<Suggestions.Candidate> = [];

      for (const issue of open) {
        const sample = yield* sampleEvent(issue);

        if (Option.isSome(sample)) {
          candidates.push({ ...issue, event: sample.value.data });
        }

        yield* Effect.yieldNow;
      }

      const found = yield* Suggestions.suggest(candidates, eventsNear);

      yield* sql.withTransaction(saveSuggestions(found));

      return found.length;
    }).pipe(
      Effect.catchTag("SqlError", toStoreError),
      Effect.catchTag("SchemaError", (cause) =>
        Effect.fail(new StoreError({ cause })),
      ),
      Effect.withSpan("Store.suggestMerges"),
    );

    const review = Effect.fn("Store.review")(
      function* (requested: string, limit: number) {
        const detail = yield* issue(requested, limit);

        if (Option.isNone(detail)) {
          return Option.none();
        }

        const id = detail.value.issue.id;

        const decisions = yield* issueDecisions(id);
        const suggestions = yield* issueSuggestions(id);
        const notes = yield* issueNotes(id);
        const label = yield* issueLabel(id);
        const hostCounts = yield* issueHosts(id);
        const fingerprints = yield* issueFingerprints(id);
        const nearby = yield* nearbyIssues(id);

        return Option.some<Api.IssueReview>({
          ...detail.value,
          ...Option.match(label, {
            onNone: () => ({}),
            onSome: (row) => ({
              label: row.worth ? ("worth" as const) : ("noise" as const),
            }),
          }),
          hosts: hostCounts.map((row) => ({
            host: row.host,
            count: row.count,
            firstSeen: row.first_seen,
            lastSeen: row.last_seen,
          })),
          decisions: decisions.map((row) => ({
            model: row.model,
            decidedAt: row.decided_at,
            by: row.decided_by,
            issueCount: row.issue_count,
            worth: row.worth,
            severity: row.severity,
            cause: row.cause,
          })),
          suggestions: suggestions.map(toSuggestion),
          notes: notes.map(toNote),
          fingerprints,
          nearby,
          mergeSuggestions: yield* mergeSuggestions(id),
        });
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const similar = Effect.fn("Store.similar")(
      function* (id: string, limit: number) {
        const row = yield* findIssue(id);

        if (Option.isNone(row)) {
          return Option.none();
        }

        const now = yield* Clock.currentTimeMillis;

        const rows = yield* decodeSummaries(
          yield* sql`
            SELECT * FROM (${summaries({}, now)})
            WHERE id != ${row.value.id}
              AND instr(fingerprint || '|', ${Fingerprint.family(row.value.fingerprint)}) = 1
            ORDER BY state = 'resolved' DESC, last_seen DESC, id
            LIMIT ${limit}
          `,
        );

        return Option.some(
          yield* Effect.forEach(rows, (similarRow) =>
            Effect.all([
              issueSuggestions(similarRow.id),
              issueNotes(similarRow.id),
            ]).pipe(
              Effect.map(([suggestions, notes]): Api.SimilarIssue =>
                Object.assign(toSummary(similarRow, now, windows), {
                  suggestions: suggestions.map(toSuggestion),
                  notes: notes.map(toNote),
                }),
              ),
            ),
          ),
        );
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const addToken = Effect.fn("Store.addToken")(
      function* (scope: TokenScope, name: string, tokenHash: string) {
        const rows = yield* sql`
          INSERT INTO tokens ${sql.insert({
            scope,
            name,
            token_hash: tokenHash,
            created_at: yield* Clock.currentTimeMillis,
          })}
          ON CONFLICT DO NOTHING
          RETURNING name
        `;

        return rows.length > 0;
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const tokenName = Effect.fn("Store.tokenName")(
      function* (scope: TokenScope, tokenHash: string) {
        const rows = yield* sql<{
          name: string;
        }>`SELECT name FROM tokens WHERE scope = ${scope} AND token_hash = ${tokenHash}`;

        return Option.fromNullishOr(rows[0]?.name);
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const listTokens = SqlSchema.findAll({
      Request: TokenScope,
      Result: Schema.Struct({ name: Schema.String, created_at: Schema.Finite }),
      execute: (scope) =>
        sql`SELECT name, created_at FROM tokens WHERE scope = ${scope} ORDER BY created_at`,
    });

    const tokens = Effect.fn("Store.tokens")(
      function* (scope: TokenScope) {
        const rows = yield* listTokens(scope);

        return rows.map((row) => ({
          name: row.name,
          createdAt: row.created_at,
        }));
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const removeToken = Effect.fn("Store.removeToken")(
      function* (scope: TokenScope, name: string) {
        const rows = yield* sql`
          DELETE FROM tokens WHERE scope = ${scope} AND name = ${name}
          RETURNING name
        `;

        return rows.length > 0;
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const pendingEvents = SqlSchema.findAll({
      Request: Schema.Struct({ target: Schema.String, limit: Schema.Int }),
      Result: Schema.Struct({ rowid: Schema.Int, data: EventJson }),
      execute: ({ target, limit }) => sql`
        SELECT rowid, data FROM events
        WHERE rowid > coalesce(
          (SELECT last_event FROM uploads WHERE target = ${target}),
          0
        )
        ORDER BY rowid
        LIMIT ${limit}
      `,
    });

    const pending = Effect.fn("Store.pending")(
      function* (target: string, limit: number) {
        const rows = yield* pendingEvents({ target, limit });

        return {
          events: rows.map((row) => row.data),
          last: rows.at(-1)?.rowid ?? 0,
        };
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const uploaded = Effect.fn("Store.uploaded")(
      function* (target: string, last: number) {
        yield* sql`
          INSERT INTO uploads ${sql.insert({ target, last_event: last })}
          ON CONFLICT (target) DO UPDATE SET last_event = excluded.last_event
        `;
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const pendingWarnings = Effect.fn("Store.pendingWarnings")(
      function* (target: string, limit: number) {
        const programs = yield* activePrograms;

        if (programs.length === 0) {
          return { warnings: [], versions: [] };
        }

        const rows = yield* decodeWarnings(
          yield* sql`
            SELECT warnings.* FROM warnings
            LEFT JOIN warning_uploads ON warning_uploads.warning_id = warnings.id
              AND warning_uploads.target = ${target}
            WHERE (warning_uploads.version IS NULL
                OR warning_uploads.version != warnings.version)
              AND ${ofPrograms(programs)}
            ORDER BY warnings.id
            LIMIT ${limit}
          `,
        );

        return {
          warnings: rows.map(toWarning),
          versions: rows.map(({ id, version }) => ({ id, version })),
        };
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const warningsUploaded = Effect.fn("Store.warningsUploaded")(
      function* (target: string, versions: PendingWarnings["versions"]) {
        for (const { id, version } of versions) {
          yield* sql`
            INSERT INTO warning_uploads ${sql.insert({
              target,
              warning_id: id,
              version,
            })}
            ON CONFLICT (target, warning_id) DO UPDATE SET
              version = excluded.version
          `;
        }
      },
      sql.withTransaction,
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const listUndecided = SqlSchema.findAll({
      Request: Schema.Struct({
        model: Schema.String,
        limit: Schema.Int,
        after: Schema.UndefinedOr(
          Schema.Struct({ lastSeen: Schema.Finite, id: Schema.String }),
        ),
      }),
      Result: IssueRow,
      execute: ({ model, limit, after }) => sql`
        SELECT * FROM issues
        WHERE count > 0 AND status = 'open' AND NOT EXISTS (
          SELECT 1 FROM decisions
          WHERE decisions.issue_id = issues.id
            AND decisions.model = ${model}
            AND decisions.decided_at > coalesce(issues.regressed_at, 0)
        )
        ${after === undefined ? sql`` : sql`AND (last_seen, id) < (${after.lastSeen}, ${after.id})`}
        ORDER BY last_seen DESC, id DESC
        LIMIT ${limit}
      `,
    });

    const undecided = Effect.fn("Store.undecided")(
      function* (model: string, limit: number, after?: Position) {
        const rows = yield* listUndecided({ model, limit, after });
        const now = yield* Clock.currentTimeMillis;

        return rows.map((row) => toIssue(row, now, windows));
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const saveDecision = Effect.fn("Store.saveDecision")(
      function* (decision: StoredDecision, by: string) {
        // Nothing for a deleted issue: the same fault would start one with
        // the same ID, and this answer would be waiting for it
        yield* sql`
          INSERT INTO decisions (issue_id, model, decided_at, decided_by,
            issue_count, worth, severity, cause, answers)
          SELECT id, ${decision.model}, ${yield* Clock.currentTimeMillis}, ${by},
            ${decision.issueCount}, ${decision.worth}, ${decision.severity},
            ${decision.cause}, ${decision.answers}
          FROM issues WHERE id = ${decision.issueId}
          ON CONFLICT (issue_id, model) DO UPDATE SET
            decided_at = excluded.decided_at,
            decided_by = excluded.decided_by,
            issue_count = excluded.issue_count,
            worth = excluded.worth,
            severity = excluded.severity,
            cause = excluded.cause,
            answers = excluded.answers
        `;
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const label = Effect.fn("Store.label")(function* (
      issueId: string,
      worth: boolean,
    ) {
      const rows = yield* sql`
          INSERT INTO labels (issue_id, worth, labelled_at)
          SELECT id, ${worth ? 1 : 0}, ${yield* Clock.currentTimeMillis}
          FROM issues WHERE id = ${target(issueId)} AND count > 0
          ON CONFLICT (issue_id) DO UPDATE SET
            worth = excluded.worth,
            labelled_at = excluded.labelled_at
          RETURNING issue_id
        `.pipe(Effect.mapError((cause) => new StoreError({ cause })));

      if (rows.length === 0) {
        return yield* new IssueNotFound({ issueId });
      }
    });

    const insertNote = (note: {
      readonly issueId: string;
      readonly createdAt: number;
      readonly by: string;
      readonly status: Api.NoteStatus | null;
      readonly text: string;
    }) => sql`
      INSERT INTO notes ${sql.insert({
        issue_id: note.issueId,
        created_at: note.createdAt,
        created_by: note.by,
        status: note.status,
        text: redactGeneric(note.text.trim()),
      })}
    `;

    const setStatus = Effect.fn("Store.setStatus")(
      function* (issueId: string, status: Issue.Status, change: StatusChange) {
        const now = yield* Clock.currentTimeMillis;

        const rows = yield* sql<{ id: string }>`
          UPDATE issues SET
            status = ${status},
            resolved_at = ${status === "resolved" ? now : null},
            regressed_at = NULL
          WHERE id = ${target(issueId)} AND count > 0
          RETURNING id
        `;

        const [row] = rows;

        if (row === undefined) {
          return yield* new IssueNotFound({ issueId });
        }

        yield* insertNote({
          issueId: row.id,
          createdAt: now,
          by: change.by,
          status,
          text: change.note ?? "",
        });
      },
      sql.withTransaction,
      Effect.catchTag("SqlError", toStoreError),
    );

    const addNote = Effect.fn("Store.addNote")(
      function* (issueId: string, text: string, by: string) {
        const rows = yield* sql<{ id: string }>`
          SELECT id FROM issues WHERE id = ${target(issueId)} AND count > 0
        `;

        const [row] = rows;

        if (row === undefined) {
          return yield* new IssueNotFound({ issueId });
        }

        yield* insertNote({
          issueId: row.id,
          createdAt: yield* Clock.currentTimeMillis,
          by,
          status: null,
          text,
        });
      },
      Effect.catchTag("SqlError", toStoreError),
    );

    /** Move what was suggested and dismissed along with issues being merged. */
    const mergeSuggested = Effect.fnUntraced(function* (
      kept: string,
      gone: ReadonlyArray<string>,
      by: string,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const all = [kept, ...gone];

      yield* sql`
        UPDATE merge_suggestions
        SET status = 'merged', decided_at = ${now}, decided_by = ${by}
        WHERE status = 'open' AND issue_a IN ${sql.in(all)}
          AND issue_b IN ${sql.in(all)}
      `;
      // A dismissal holds for the kept issue too. The merged issue's own row
      // stays, for when it's unmerged again
      yield* sql`
        INSERT INTO merge_suggestions
          (issue_a, issue_b, rule, status, created_at, decided_at, decided_by)
        SELECT min(other, ${kept}), max(other, ${kept}), rule, 'dismissed',
          created_at, decided_at, decided_by
        FROM (
          SELECT CASE WHEN issue_a IN ${sql.in(gone)} THEN issue_b
            ELSE issue_a END AS other, *
          FROM merge_suggestions
          WHERE status = 'dismissed'
            AND (issue_a IN ${sql.in(gone)} OR issue_b IN ${sql.in(gone)})
        )
        WHERE other NOT IN ${sql.in(all)}
        ON CONFLICT (issue_a, issue_b) DO UPDATE SET status = 'dismissed',
          decided_at = excluded.decided_at, decided_by = excluded.decided_by
      `;
      yield* sql`
        DELETE FROM merge_suggestions
        WHERE status = 'open'
          AND (issue_a IN ${sql.in(gone)} OR issue_b IN ${sql.in(gone)})
      `;
    });

    const merge = Effect.fn("Store.merge")(
      function* (issueIds: ReadonlyArray<string>, by: string) {
        const found = new Map<string, typeof IssueRow.Type>();

        for (const issueId of issueIds) {
          const row = yield* findIssue(issueId);

          if (Option.isNone(row)) {
            return yield* new IssueNotFound({ issueId });
          }

          found.set(row.value.id, row.value);
        }

        const [kept, ...rest] = [...found.values()].sort(
          (a, b) =>
            a.first_seen - b.first_seen ||
            b.count - a.count ||
            (a.id < b.id ? -1 : 1),
        );

        if (kept === undefined || rest.length === 0) {
          return yield* new NothingToMerge({ issueIds });
        }

        const cause = [kept, ...rest].reduce((best, row) =>
          causeOrder.indexOf(row.kind) < causeOrder.indexOf(best.kind)
            ? row
            : best,
        );

        const merged = mergedStatus(
          yield* sql<{
            status: string;
            resolved_at: number | null;
            regressed_at: number | null;
          }>`
            SELECT status, resolved_at, regressed_at FROM issues
            WHERE id IN ${sql.in([...found.keys()])}
          `,
        );

        for (const { id } of rest) {
          yield* absorb(id, kept.id);
          yield* moveTallies({ from: id, to: kept.id });
        }

        yield* mergeSuggested(
          kept.id,
          rest.map((row) => row.id),
          by,
        );

        yield* sql`
          UPDATE issues SET
            fingerprint = ${cause.fingerprint},
            kind = ${cause.kind},
            title = ${cause.title},
            status = ${merged.status},
            resolved_at = ${merged.resolvedAt},
            regressed_at = ${merged.regressedAt}
          WHERE id = ${kept.id}
        `;
        yield* recountIssue(kept.id);

        const ids = rest.map((row) => row.id);

        yield* insertNote({
          issueId: kept.id,
          createdAt: yield* Clock.currentTimeMillis,
          by,
          status: null,
          text: `Merged ${ids.join(", ")}`,
        });

        return { id: kept.id, merged: ids };
      },
      Effect.provideService(SqlClient.SqlClient, sql),
      sql.withTransaction,
      Effect.catchTag("SqlError", toStoreError),
      Effect.catchTag("SchemaError", (cause) =>
        Effect.fail(new StoreError({ cause })),
      ),
    );

    const latestEvent = SqlSchema.findOneOption({
      Request: Schema.Struct({ id: Schema.String, fingerprint: Schema.String }),
      Result: Schema.Struct({ data: EventJson }),
      execute: ({ id, fingerprint }) => sql`
        SELECT data FROM events WHERE issue_id = ${id} AND fingerprint = ${fingerprint}
        ORDER BY timestamp DESC LIMIT 1
      `,
    });

    /**
     * A new, empty issue for a fingerprint leaving `source`, under its own ID
     * unless that's taken. The caller moves its events and fingerprint in.
     */
    const startIssue = Effect.fnUntraced(function* (
      source: typeof IssueRow.Type,
      fingerprint: string,
      state: {
        readonly status: string;
        readonly resolved_at: number | null;
        readonly regressed_at: number | null;
      },
    ) {
      const id = yield* freeIssueId(fingerprint, { reclaimFrom: source.id });

      const started = Option.map(
        yield* latestEvent({ id: source.id, fingerprint }),
        ({ data }) => Issue.fromEvent(data),
      );

      yield* sql`
        INSERT INTO issues ${sql.insert({
          id,
          fingerprint,
          kind: Option.match(started, {
            onNone: () => source.kind,
            onSome: (issue) => issue.kind,
          }),
          title: Option.match(started, {
            onNone: () => source.title,
            onSome: (issue) => issue.title,
          }),
          first_seen: source.first_seen,
          last_seen: source.last_seen,
          count: 0,
          status: state.status,
          resolved_at: state.resolved_at,
          regressed_at: state.regressed_at,
        })}
      `;
      yield* sql`DELETE FROM issue_redirects WHERE id = ${id}`;

      return id;
    });

    /** Names only the issue, as the error can quote the event. */
    const warnUnread = (id: string) =>
      Effect.logWarning(
        `Couldn't read an event to work out the title of issue ${id} again`,
      );

    /**
     * Give an issue the kind and title of its cause again, from the latest
     * event of each fingerprint it still has. One that holds no events takes
     * them from where rules joined its own.
     */
    const retitle = Effect.fnUntraced(function* (id: string) {
      const owned = yield* sql<{ fingerprint: string; events: number }>`
        WITH counted AS (${countedByFingerprint(id)})
        SELECT fingerprint, (
          SELECT coalesce(SUM(count), 0) FROM counted
          WHERE counted.fingerprint = issue_fingerprints.fingerprint
        ) AS events
        FROM issue_fingerprints WHERE issue_id = ${id}
      `;

      // With none of its own left, only what rules brought in can name it
      const here = owned.some((owner) => owner.events > 0)
        ? owned
        : yield* sql<{ fingerprint: string; events: number }>`
            SELECT fingerprint, COUNT(*) AS events FROM events
            WHERE issue_id = ${id} GROUP BY fingerprint
          `;

      const latestIn = (
        issueId: string,
        part: { readonly fingerprint: string; readonly events: number },
      ) =>
        Effect.map(
          latestEvent({ id: issueId, fingerprint: part.fingerprint }),
          Option.map(({ data }) => ({
            issue: Issue.fromEvent(data),
            events: part.events,
          })),
        );

      // SQLite takes `issue_id` from the row with the latest timestamp
      const elsewhere =
        here.length > 0
          ? []
          : yield* sql<{
              fingerprint: string;
              issue_id: string;
              events: number;
            }>`
              SELECT fingerprint, issue_id, COUNT(*) AS events,
                MAX(timestamp) AS latest
              FROM events
              WHERE (SELECT count FROM issues WHERE id = ${id}) = 0
                AND fingerprint IN (
                  SELECT fingerprint FROM issue_fingerprints
                  WHERE issue_id = ${id}
                )
              GROUP BY fingerprint
            `;

      const found = [
        ...(yield* Effect.forEach(here, (part) => latestIn(id, part))),
        ...(yield* Effect.forEach(elsewhere, (part) =>
          latestIn(part.issue_id, part).pipe(
            // Another issue's event mustn't stop a change to this one
            Effect.catchTag("SchemaError", () =>
              Effect.as(warnUnread(id), Option.none()),
            ),
          ),
        )),
      ];

      const [cause] = found
        .flatMap((latest) => (Option.isSome(latest) ? [latest.value] : []))
        .sort(
          (a, b) =>
            causeOrder.indexOf(a.issue.kind) -
              causeOrder.indexOf(b.issue.kind) || b.events - a.events,
        );

      if (cause !== undefined) {
        yield* sql`
          UPDATE issues SET
            fingerprint = ${cause.issue.fingerprint},
            kind = ${cause.issue.kind},
            title = ${cause.issue.title}
          WHERE id = ${id}
        `;
      }
    });

    /**
     * Send the events a rule joined to an issue, with this fingerprint, back
     * to the fingerprint's own issue, starting it again if it was deleted, and
     * keep the rule from joining them to it again. Deletes the source when that
     * leaves it nothing, or its title and ID would stay where nobody can reach
     * them. Returns the fingerprint's issue's ID, or none when no rule joined
     * any.
     */
    const unjoin = Effect.fnUntraced(function* (
      source: typeof IssueRow.Type,
      fingerprint: string,
      by: string,
    ) {
      const [owner] = yield* sql<{ issue_id: string }>`
        SELECT issue_id FROM issue_fingerprints WHERE fingerprint = ${fingerprint}
      `;

      if (owner?.issue_id === source.id) {
        return Option.none<string>();
      }

      const ruled = yield* sql`
        SELECT 1 FROM events
        WHERE issue_id = ${source.id} AND fingerprint = ${fingerprint}
          AND rule IS NOT NULL
        UNION ALL
        SELECT 1 FROM event_tallies
        WHERE issue_id = ${source.id} AND fingerprint = ${fingerprint}
          AND rule != ''
        LIMIT 1
      `;

      if (ruled.length === 0) {
        return Option.none<string>();
      }

      const id =
        owner?.issue_id ??
        (yield* startIssue(source, fingerprint, {
          status: "open",
          resolved_at: null,
          regressed_at: null,
        }));

      if (owner === undefined) {
        yield* sql`
          INSERT INTO issue_fingerprints ${sql.insert({
            fingerprint,
            issue_id: id,
          })}
        `;
      }

      yield* sql`
        UPDATE events SET issue_id = ${id}, rule = NULL
        WHERE issue_id = ${source.id}
          AND fingerprint = ${fingerprint}
          AND rule IS NOT NULL
      `;
      yield* moveTallies({
        from: source.id,
        to: id,
        fingerprint,
        ruledOnly: true,
        clearRule: true,
      });
      yield* sql`
        INSERT OR IGNORE INTO rule_splits ${sql.insert({
          fingerprint,
          issue_id: source.id,
        })}
      `;
      yield* recountIssue(id);
      yield* recountIssue(source.id);

      const now = yield* Clock.currentTimeMillis;

      yield* insertNote({
        issueId: id,
        createdAt: now,
        by,
        status: null,
        text: `Unmerged from ${source.id}`,
      });

      const emptied = yield* sql`
        SELECT 1 FROM issues WHERE id = ${source.id} AND ${nothingLeft}
      `;

      if (emptied.length > 0) {
        // The splits hold for when its own fingerprint happens again, which
        // starts an issue under the same ID
        yield* deleteRows(source.id, { keepSplits: true });

        return Option.some(id);
      }

      yield* insertNote({
        issueId: source.id,
        createdAt: now,
        by,
        status: null,
        text: `Unmerged ${id}`,
      });
      yield* keepApart(source.id, id, by);

      return Option.some(id);
    });

    const unmerge = Effect.fn("Store.unmerge")(
      function* (issueId: string, fingerprint: string, by: string) {
        const row = yield* findIssue(issueId);

        if (Option.isNone(row)) {
          return yield* new IssueNotFound({ issueId });
        }

        const source = row.value;

        const owned = yield* sql<{ fingerprint: string; events: number }>`
          WITH counted AS (${countedByFingerprint(source.id)})
          SELECT fingerprint, (
            SELECT coalesce(SUM(count), 0) FROM counted
            WHERE counted.fingerprint = issue_fingerprints.fingerprint
          ) AS events
          FROM issue_fingerprints WHERE issue_id = ${source.id}
        `;

        if (!owned.some((owner) => owner.fingerprint === fingerprint)) {
          const unjoined = yield* unjoin(source, fingerprint, by);

          if (Option.isSome(unjoined)) {
            return unjoined.value;
          }

          return yield* new FingerprintNotFound({
            issueId: source.id,
            fingerprint,
          });
        }

        if (owned.length < 2) {
          return yield* new NothingToUnmerge({ issueId: source.id });
        }

        const now = yield* Clock.currentTimeMillis;

        const status = yield* sql<{
          status: string;
          resolved_at: number | null;
          regressed_at: number | null;
        }>`SELECT status, resolved_at, regressed_at FROM issues WHERE id = ${source.id}`;

        const id = yield* startIssue(source, fingerprint, {
          status: status[0]?.status ?? "open",
          resolved_at: status[0]?.resolved_at ?? null,
          regressed_at: status[0]?.regressed_at ?? null,
        });

        yield* sql`
          UPDATE events SET issue_id = ${id}, rule = NULL
          WHERE issue_id = ${source.id} AND fingerprint = ${fingerprint}
        `;
        yield* moveTallies({
          from: source.id,
          to: id,
          fingerprint,
          clearRule: true,
        });
        yield* sql`
          UPDATE issue_fingerprints SET issue_id = ${id}, rule = NULL
          WHERE fingerprint = ${fingerprint}
        `;
        yield* recountIssue(id);
        yield* recountIssue(source.id);
        yield* retitle(source.id);

        yield* insertNote({
          issueId: source.id,
          createdAt: now,
          by,
          status: null,
          text: `Unmerged ${id}`,
        });
        yield* insertNote({
          issueId: id,
          createdAt: now,
          by,
          status: null,
          text: `Unmerged from ${source.id}`,
        });
        // Unmerging says they aren't the same, so it counts as dismissing
        yield* keepApart(source.id, id, by);

        return id;
      },
      Effect.provideService(SqlClient.SqlClient, sql),
      sql.withTransaction,
      Effect.catchTag("SqlError", toStoreError),
      Effect.catchTag("SchemaError", (cause) =>
        Effect.fail(new StoreError({ cause })),
      ),
    );

    /**
     * The event count of the issue a delete is of. Never the one a merged ID
     * leads to: every other action can be undone, and this one can't.
     */
    const deletable = Effect.fnUntraced(function* (issueId: string) {
      const [redirect] = yield* sql<{ issue_id: string }>`
        SELECT issue_id FROM issue_redirects WHERE id = ${issueId}
      `;

      if (redirect !== undefined) {
        return yield* new IssueRedirected({
          issueId,
          targetId: redirect.issue_id,
        });
      }

      const [issue] = yield* sql<{ count: number }>`
        SELECT count FROM issues WHERE id = ${issueId} AND count > 0
      `;

      if (issue === undefined) {
        return yield* new IssueNotFound({ issueId });
      }

      return issue.count;
    });

    /**
     * Delete the splits of these fingerprints from issues that are gone, kept
     * when unmerging emptied them. A fingerprint can quote its events, and
     * nothing else would delete them.
     */
    const deleteLooseSplits = (fingerprints: Statement.Fragment) => sql`
      DELETE FROM rule_splits WHERE fingerprint IN (${fingerprints})
        AND issue_id NOT IN (SELECT id FROM issues)
        AND issue_id NOT IN (SELECT id FROM issue_redirects)
    `;

    /**
     * Delete an issue's rows. `keepSplits` leaves what keeps rules from joining
     * other issues' fingerprints to its ID. Returns the fingerprints it owned.
     */
    const deleteRows = Effect.fnUntraced(function* (
      id: string,
      { keepSplits = false }: { readonly keepSplits?: boolean } = {},
    ) {
      // Foreign keys are off, so nothing goes by itself
      yield* deleteLooseSplits(
        sql`SELECT fingerprint FROM issue_fingerprints WHERE issue_id = ${id}`,
      );

      const owned = yield* sql<{ fingerprint: string }>`
        DELETE FROM issue_fingerprints WHERE issue_id = ${id}
        RETURNING fingerprint
      `;

      yield* sql`DELETE FROM events WHERE issue_id = ${id}`;
      yield* sql`DELETE FROM event_tallies WHERE issue_id = ${id}`;
      // The merged issues' suggestions go too, as their events did, and only
      // the redirects say which those are
      const gone = sql`SELECT ${id} UNION SELECT id FROM issue_redirects WHERE issue_id = ${id}`;
      yield* sql`
        DELETE FROM merge_suggestions
        WHERE issue_a IN (${gone}) OR issue_b IN (${gone})
      `;
      yield* sql`DELETE FROM issue_redirects WHERE issue_id = ${id}`;
      yield* sql`
        DELETE FROM rule_splits WHERE issue_id = ${id}
        ${keepSplits ? sql`AND fingerprint NOT IN (SELECT fingerprint FROM issue_fingerprints)` : sql``}
      `;
      yield* sql`DELETE FROM decisions WHERE issue_id = ${id}`;
      yield* sql`DELETE FROM suggestions WHERE issue_id = ${id}`;
      yield* sql`DELETE FROM labels WHERE issue_id = ${id}`;
      yield* sql`DELETE FROM notes WHERE issue_id = ${id}`;
      yield* sql`DELETE FROM issues WHERE id = ${id}`;

      return owned.map((row) => row.fingerprint);
    });

    /** An issue with no events, nor any of its own that a rule joined elsewhere. */
    const nothingLeft = sql`
      issues.count = 0
      AND NOT EXISTS (
        SELECT 1 FROM issue_fingerprints AS own
        WHERE own.issue_id = issues.id AND (
          own.fingerprint IN (SELECT fingerprint FROM events)
          OR own.fingerprint IN (SELECT fingerprint FROM event_tallies)
        )
      )
    `;

    /**
     * Delete the hidden issues of these fingerprints that have nothing left
     * anywhere: a rule had joined all their events elsewhere, and their titles
     * still came from those. Returns the fingerprints they owned.
     */
    const deleteEmptied = Effect.fnUntraced(function* (
      fingerprints: ReadonlyArray<string>,
    ) {
      const owned: Array<string> = [];

      for (const chunk of chunks(fingerprints)) {
        const emptied = yield* sql<{ id: string }>`
          SELECT DISTINCT issues.id FROM issue_fingerprints
          JOIN issues ON issues.id = issue_fingerprints.issue_id
          WHERE ${sql.in("issue_fingerprints.fingerprint", chunk)}
            AND ${nothingLeft}
        `;

        for (const { id } of emptied) {
          owned.push(...(yield* deleteRows(id)));
        }
      }

      return owned;
    });

    /**
     * Delete the warnings of these fingerprints' programs, unless an issue
     * still has one of the programs they're counted under.
     */
    const deleteWarnings = Effect.fnUntraced(function* (
      fingerprints: ReadonlyArray<string>,
    ) {
      const gone = programsOf(fingerprints);

      if (gone.length === 0) {
        return;
      }

      const remaining = yield* sql<{ fingerprint: string }>`
        SELECT issue_fingerprints.fingerprint FROM issue_fingerprints
        JOIN issues ON issues.id = issue_fingerprints.issue_id
        WHERE issues.count > 0
      `;

      const kept = programsOf(remaining.map((row) => row.fingerprint));
      const orphaned = sql`${ofPrograms(gone)} AND NOT ${ofPrograms(kept)}`;

      yield* sql`
        DELETE FROM warning_uploads
        WHERE warning_id IN (SELECT id FROM warnings WHERE ${orphaned})
      `;
      yield* sql`DELETE FROM warnings WHERE ${orphaned}`;
    });

    /**
     * Free each of an issue's fingerprints in `lost` that no issue has events
     * of: one a rule joined elsewhere still belongs to it.
     */
    const freeFingerprints = Effect.fnUntraced(function* (
      id: string,
      lost: ReadonlyArray<string>,
    ) {
      for (const chunk of chunks(lost)) {
        const freed = yield* sql<{ fingerprint: string }>`
          DELETE FROM issue_fingerprints
          WHERE ${sql.in("fingerprint", chunk)} AND issue_id = ${id}
            AND fingerprint NOT IN (SELECT fingerprint FROM events)
            AND fingerprint NOT IN (SELECT fingerprint FROM event_tallies)
          RETURNING fingerprint
        `;

        for (const { fingerprint } of freed) {
          yield* deleteLooseSplits(sql`${fingerprint}`);

          const redirected = yield* sql<{ id: string }>`
            DELETE FROM issue_redirects
            WHERE id = ${Fingerprint.issueId(fingerprint)} AND issue_id = ${id}
            RETURNING id
          `;

          // Nothing leads from the merged issue's ID any more, so its
          // suggestions go too
          for (const { id: gone } of redirected) {
            yield* sql`
              DELETE FROM merge_suggestions
              WHERE issue_a = ${gone} OR issue_b = ${gone}
            `;
          }
        }
      }
    });

    /**
     * Free the fingerprints in `lost` that no issue has events of any more from
     * the issues that own them, as a rule had joined their last ones to the
     * issue they were deleted from. Run it after `deleteEmptied`.
     */
    const freeElsewhere = Effect.fnUntraced(function* (
      lost: ReadonlyArray<string>,
    ) {
      const freed = new Map<string, Array<string>>();

      for (const chunk of chunks(lost)) {
        const owners = yield* sql<{ fingerprint: string; issue_id: string }>`
          SELECT fingerprint, issue_id FROM issue_fingerprints
          WHERE ${sql.in("fingerprint", chunk)}
            AND fingerprint NOT IN (SELECT fingerprint FROM events)
            AND fingerprint NOT IN (SELECT fingerprint FROM event_tallies)
        `;

        for (const { fingerprint, issue_id } of owners) {
          freed.set(issue_id, [...(freed.get(issue_id) ?? []), fingerprint]);
        }
      }

      for (const [id, fingerprints] of freed) {
        yield* freeFingerprints(id, fingerprints);
        // Its title can come from the events that went. It isn't the issue being
        // deleted from, so an event of its own that can't be read mustn't stop
        // that
        yield* retitle(id).pipe(
          Effect.catchTag("SchemaError", () => warnUnread(id)),
        );
      }
    });

    /**
     * Delete an issue with everything only it had. `lost` are the fingerprints
     * of any of its events already deleted.
     */
    const removeIssue = Effect.fnUntraced(function* (
      id: string,
      lost: ReadonlyArray<string> = [],
    ) {
      const rows = yield* sql<{ fingerprint: string }>`
        SELECT fingerprint FROM events WHERE issue_id = ${id}
        UNION
        SELECT fingerprint FROM event_tallies WHERE issue_id = ${id}
      `;

      const held = [...lost, ...rows.map((row) => row.fingerprint)];
      const owned = yield* deleteRows(id);
      const emptied = yield* deleteEmptied(held);

      yield* freeElsewhere(held);
      yield* deleteWarnings([...held, ...owned, ...emptied]);
    });

    /**
     * Settle an issue after some of its events were deleted, from the
     * fingerprints they had, and delete it when none are left. Returns whether
     * it was.
     */
    const settleIssue = Effect.fnUntraced(function* (
      id: string,
      lost: ReadonlyArray<string>,
    ) {
      yield* recountIssue(id);

      const [issue] = yield* sql<{ count: number }>`
        SELECT count FROM issues WHERE id = ${id}
      `;

      if (issue?.count === 0) {
        yield* removeIssue(id, lost);

        return true;
      }

      yield* freeFingerprints(id, lost);
      yield* retitle(id);

      const emptied = yield* deleteEmptied(lost);

      yield* freeElsewhere(lost);
      yield* deleteWarnings([...lost, ...emptied]);

      return false;
    });

    /**
     * Delete the suggested fixes based on any of the events `where` picks,
     * since their text can quote them, whichever issue has them: unmerging
     * leaves a fix behind when its events go. Run it first.
     *
     * CROSS JOIN has SQLite read the evidence first and find each event by its
     * key. Left to choose, it reads all the issue's events again for every fix.
     */
    const deleteSuggestionsOn = (where: Statement.Fragment) => sql`
      DELETE FROM suggestions WHERE EXISTS (
        SELECT 1 FROM json_each(suggestions.evidence) AS used
        CROSS JOIN events
          ON events.host = json_extract(used.value, '$.host')
          AND events.id = json_extract(used.value, '$.id')
        WHERE ${where}
      )
    `;

    const deleteIssue = Effect.fn("Store.deleteIssue")(
      function* (issueId: string) {
        const count = yield* deletable(issueId);

        yield* deleteSuggestionsOn(sql`events.issue_id = ${issueId}`);
        yield* removeIssue(issueId);

        return count;
      },
      Effect.provideService(SqlClient.SqlClient, sql),
      sql.withTransaction,
      Effect.tap(() => clearDeleted),
      Effect.catchTag("SqlError", toStoreError),
    );

    const deleteEvent = Effect.fn("Store.deleteEvent")(
      function* (issueId: string, host: string, eventId: string) {
        yield* deletable(issueId);

        const event = sql`events.issue_id = ${issueId} AND events.host = ${host} AND events.id = ${eventId}`;

        yield* deleteSuggestionsOn(event);

        const [deleted] = yield* sql<{ fingerprint: string }>`
          DELETE FROM events WHERE ${event} RETURNING fingerprint
        `;

        if (deleted === undefined) {
          return yield* new EventNotFound({ issueId, host, eventId });
        }

        return {
          deleted: 1,
          issueDeleted: yield* settleIssue(issueId, [deleted.fingerprint]),
        };
      },
      Effect.provideService(SqlClient.SqlClient, sql),
      sql.withTransaction,
      Effect.tap(() => clearDeleted),
      Effect.catchTag("SqlError", toStoreError),
      Effect.catchTag("SchemaError", (cause) =>
        Effect.fail(new StoreError({ cause })),
      ),
    );

    const deleteHostEvents = Effect.fn("Store.deleteHostEvents")(
      function* (issueId: string, host: string) {
        yield* deletable(issueId);

        const events = sql`events.issue_id = ${issueId} AND events.host = ${host}`;

        yield* deleteSuggestionsOn(events);

        const stored = yield* sql<{ fingerprint: string }>`
          DELETE FROM events WHERE ${events} RETURNING fingerprint
        `;

        const expired = yield* sql<{ fingerprint: string; count: number }>`
          DELETE FROM event_tallies
          WHERE issue_id = ${issueId} AND host = ${host}
          RETURNING fingerprint, count
        `;

        const deleted = expired.reduce(
          (sum, tally) => sum + tally.count,
          stored.length,
        );

        if (deleted === 0) {
          return yield* new HostEventsNotFound({ issueId, host });
        }

        return {
          deleted,
          issueDeleted: yield* settleIssue(issueId, [
            ...new Set(
              [...stored, ...expired].map(({ fingerprint }) => fingerprint),
            ),
          ]),
        };
      },
      Effect.provideService(SqlClient.SqlClient, sql),
      sql.withTransaction,
      Effect.tap(() => clearDeleted),
      Effect.catchTag("SqlError", toStoreError),
      Effect.catchTag("SchemaError", (cause) =>
        Effect.fail(new StoreError({ cause })),
      ),
    );

    const labelledDecisions = SqlSchema.findAll({
      Request: Schema.Void,
      Result: LabelledDecision,
      execute: () => sql`
        SELECT decisions.model, decisions.worth, labels.worth AS label
        FROM decisions JOIN labels USING (issue_id)
        ORDER BY decisions.model
      `,
    })(undefined).pipe(
      Effect.mapError((cause) => new StoreError({ cause })),
      Effect.withSpan("Store.labelledDecisions"),
    );

    const countSince = (table: "decisions" | "suggestions", column: string) =>
      Effect.fn(`Store.${table}Since`)(
        function* (model: string, since: number) {
          const rows = yield* sql<{ count: number }>`
            SELECT count(*) AS count FROM ${sql(table)}
            WHERE model = ${model} AND ${sql(column)} >= ${since}
          `;

          return rows[0]?.count ?? 0;
        },
        Effect.mapError((cause) => new StoreError({ cause })),
      );

    const decidedSince = countSince("decisions", "decided_at");
    const suggestedSince = countSince("suggestions", "suggested_at");

    const listUnsuggested = SqlSchema.findAll({
      Request: Schema.Struct({
        model: Schema.String,
        decisionModel: Schema.String,
        worth: Schema.Finite,
        limit: Schema.Int,
        after: Schema.UndefinedOr(
          Schema.Struct({ lastSeen: Schema.Finite, id: Schema.String }),
        ),
      }),
      Result: IssueRow,
      execute: ({ model, decisionModel, worth, limit, after }) => sql`
        SELECT issues.* FROM issues JOIN decisions ON decisions.issue_id = issues.id
        WHERE decisions.model = ${decisionModel}
          AND decisions.worth >= ${worth}
          AND issues.count > 0
          AND issues.status = 'open'
          AND issues.id NOT IN (
            SELECT issue_id FROM suggestions WHERE model = ${model}
          )
        ${after === undefined ? sql`` : sql`AND (issues.last_seen, issues.id) < (${after.lastSeen}, ${after.id})`}
        ORDER BY issues.last_seen DESC, issues.id DESC
        LIMIT ${limit}
      `,
    });

    const unsuggested = Effect.fn("Store.unsuggested")(
      function* (options: {
        readonly model: string;
        readonly decisionModel: string;
        readonly worth: number;
        readonly limit: number;
        readonly after?: Position | undefined;
      }) {
        const rows = yield* listUnsuggested({
          ...options,
          after: options.after,
        });

        const now = yield* Clock.currentTimeMillis;

        return rows.map((row) => toIssue(row, now, windows));
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const saveSuggestion = Effect.fn("Store.saveSuggestion")(
      function* (suggestion: StoredSuggestion, by: string) {
        yield* sql`
          INSERT INTO suggestions (issue_id, model, suggested_at, suggested_by,
            issue_count, text, evidence)
          SELECT id, ${suggestion.model}, ${yield* Clock.currentTimeMillis}, ${by},
            ${suggestion.issueCount}, ${suggestion.text}, ${suggestion.evidence}
          FROM issues WHERE id = ${suggestion.issueId}
          -- Its text can quote events deleted while it was being written
          AND NOT EXISTS (
            SELECT 1 FROM json_each(${suggestion.evidence}) AS used
            WHERE NOT EXISTS (
              SELECT 1 FROM events
              WHERE events.host = json_extract(used.value, '$.host')
                AND events.id = json_extract(used.value, '$.id')
            )
          )
          ON CONFLICT (issue_id, model) DO UPDATE SET
            suggested_at = excluded.suggested_at,
            suggested_by = excluded.suggested_by,
            issue_count = excluded.issue_count,
            text = excluded.text,
            evidence = excluded.evidence
        `;
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    const copyTo = Effect.fn("Store.copyTo")(
      function* (path: string) {
        yield* sql`VACUUM INTO ${path}`;
      },
      Effect.mapError((cause) => new StoreError({ cause })),
    );

    return Store.of({
      cursor,
      redactionKey,
      remember,
      resolve,
      pendingRedactions,
      redactionsUploaded,
      pruneRedactions,
      expire,
      record,
      add,
      addWarnings,
      issues,
      issueCounts,
      hosts,
      issue,
      events,
      review,
      similar,
      suggestMerges,
      dismissMergeSuggestion,
      restoreMergeSuggestion,
      addToken,
      tokenName,
      tokens,
      removeToken,
      pending,
      uploaded,
      pendingWarnings,
      warningsUploaded,
      undecided,
      decidedSince,
      saveDecision,
      label,
      setStatus,
      addNote,
      merge,
      unmerge,
      deleteIssue,
      deleteEvent,
      deleteHostEvents,
      labelledDecisions,
      unsuggested,
      suggestedSince,
      saveSuggestion,
      copyTo,
    });
  });

  /** This store as the vault for redaction tokens' key and values. */
  static readonly layerVault = Layer.effect(
    RedactionVault,
    Effect.gen(function* () {
      const store = yield* Store;

      return RedactionVault.of({
        key: store.redactionKey,
        remember: (redactions) =>
          store.remember(redactions).pipe(Effect.asVoid),
      });
    }),
  );

  /** A store in the given SQLite database file, migrated before use. */
  static readonly layerFile = (filename: string) =>
    Layer.effect(Store, Store.make).pipe(
      Layer.provide(SqliteMigrator.layer({ loader: migrations })),
      Layer.provide(SqliteClient.layer({ filename })),
    );

  /**
   * A store in `$XDG_STATE_HOME/triage`, unless the given environment
   * variable names another file, creating its directory when needed.
   */
  static readonly layerState = (file: string, variable: string) =>
    Layer.unwrap(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const filename = yield* stateFile(file, variable);

        yield* fs.makeDirectory(path.dirname(filename), { recursive: true });

        return Store.layerFile(filename);
      }),
    );

  /** This machine's events, at `$TRIAGE_DB` or `triage.db`. */
  static readonly layer = Store.layerState("triage.db", "TRIAGE_DB");

  /** The server's events from every host, at `$TRIAGE_SERVER_DB` or `server.db`. */
  static readonly layerServer = Store.layerState(
    "server.db",
    "TRIAGE_SERVER_DB",
  );
}

/** Where the server's store is: `$TRIAGE_SERVER_DB`, or `server.db`. */
export const serverStoreFile = stateFile("server.db", "TRIAGE_SERVER_DB");
