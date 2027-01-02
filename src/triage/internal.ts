import { Api, type Event, type Issue } from "@timmo001/effect-triage";
import { Effect, Struct } from "effect";
import type { Position } from "../store/Store.js";
import type { Work, WorkError } from "./Work.js";

const privateIpv4 = (octets: ReadonlyArray<number>) => {
  const [a = -1, b = -1] = octets;

  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
};

/** Names that only mean something on a local network. */
const localSuffixes = [
  ".local",
  ".lan",
  ".home.arpa",
  ".internal",
  ".localhost",
];

/**
 * Whether `url` is on this machine or its own network: a loopback, private or
 * link-local address, `localhost`, a single-label name such as a container's,
 * or a name only a local network uses, such as `nas.local`. Anything else,
 * including a URL that can't be read, counts as outside.
 */
export const isInternalUrl = (url: string): boolean => {
  if (!URL.canParse(url)) {
    return false;
  }

  const host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");

  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return privateIpv4(host.split(".").map(Number));
  }

  if (host.includes(":")) {
    return host === "::1" || /^(?:fe[89ab]|f[cd])[0-9a-f]*:/.test(host);
  }

  return (
    host === "localhost" ||
    !host.includes(".") ||
    localSuffixes.some((suffix) => host.endsWith(suffix))
  );
};

/** A redaction token, such as `<ip:71d0a3c2e94b>`. */
const tokenPattern = /<[a-z]+:[0-9a-f]{12}>/g;

/**
 * An issue and its events with each redaction token whose value this machine
 * keeps replaced by that value, for a model on this machine or its own network.
 * Tokens without a known value stay as they are. Only text that goes into a
 * model's description changes.
 */
export const revealed = Effect.fnUntraced(function* (
  work: Pick<Work["Service"], "values">,
  issue: Issue.Issue,
  events: ReadonlyArray<Event.Event>,
) {
  const texts = [
    issue.title,
    ...events.flatMap((event) => [
      event.message,
      event.unit ?? "",
      ...(event.breadcrumbs ?? []),
    ]),
  ];

  const tokens = [
    ...new Set(texts.flatMap((text) => text.match(tokenPattern) ?? [])),
  ];

  if (tokens.length === 0) {
    return { issue, events };
  }

  const values = new Map(
    (yield* work.values(tokens)).map(({ token, value }) => [token, value]),
  );

  const reveal = (text: string) =>
    text.replace(tokenPattern, (token) => values.get(token) ?? token);

  return {
    issue: Struct.evolve(issue, { title: reveal }),
    events: events.map((event) =>
      Struct.evolve(event, {
        message: reveal,
        unit: (unit) => (unit === undefined ? unit : reveal(unit)),
        breadcrumbs: (lines) => lines?.map(reveal),
      }),
    ),
  };
});

type Next = (
  limit: number,
  after?: Position,
) => Effect.Effect<ReadonlyArray<Api.IssueDetail>, WorkError>;

/**
 * Up to `limit` of the issues `next` gives out that aren't in `skip`. Skipped
 * issues keep waiting and one request holds only so many, so this asks for the
 * issues after the last answer's until it has enough or there are no more.
 * `unsaved` answers count towards the daily limit here, as nothing was kept of
 * them where it's applied.
 */
const waiting = Effect.fnUntraced(function* (
  next: Next,
  limit: number,
  skip: ReadonlySet<string>,
  unsaved: number,
) {
  const size = limit + Math.min(skip.size, Api.maxWork);
  const found = new Map<string, Api.IssueDetail>();
  let page = yield* next(size);

  // A short first answer can mean the daily limit is near, and later ones
  // don't add to what it allows.
  const wanted = Math.min(limit, page.length - unsaved);

  while (true) {
    // None are new at the end, or from an older server repeating its answer.
    const added = page.filter(({ issue }) => !found.has(issue.id));

    for (const detail of added) {
      found.set(detail.issue.id, detail);
    }

    const issues = [...found.values()].filter(
      ({ issue }) => !skip.has(issue.id),
    );

    const last = page.at(-1);

    if (issues.length >= wanted || added.length === 0 || last === undefined) {
      return issues.slice(0, Math.max(wanted, 0));
    }

    page = yield* next(size, last.issue);
  }
});

/**
 * Ask a model about the issues `next` gives out that aren't in `skip`, newest
 * first and each at most once, until `limit` of them count or none are left.
 * `ask` says whether its issue counts.
 */
export const askEach = Effect.fnUntraced(function* <E>(options: {
  readonly limit: number;
  readonly skip: ReadonlySet<string>;
  readonly unsaved?: () => number;
  readonly next: Next;
  readonly ask: (detail: Api.IssueDetail) => Effect.Effect<boolean, E>;
}) {
  const asked = new Set<string>();
  let left = options.limit;

  while (left > 0) {
    const issues = yield* waiting(
      options.next,
      left,
      new Set([...options.skip, ...asked]),
      options.unsaved?.() ?? 0,
    );

    if (issues.length === 0) {
      return;
    }

    for (const detail of issues) {
      asked.add(detail.issue.id);

      if (yield* options.ask(detail)) {
        left--;
      }
    }
  }
});
