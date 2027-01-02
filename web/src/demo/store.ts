/**
 * Answers the real server's questions from the demo's data, the way
 * `src/store/Store.ts` answers them from its database.
 */
import { Api, Event, Fingerprint, Issue } from "@timmo001/effect-triage";
import { Schema } from "effect";
import type { DemoData, Expired } from "./data.js";

/** The fixture the public demo leaves out, for `arriving.ts`. */
export const arrivingKey = "photo-viewer-crash";

const decodeEvents = Schema.decodeUnknownSync(Schema.Array(Event.Event));

/** SQLite's `ORDER BY` on text: by code point, not by locale. */
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const oneOf = <A>(wanted: ReadonlyArray<A> | undefined, value: A) =>
  wanted === undefined || wanted.length === 0 || wanted.includes(value);

export const demoStore = (data: DemoData, openedAt: number) => {
  const at = <A extends { readonly firstSeen: number; lastSeen: number }>(
    times: A,
  ) => ({
    ...times,
    firstSeen: openedAt + times.firstSeen,
    lastSeen: openedAt + times.lastSeen,
  });

  const issues = data.issues.map((issue) => {
    const events = decodeEvents(issue.events).map((event): Event.Event => ({
      ...event,
      timestamp: openedAt + event.timestamp,
    }));

    const expired: ReadonlyArray<Expired> = issue.expired.map(at);

    const times = [
      ...events.map((event) => event.timestamp),
      ...expired.flatMap((tally) => [tally.firstSeen, tally.lastSeen]),
    ];

    return {
      ...issue,
      events,
      expired,
      firstSeen: Math.min(...times),
      lastSeen: Math.max(...times),
      count:
        events.length +
        expired.reduce((total, tally) => total + tally.count, 0),
      hosts: [
        ...new Set([...events, ...expired].map((entry) => entry.host)),
      ].toSorted(compare),
    };
  });

  type Stored = (typeof issues)[number];

  const byId = new Map(issues.map((issue) => [issue.id, issue]));

  const state = (issue: Stored, now: number): Issue.State => {
    if (issue.status !== undefined && issue.status !== "open") {
      return issue.status;
    }

    if (
      issue.regressedAt !== undefined &&
      now - (openedAt + issue.regressedAt) < Issue.recentMillis
    ) {
      return "regressed";
    }

    if (now - issue.firstSeen < Issue.newMillis) {
      return "new";
    }

    return now - issue.lastSeen < Issue.recentMillis ? "ongoing" : "quiet";
  };

  const toIssue = (issue: Stored, now: number): Issue.Issue => ({
    id: issue.id,
    fingerprint: issue.fingerprint,
    kind: issue.kind,
    title: issue.title,
    firstSeen: issue.firstSeen,
    lastSeen: issue.lastSeen,
    count: issue.count,
    state: state(issue, now),
  });

  const toSummary = (issue: Stored, now: number): Api.IssueSummary =>
    Object.assign(
      toIssue(issue, now),
      { hosts: issue.hosts },
      issue.decisions[0] !== undefined && { worth: issue.decisions[0].worth },
      issue.label !== undefined && { label: issue.label },
    );

  const written = <A extends { readonly suggestedAt: number }>(suggestion: A) =>
    Object.assign({}, suggestion, {
      suggestedAt: openedAt + suggestion.suggestedAt,
    });

  const created = <A extends { readonly createdAt: number }>(note: A) =>
    Object.assign({}, note, { createdAt: openedAt + note.createdAt });

  const labelRank: Record<Api.LabelFilter, number> = {
    worth: 0,
    noise: 1,
    none: 2,
  };

  const suggestedWith = (issue: (typeof issues)[number]) =>
    issues.flatMap((other) => {
      const same = [
        issue.sameAs?.key === other.key ? issue.sameAs : undefined,
        other.sameAs?.key === issue.key ? other.sameAs : undefined,
      ].find((found) => found !== undefined);

      return same === undefined ? [] : [{ other, rule: same.rule }];
    });

  const filtered = (filters: Api.IssueFilters, now: number) => {
    const search = filters.search?.toLowerCase() ?? "";

    return issues
      .filter(
        (issue) =>
          (filters.host === undefined ||
            filters.host.length === 0 ||
            issue.hosts.some((host) => filters.host?.includes(host))) &&
          oneOf(filters.kind, issue.kind) &&
          oneOf(filters.label, issue.label ?? "none") &&
          (filters.suggested !== true || suggestedWith(issue).length > 0) &&
          issue.title.toLowerCase().includes(search),
      )
      .map((issue) => toSummary(issue, now));
  };

  const groupOrder: Record<
    Api.IssueGrouping,
    (a: Api.IssueSummary, b: Api.IssueSummary) => number
  > = {
    state: (a, b) =>
      Issue.State.literals.indexOf(a.state) -
      Issue.State.literals.indexOf(b.state),
    kind: (a, b) => compare(a.kind, b.kind),
    label: (a, b) =>
      labelRank[a.label ?? "none"] - labelRank[b.label ?? "none"],
  };

  const sortOrder: Record<
    Api.IssueSort,
    (a: Api.IssueSummary, b: Api.IssueSummary) => number
  > = {
    lastSeen: (a, b) => a.lastSeen - b.lastSeen,
    firstSeen: (a, b) => a.firstSeen - b.firstSeen,
    count: (a, b) => a.count - b.count,
    worth: (a, b) => (a.worth ?? 0) - (b.worth ?? 0),
    title: (a, b) => compare(a.title.toLowerCase(), b.title.toLowerCase()),
  };

  return {
    list: (
      query: Api.IssueFilters & {
        readonly state?: ReadonlyArray<Issue.State> | undefined;
        readonly sort?: Api.IssueSort | undefined;
        readonly order?: Api.SortOrder | undefined;
        readonly group?: Api.IssueGrouping | undefined;
      },
      page: { readonly limit: number; readonly offset: number },
    ): ReadonlyArray<Api.IssueSummary> => {
      const sort = query.sort ?? "lastSeen";
      const direction = query.order === "asc" ? 1 : -1;

      return filtered(query, Date.now())
        .filter((issue) => oneOf(query.state, issue.state))
        .toSorted(
          (a, b) =>
            (query.group === undefined ? 0 : groupOrder[query.group](a, b)) ||
            // Issues without a worth come last, whichever way it's sorted.
            (sort === "worth"
              ? Number(a.worth === undefined) - Number(b.worth === undefined)
              : 0) ||
            direction * sortOrder[sort](a, b) ||
            compare(a.id, b.id),
        )
        .slice(page.offset, page.offset + page.limit);
    },

    counts: (filters: Api.IssueFilters): Api.IssueCounts => {
      const matching = filtered(filters, Date.now());

      const states: Record<Issue.State, number> = {
        regressed: 0,
        new: 0,
        ongoing: 0,
        quiet: 0,
        resolved: 0,
        muted: 0,
      };

      for (const issue of matching) {
        states[issue.state] += 1;
      }

      return { total: matching.length, states };
    },

    review: (id: string): Api.IssueReview | undefined => {
      const issue = byId.get(id);

      if (issue === undefined) {
        return undefined;
      }

      const now = Date.now();
      const latest = issue.events.slice(0, Api.latestEvents);

      const nearby = issues
        .filter((other) => other.id !== issue.id)
        .flatMap((other) => {
          const beside = (mine: Event.Event) =>
            other.events.filter(
              (theirs) =>
                theirs.host === mine.host &&
                Math.abs(theirs.timestamp - mine.timestamp) <= Api.nearbyMillis,
            );

          const near = latest.filter((mine) => beside(mine).length > 0).length;

          return near === 0
            ? []
            : [
                {
                  summary: Object.assign(toSummary(other, now), { near }),
                  latest: Math.max(
                    ...latest.flatMap(beside).map((event) => event.timestamp),
                  ),
                },
              ];
        })
        .toSorted(
          (a, b) => b.summary.near - a.summary.near || b.latest - a.latest,
        )
        .slice(0, Api.maxNearby)
        .map((entry) => entry.summary)
        .toSorted((a, b) => b.near - a.near || b.lastSeen - a.lastSeen);

      const fingerprints = [issue.fingerprint, ...issue.merged]
        .map((fingerprint) => ({
          fingerprint,
          count:
            issue.events.filter(
              (event) => Fingerprint.fingerprint(event) === fingerprint,
            ).length +
            // Expired events are tallied under the issue's own fingerprint.
            (fingerprint === issue.fingerprint
              ? issue.count - issue.events.length
              : 0),
        }))
        .toSorted(
          (a, b) => b.count - a.count || compare(a.fingerprint, b.fingerprint),
        );

      const hosts = issue.hosts
        .map((host) => {
          const events = issue.events.filter((event) => event.host === host);
          const tallies = issue.expired.filter((tally) => tally.host === host);

          return {
            host,
            count:
              events.length +
              tallies.reduce((total, tally) => total + tally.count, 0),
            firstSeen: Math.min(
              ...events.map((event) => event.timestamp),
              ...tallies.map((tally) => tally.firstSeen),
            ),
            lastSeen: Math.max(
              ...events.map((event) => event.timestamp),
              ...tallies.map((tally) => tally.lastSeen),
            ),
          };
        })
        .toSorted((a, b) => b.count - a.count || compare(a.host, b.host));

      return {
        issue: toIssue(issue, now),
        events: latest,
        warnings: issue.warnings.map(at),
        expired: issue.count - issue.events.length,
        decisions: issue.decisions.map((decision) =>
          Object.assign({}, decision, {
            decidedAt: openedAt + decision.decidedAt,
          }),
        ),
        suggestions: issue.suggestions.map(written),
        notes: issue.notes.map(created),
        ...(issue.label !== undefined && { label: issue.label }),
        hosts,
        fingerprints,
        nearby,
        mergeSuggestions: suggestedWith(issue).map(({ other, rule }) =>
          Object.assign(toSummary(other, now), { rule }),
        ),
      };
    },

    events: (
      id: string,
      page: { readonly limit: number; readonly offset: number },
    ): Api.IssueEvents | undefined => {
      const issue = byId.get(id);

      return (
        issue && {
          total: issue.events.length,
          expired: issue.count - issue.events.length,
          events: issue.events.slice(page.offset, page.offset + page.limit),
        }
      );
    },

    similar: (
      id: string,
      limit: number,
    ): ReadonlyArray<Api.SimilarIssue> | undefined => {
      const issue = byId.get(id);

      if (issue === undefined) {
        return undefined;
      }

      const now = Date.now();
      const family = Fingerprint.family(issue.fingerprint);

      const resolved = (other: Stored) =>
        Number(state(other, now) === "resolved");

      return issues
        .filter(
          (other) =>
            other.id !== issue.id && other.fingerprint.startsWith(family),
        )
        .toSorted(
          (a, b) =>
            resolved(b) - resolved(a) ||
            b.lastSeen - a.lastSeen ||
            compare(a.id, b.id),
        )
        .slice(0, limit)
        .map((other) =>
          Object.assign(toSummary(other, now), {
            suggestions: other.suggestions.map(written),
            notes: other.notes.map(created),
          }),
        );
    },

    hosts: (): ReadonlyArray<Api.HostSummary> => {
      const hosts = [...new Set(issues.flatMap((issue) => issue.hosts))];

      return hosts
        .map((host) => {
          const mine = issues.filter((issue) => issue.hosts.includes(host));

          const events = mine.flatMap((issue) =>
            issue.events.filter((event) => event.host === host),
          );

          const tallies = mine.flatMap((issue) =>
            issue.expired.filter((tally) => tally.host === host),
          );

          return {
            host,
            events:
              events.length +
              tallies.reduce((total, tally) => total + tally.count, 0),
            issues: mine.length,
            lastSeen: Math.max(
              ...events.map((event) => event.timestamp),
              ...tallies.map((tally) => tally.lastSeen),
            ),
          };
        })
        .toSorted((a, b) => b.lastSeen - a.lastSeen);
    },

    backups: (): ReadonlyArray<Api.BackupFile> =>
      data.backups.map((backup) =>
        Object.assign({}, backup, { at: openedAt + backup.at }),
      ),
  };
};
