import { BunRuntime, BunServices, BunStdio } from "@effect/platform-bun";
import { Api, type Event, Issue } from "@timmo001/effect-triage";
import {
  Cause,
  Config,
  Console,
  Effect,
  Exit,
  Layer,
  Logger,
  Option,
  Redacted,
  Runtime,
  Stdio,
  Stream,
} from "effect";
import { McpServer } from "effect/ai";
import { Argument, CliError, Command, Flag } from "effect/cli";
import packageJson from "../package.json" with { type: "json" };
import { Attribution } from "./collect/Attribution.js";
import { Collector } from "./collect/Collector.js";
import * as CollectOnly from "./homeassistant/CollectOnly.js";
import * as HomeAssistantCollector from "./homeassistant/Collector.js";
import { HomeAssistantConfig } from "./homeassistant/Config.js";
import { CollectionStatus } from "./homeassistant/Status.js";
import { Journal } from "./journal/Journal.js";
import { formatLine } from "./logger.js";
import * as Agent from "./mcp/Agent.js";
import {
  AllIssueTools,
  AllIssueToolsLayer,
  allMcpOptions,
  issueId,
} from "./mcp/IssueTools.js";
import { layerOptions } from "./options.js";
import { Redactor } from "./redact.js";
import { BackupAdmin } from "./server/BackupAdmin.js";
import * as Expiry from "./server/Expiry.js";
import * as MergeSuggestions from "./server/MergeSuggestions.js";
import { IssueAdmin } from "./server/IssueAdmin.js";
import * as Server from "./server/Server.js";
import { TokenAdmin } from "./server/TokenAdmin.js";
import { TokenName, Tokens } from "./server/Tokens.js";
import { languages, Translations } from "./server/Translations.js";
import { keptSamples, Store, type TokenScope } from "./store/Store.js";
import { isInternalUrl } from "./triage/internal.js";
import { layerAutomatic, LlmProvider, Suggester } from "./triage/Suggester.js";
import { layerShadow, Provider, Triager } from "./triage/Triager.js";
import { Work } from "./triage/Work.js";
import { Uploader } from "./upload/Uploader.js";

const collectorLayer = Collector.layer.pipe(
  Layer.provide(
    Layer.mergeAll(Journal.layer, Attribution.layer).pipe(
      Layer.provideMerge(Redactor.layer.pipe(Layer.provide(Store.layerVault))),
    ),
  ),
  Layer.provideMerge(Store.layer),
);

const json = Flag.Boolean("json").pipe(
  Flag.withDescription("Print JSON"),
  Flag.withDefault(false),
);

/** A server's URL, from `--server` or `$TRIAGE_SERVER`. */
const serverFlag = (description: string) =>
  Flag.String("server").pipe(
    Flag.withDescription(description),
    Flag.withFallbackConfig(Config.String("TRIAGE_SERVER")),
    Flag.optional,
  );

/** Run `effect` on the server at `url`, or on this machine's server database without one. */
const withIssueAdmin = <A, E, R>(
  url: Option.Option<string>,
  effect: Effect.Effect<A, E, R>,
) =>
  Option.match(url, {
    onNone: () =>
      effect.pipe(
        Effect.provide(
          IssueAdmin.layerLocal({ by: "cli" }).pipe(
            Layer.provide(Store.layerServer),
          ),
        ),
      ),
    onSome: (url) => effect.pipe(Effect.provide(IssueAdmin.layerRemote(url))),
  });

/** Work for the server at `url`, or from this machine's server database without one. */
const withWork = <A, E, R>(
  url: Option.Option<string>,
  effect: Effect.Effect<A, E, R>,
) =>
  Option.match(url, {
    onNone: () =>
      effect.pipe(
        Effect.provide(
          Work.layerStore({ by: "cli" }).pipe(Layer.provide(Store.layerServer)),
        ),
      ),
    onSome: (url) => effect.pipe(Effect.provide(Work.layerRemote(url))),
  });

interface CollectInput {
  readonly follow: boolean;
  readonly json: boolean;
}

const runCollect = Effect.fn(function* (
  input: CollectInput,
  afterBatch: Effect.Effect<void>,
) {
  const collector = yield* Collector;

  const result = yield* collector.collect({
    follow: input.follow,
    onBatch: (totals) =>
      Effect.andThen(
        input.follow
          ? Effect.logInfo("Collected", totals.added, "new events")
          : Effect.void,
        afterBatch,
      ),
  });

  yield* Console.log(
    input.json
      ? JSON.stringify(result)
      : `Read ${result.entries} journal entries, ${result.added} new events`,
  );
});

const collect = Command.make(
  "collect",
  {
    follow: Flag.Boolean("follow").pipe(
      Flag.withAlias("f"),
      Flag.withDescription("Keep collecting new entries as they're written"),
      Flag.withDefault(false),
    ),
    upload: Flag.Boolean("upload").pipe(
      Flag.withAlias("u"),
      Flag.withDescription(
        "Send new events to $TRIAGE_SERVER after each batch, keeping them to retry when it can't be reached",
      ),
      Flag.withDefault(false),
    ),
    json,
  },
  Effect.fn(function* (input) {
    if (!input.upload) {
      return yield* runCollect(input, Effect.void);
    }

    return yield* Effect.gen(function* () {
      const uploader = yield* Uploader;

      const upload = uploader.upload.pipe(
        Effect.tap((result) =>
          result.sent > 0
            ? Effect.logInfo("Uploaded", result.sent, "events")
            : Effect.void,
        ),
        Effect.catch((error) =>
          Effect.logWarning(
            `Upload failed, retrying after the next batch: ${error.message}`,
          ),
        ),
        Effect.asVoid,
      );

      yield* upload;

      yield* runCollect(input, upload);
    }).pipe(Effect.provide(Uploader.layer));
  }),
).pipe(
  Command.withDescription(
    "Collect crashes, failures and errors from this machine's journal since the last run",
  ),
  Command.provide(collectorLayer),
);

const issueArgument = Argument.String("issue").pipe(
  Argument.withDescription(
    "The issue's ID, or a link to its page in triage's web UI",
  ),
  Argument.map(issueId),
);

/** A repeatable filter flag, left out of the query when it isn't given. */
const filterFlag = <A>(flag: Flag.Flag<A>) =>
  flag.pipe(
    Flag.atLeast(0),
    Flag.map((values) => (values.length === 0 ? undefined : values)),
  );

const date = (millis: number) => new Date(millis).toISOString();

const summaryLine = (issue: Api.IssueSummary) =>
  `${issue.id}  ${issue.state.padEnd(9)}  ${String(issue.count).padStart(6)}  ${date(issue.lastSeen)}  ${issue.title}`;

/** Why each rule suggests that two issues are the same problem. */
const mergeReasons: Record<Api.MergeSuggestionRule, string> = {
  "crash-stack": "The same program and signal, with a frame in common",
  "crash-cooccur": "The same program and signal, crashing together",
  "crash-log": "A crash and the error the program logs as it crashes",
  "unit-start-limit":
    "A unit that gave up restarting, and the failure behind it",
  "log-prefix": "The same error, one cut short",
  "log-traceback": "Errors ending in the same exception",
  "log-tokens": "The same words, with other punctuation or numbers",
};

const noteLines = (notes: ReadonlyArray<Api.IssueNote>) =>
  notes.map(
    (note) =>
      `  ${date(note.createdAt)}  ${note.by ?? "?"}${note.status === null ? "" : ` ${note.status}`}${note.text === "" ? "" : `: ${note.text}`}`,
  );

const eventLine = (event: Event.Event) =>
  `${date(event.timestamp)}  ${event.host}  ${event.id}  ${event.message.split("\n")[0] ?? ""}`;

const issues = Command.make(
  "issues",
  {
    limit: Flag.Int("limit").pipe(
      Flag.withAlias("n"),
      Flag.withDescription("The most issues to show"),
      Flag.withDefault(20),
    ),
    offset: Flag.Int("offset").pipe(
      Flag.withDescription("How many issues to skip first"),
      Flag.withDefault(0),
    ),
    search: Flag.String("search").pipe(
      Flag.withAlias("s"),
      Flag.withDescription(
        "Only issues whose title contains this, ignoring case",
      ),
      Flag.optional,
    ),
    state: filterFlag(
      Flag.Literals("state", Issue.State.literals).pipe(
        Flag.withDescription("Only issues in this state. Repeat for several"),
      ),
    ),
    kind: filterFlag(
      Flag.Literals("kind", Issue.Kind.literals).pipe(
        Flag.withDescription("Only issues of this kind. Repeat for several"),
      ),
    ),
    host: filterFlag(
      Flag.String("host").pipe(
        Flag.withDescription(
          "Only issues that happened on this host. Repeat for several",
        ),
      ),
    ),
    label: filterFlag(
      Flag.Literals("label", Api.LabelFilter.literals).pipe(
        Flag.withDescription(
          "Only issues labelled worth or noise, or none for those without a label. Repeat for several",
        ),
      ),
    ),
    sort: Flag.Literals("sort", Api.IssueSort.literals).pipe(
      Flag.withDescription("What to sort by, lastSeen by default"),
      Flag.optional,
    ),
    order: Flag.Literals("order", Api.SortOrder.literals).pipe(
      Flag.withDescription("desc by default"),
      Flag.optional,
    ),
    server: Flag.Boolean("server").pipe(
      Flag.withDescription(
        "List the server's issues: from $TRIAGE_SERVER as the admin in $TRIAGE_ADMIN_TOKEN when it's set, otherwise from $TRIAGE_SERVER_DB on this machine",
      ),
      Flag.withDefault(false),
    ),
    json,
  },
  Effect.fn(function* (input) {
    const options = {
      limit: input.limit,
      offset: input.offset,
      search: Option.getOrUndefined(input.search),
      state: input.state,
      kind: input.kind,
      host: input.host,
      label: input.label,
      sort: Option.getOrUndefined(input.sort),
      order: Option.getOrUndefined(input.order),
    };

    const list = input.server
      ? yield* withIssueAdmin(
          yield* Config.option(Config.String("TRIAGE_SERVER")),
          Effect.gen(function* () {
            const admin = yield* IssueAdmin;

            return yield* admin.list(options);
          }),
        )
      : yield* Effect.gen(function* () {
          const store = yield* Store;

          return yield* store.issues(options);
        }).pipe(Effect.provide(Store.layer));

    if (input.json) {
      yield* Console.log(JSON.stringify(list));

      return;
    }

    for (const issue of list) {
      yield* Console.log(summaryLine(issue));
    }
  }),
).pipe(Command.withDescription("List issues, most recently seen first"));

const issueCommand = Command.make(
  "issue",
  {
    issue: issueArgument,
    json,
    server: serverFlag(
      "Read the issue on the server at this URL, or $TRIAGE_SERVER, as the admin in $TRIAGE_ADMIN_TOKEN, instead of the server database on this machine",
    ),
  },
  Effect.fn(function* (input) {
    const review = yield* withIssueAdmin(
      input.server,
      Effect.gen(function* () {
        const admin = yield* IssueAdmin;

        return yield* admin.review(input.issue);
      }),
    );

    if (input.json) {
      yield* Console.log(JSON.stringify(review));

      return;
    }

    const { issue } = review;

    const lines = [
      `${issue.id}  ${issue.kind}  ${issue.state}  ${issue.count} events${review.label === undefined ? "" : `  labelled ${review.label}`}`,
      issue.title,
      `First seen ${date(issue.firstSeen)}, last seen ${date(issue.lastSeen)}`,
      `Hosts: ${review.hosts.map((host) => `${host.host} (${host.count})`).join(", ")}`,
      ...review.decisions.map(
        (decision) =>
          `Decision: ${decision.model} worth ${decision.worth.toFixed(2)}, severity ${decision.severity}: ${decision.cause}`,
      ),
      ...(review.notes.length === 0
        ? []
        : ["Notes:", ...noteLines(review.notes)]),
      ...(review.nearby.length === 0
        ? []
        : [
            "Nearby:",
            ...review.nearby.map((near) => `  ${summaryLine(near)}`),
          ]),
      ...(review.mergeSuggestions.length === 0
        ? []
        : [
            "Possibly the same as:",
            ...review.mergeSuggestions.map(
              (other) =>
                `  ${summaryLine(other)}\n    ${mergeReasons[other.rule]}`,
            ),
          ]),
      "Latest events:",
      ...review.events.map((event) => `  ${eventLine(event)}`),
    ];

    yield* Console.log(lines.join("\n"));
  }),
).pipe(
  Command.withDescription(
    "Read one of the server's issues: its hosts, decisions, suggested fixes, notes, nearby issues and latest events",
  ),
);

const events = Command.make(
  "events",
  {
    issue: issueArgument,
    limit: Flag.Int("limit").pipe(
      Flag.withAlias("n"),
      Flag.withDescription(
        `The most events to show, up to ${Api.maxEventPage}`,
      ),
      Flag.withDefault(100),
    ),
    offset: Flag.Int("offset").pipe(
      Flag.withDescription("How many of the newest events to skip"),
      Flag.withDefault(0),
    ),
    json,
    server: serverFlag(
      "Read the events on the server at this URL, or $TRIAGE_SERVER, as the admin in $TRIAGE_ADMIN_TOKEN, instead of the server database on this machine",
    ),
  },
  Effect.fn(function* (input) {
    const page = yield* withIssueAdmin(
      input.server,
      Effect.gen(function* () {
        const admin = yield* IssueAdmin;

        return yield* admin.events(input.issue, {
          limit: Math.min(Math.max(input.limit, 1), Api.maxEventPage),
          offset: Math.max(input.offset, 0),
        });
      }),
    );

    if (input.json) {
      yield* Console.log(JSON.stringify(page));

      return;
    }

    yield* Console.log(
      [
        page.expired > 0
          ? `${page.events.length} of ${page.total} stored events, and ${page.expired} older ones expired`
          : `${page.events.length} of ${page.total} events`,
        ...page.events.map(eventLine),
      ].join("\n"),
    );
  }),
).pipe(Command.withDescription("Page through an issue's events, newest first"));

const similar = Command.make(
  "similar",
  {
    issue: issueArgument,
    limit: Flag.Int("limit").pipe(
      Flag.withAlias("n"),
      Flag.withDescription(`The most issues to show, up to ${Api.maxSimilar}`),
      Flag.withDefault(10),
    ),
    json,
    server: serverFlag(
      "Read the issues on the server at this URL, or $TRIAGE_SERVER, as the admin in $TRIAGE_ADMIN_TOKEN, instead of the server database on this machine",
    ),
  },
  Effect.fn(function* (input) {
    const issues = yield* withIssueAdmin(
      input.server,
      Effect.gen(function* () {
        const admin = yield* IssueAdmin;

        return yield* admin.similar(
          input.issue,
          Math.min(Math.max(input.limit, 1), Api.maxSimilar),
        );
      }),
    );

    if (input.json) {
      yield* Console.log(JSON.stringify(issues));

      return;
    }

    for (const issue of issues) {
      yield* Console.log(
        [summaryLine(issue), ...noteLines(issue.notes)].join("\n"),
      );
    }
  }),
).pipe(
  Command.withDescription(
    "Find issues like one of the server's issues, with their suggested fixes and notes, resolved ones first",
  ),
);

const upload = Command.make(
  "upload",
  { json },
  Effect.fn(function* (input) {
    const uploader = yield* Uploader;
    const result = yield* uploader.upload;

    yield* Console.log(
      input.json
        ? JSON.stringify(result)
        : `Sent ${result.sent} events, ${result.added} new to the server, and ${result.warnings} warning counts`,
    );
  }),
).pipe(
  Command.withDescription(
    "Send collected events to the server at $TRIAGE_SERVER, authenticating with $TRIAGE_TOKEN",
  ),
  Command.provide(Uploader.layer.pipe(Layer.provide(Store.layer))),
);

const tokensLayer = Tokens.layer.pipe(Layer.provideMerge(Store.layerServer));

const decisionFlags = {
  provider: Flag.Literals("provider", Provider.literals).pipe(
    Flag.withDescription(
      "Decide through any TypeSafe System One API, such as Ollaya or Ollama locally, or with Clef on Cloudflare using $CLOUDFLARE_ACCOUNT_ID and $CLOUDFLARE_API_TOKEN",
    ),
    Flag.withFallbackConfig(
      Config.Literals(Provider.literals, "TRIAGE_DECISION_PROVIDER"),
    ),
    Flag.withDefault("typesafe"),
  ),
  url: Flag.String("url").pipe(
    Flag.withDescription(
      "The System One API: Ollaya by default, Ollama at http://127.0.0.1:11434/v1, or a hosted one with $TRIAGE_DECISION_API_KEY",
    ),
    Flag.withFallbackConfig(Config.String("TRIAGE_DECISION_URL")),
    Flag.withDefault("http://127.0.0.1:11435/v1"),
  ),
  model: Flag.String("model").pipe(
    Flag.withAlias("m"),
    Flag.withDescription(
      "The decision model: laya by default through System One, clef-flash with Cloudflare",
    ),
    Flag.withFallbackConfig(Config.String("TRIAGE_DECISION_MODEL")),
    Flag.optional,
  ),
  decisionInternal: Flag.Boolean("decision-internal").pipe(
    Flag.withDescription(
      "Show the decision model the values behind redaction tokens this machine keeps, such as device names, when --url is on this machine or its own network. Never for Cloudflare or any other address. Off unless set",
    ),
    Flag.withFallbackConfig(Config.Boolean("TRIAGE_DECISION_INTERNAL")),
    Flag.withDefault(false),
  ),
};

/**
 * Whether a model may see the values behind redaction tokens: only when asked
 * to, and only when its API is at `url` on this machine or its own network,
 * never a hosted provider's. Says which, so a setting that's ignored isn't
 * silent.
 */
const mayReveal = (
  what: string,
  asked: boolean,
  url: Option.Option<string>,
) => {
  if (!asked) {
    return Effect.succeed(false);
  }

  if (Option.isSome(url) && isInternalUrl(url.value)) {
    return Effect.logInfo(
      `The ${what} sees the values behind redaction tokens kept on this machine`,
    ).pipe(Effect.as(true));
  }

  return Effect.logWarning(
    `Only showing the ${what} redaction tokens: its API isn't on this machine or its own network`,
  ).pipe(Effect.as(false));
};

/** The decision model, or the provider's default when none is set. */
const decisionModel = (input: {
  readonly provider: Provider;
  readonly model: Option.Option<string>;
}) =>
  Option.getOrElse(input.model, () =>
    input.provider === "cloudflare" ? "clef-flash" : "laya",
  );

const triagerLayer = (input: {
  readonly provider: Provider;
  readonly url: string;
  readonly model: Option.Option<string>;
  readonly decisionInternal: boolean;
}) =>
  Layer.unwrap(
    mayReveal(
      "decision model",
      input.decisionInternal,
      input.provider === "typesafe" ? Option.some(input.url) : Option.none(),
    ).pipe(
      Effect.map((reveal) =>
        Triager.layer({
          provider: input.provider,
          url: input.url,
          model: decisionModel(input),
          reveal,
        }),
      ),
    ),
  );

const decide = Command.make(
  "decide",
  {
    ...decisionFlags,
    limit: Flag.Int("limit").pipe(
      Flag.withAlias("n"),
      Flag.withDescription("The most issues to decide on"),
      Flag.withDefault(20),
    ),
    json,
    server: serverFlag(
      "Decide for the server at this URL, or $TRIAGE_SERVER, as the worker in $TRIAGE_WORKER_TOKEN, instead of the server database on this machine",
    ),
  },
  Effect.fn(function* (input) {
    const decided = yield* withWork(
      input.server,
      Effect.gen(function* () {
        const triager = yield* Triager;

        return yield* triager.decide(input.limit);
      }).pipe(Effect.provide(triagerLayer(input)), (effect) =>
        input.json ? Effect.provide(effect, agentLogger) : effect,
      ),
    );

    if (input.json) {
      yield* Console.log(JSON.stringify(decided));

      return;
    }

    for (const { issue, answers } of decided) {
      yield* Console.log(
        `${issue.id}  worth ${answers.worth.probability.toFixed(2)}  ${answers.severity.label.padEnd(8)}  ${answers.cause.label.padEnd(13)}  ${issue.title}`,
      );
    }
  }),
).pipe(
  Command.withDescription(
    "Ask a decision model whether the server's new issues are worth fixing, storing the answers without acting on them",
  ),
);

const llmProviderFlag = (name: string, urlFlag: string) =>
  Flag.Literals(name, LlmProvider.literals).pipe(
    Flag.withDescription(
      `Any OpenAI-compatible or Anthropic-compatible API at --${urlFlag}, or Workers AI with $CLOUDFLARE_ACCOUNT_ID and $CLOUDFLARE_API_TOKEN`,
    ),
    Flag.withFallbackConfig(
      Config.Literals(LlmProvider.literals, "TRIAGE_LLM_PROVIDER"),
    ),
    Flag.withDefault("openai"),
  );

const llmUrlFlag = (name: string) =>
  Flag.String(name).pipe(
    Flag.withDescription(
      "The API, such as https://openrouter.ai/api/v1 or https://opencode.ai/zen/v1, with $TRIAGE_LLM_API_KEY when it needs one. Defaults to OpenAI's or Anthropic's own",
    ),
    Flag.withFallbackConfig(Config.String("TRIAGE_LLM_URL")),
    Flag.optional,
  );

const llmInternalFlag = (name: string) =>
  Flag.Boolean(name).pipe(
    Flag.withDescription(
      "Show the language model the values behind redaction tokens this machine keeps, such as device names, when its API is on this machine or its own network. Never for Cloudflare, or OpenAI's or Anthropic's own. Off unless set",
    ),
    Flag.withFallbackConfig(Config.Boolean("TRIAGE_LLM_INTERNAL")),
    Flag.withDefault(false),
  );

/** A suggester for `input`, showing values only where `mayReveal` allows. */
const suggesterLayer = (input: {
  readonly provider: LlmProvider;
  readonly url: Option.Option<string>;
  readonly model: string;
  readonly internal: boolean;
}) =>
  Layer.unwrap(
    mayReveal(
      "language model",
      input.internal,
      input.provider === "cloudflare" ? Option.none() : input.url,
    ).pipe(
      Effect.map((reveal) =>
        Suggester.layer({
          provider: input.provider,
          url: input.url,
          model: input.model,
          reveal,
        }),
      ),
    ),
  );

const llmModelFlag = (name: string) =>
  Flag.String(name).pipe(
    Flag.withDescription(
      "The language model, such as @cf/zai-org/glm-4.7-flash on Workers AI",
    ),
    Flag.withFallbackConfig(Config.String("TRIAGE_LLM_MODEL")),
  );

const suggest = Command.make(
  "suggest",
  {
    issues: Argument.String("issue").pipe(
      Argument.withDescription("The IDs of the issues to suggest fixes for"),
      Argument.atLeast(1),
    ),
    provider: llmProviderFlag("provider", "url"),
    url: llmUrlFlag("url"),
    model: llmModelFlag("model").pipe(Flag.withAlias("m")),
    internal: llmInternalFlag("llm-internal"),
    json,
    server: serverFlag(
      "Suggest fixes for the server at this URL, or $TRIAGE_SERVER, as the worker in $TRIAGE_WORKER_TOKEN, instead of the server database on this machine",
    ),
  },
  Effect.fn(function* (input) {
    const suggestions = yield* withWork(
      input.server,
      Effect.gen(function* () {
        const suggester = yield* Suggester;

        return yield* Effect.forEach(input.issues, (issue) =>
          suggester.suggest(issue),
        );
      }).pipe(Effect.provide(suggesterLayer(input))),
    );

    if (input.json) {
      yield* Console.log(JSON.stringify(suggestions));

      return;
    }

    for (const { issue, text, evidence } of suggestions) {
      const hosts = [...new Set(evidence.map((event) => event.host))];
      const times = evidence.map((event) => event.timestamp);

      yield* Console.log(
        `## ${issue.id}  ${issue.title}\n\n${text}\n\nBased on ${evidence.length} of ${issue.count} events from ${hosts.join(", ")}, ${new Date(Math.min(...times)).toISOString()} to ${new Date(Math.max(...times)).toISOString()}\n`,
      );
    }
  }),
).pipe(
  Command.withDescription(
    "Ask a language model how to fix some of the server's issues, from their redacted events only, and store its suggestions",
  ),
);

const label = Command.make(
  "label",
  {
    issue: issueArgument,
    verdict: Argument.Literals("verdict", ["worth", "noise"]).pipe(
      Argument.withDescription(
        "worth: a real fault worth fixing; noise: expected, harmless or caused by the user",
      ),
    ),
    server: serverFlag(
      "Label the issue on the server at this URL, or $TRIAGE_SERVER, as the admin in $TRIAGE_ADMIN_TOKEN, instead of the server database on this machine",
    ),
  },
  Effect.fn(function* (input) {
    yield* withIssueAdmin(
      input.server,
      Effect.gen(function* () {
        const admin = yield* IssueAdmin;

        yield* admin.setLabel(input.issue, input.verdict);
      }),
    );
    yield* Console.log(`Labelled ${input.issue} as ${input.verdict}`);
  }),
).pipe(
  Command.withDescription(
    "Label one of the server's issues by hand, to measure decision models against",
  ),
);

const statusCommand = (options: {
  readonly command: string;
  readonly status: Issue.Status;
  readonly done: string;
  readonly description: string;
  readonly note: string;
}) =>
  Command.make(
    options.command,
    {
      issues: Argument.String("issue").pipe(
        Argument.withDescription(
          "The IDs of the issues, or links to their pages",
        ),
        Argument.atLeast(1),
        Argument.map((ids) => ids.map(issueId)),
      ),
      note: Flag.String("note").pipe(
        Flag.withAlias("m"),
        Flag.withDescription(options.note),
        Flag.withSchema(Api.NoteText),
        Flag.optional,
      ),
      server: serverFlag(
        "Change the issues on the server at this URL, or $TRIAGE_SERVER, as the admin in $TRIAGE_ADMIN_TOKEN, instead of the server database on this machine",
      ),
    },
    Effect.fn(function* (input) {
      yield* withIssueAdmin(
        input.server,
        Effect.gen(function* () {
          const admin = yield* IssueAdmin;

          for (const id of input.issues) {
            yield* admin.setStatus(
              id,
              options.status,
              Option.getOrUndefined(input.note),
            );
            yield* Console.log(`${options.done} ${id}`);
          }
        }),
      );
    }),
  ).pipe(Command.withDescription(options.description));

const resolve = statusCommand({
  command: "resolve",
  status: "resolved",
  done: "Resolved",
  description:
    "Resolve issues once they're fixed. One that happens again opens as regressed, and is decided on again",
  note: "Why, kept in each issue's notes: what fixed it, the commit, package or version, and the hosts it's in place on",
});

const mute = statusCommand({
  command: "mute",
  status: "muted",
  done: "Muted",
  description:
    "Mute issues, so they're never decided on or suggested fixes for, however often they happen",
  note: "Why, kept in each issue's notes, such as why it's harmless",
});

const reopen = statusCommand({
  command: "reopen",
  status: "open",
  done: "Reopened",
  description: "Reopen resolved or muted issues",
  note: "Why, kept in each issue's notes, such as why the fix didn't work",
});

const note = Command.make(
  "note",
  {
    issue: issueArgument,
    text: Argument.String("text").pipe(
      Argument.withDescription(
        "The note, in Markdown, such as what you found or a fix in progress. It's redacted like events",
      ),
      Argument.withSchema(Api.NoteText),
    ),
    server: serverFlag(
      "Note on the issue on the server at this URL, or $TRIAGE_SERVER, as the admin in $TRIAGE_ADMIN_TOKEN, instead of the server database on this machine",
    ),
  },
  Effect.fn(function* (input) {
    yield* withIssueAdmin(
      input.server,
      Effect.gen(function* () {
        const admin = yield* IssueAdmin;

        yield* admin.addNote(input.issue, input.text);
      }),
    );
    yield* Console.log(`Added a note to ${input.issue}`);
  }),
).pipe(
  Command.withDescription(
    "Add a note to one of the server's issues without changing its status",
  ),
);

const merge = Command.make(
  "merge",
  {
    issues: Argument.String("issue").pipe(
      Argument.withDescription(
        "The IDs of the issues, or links to their pages",
      ),
      Argument.atLeast(2),
      Argument.map((ids) => ids.map(issueId)),
    ),
    server: serverFlag(
      "Merge the issues on the server at this URL, or $TRIAGE_SERVER, as the admin in $TRIAGE_ADMIN_TOKEN, instead of the server database on this machine",
    ),
  },
  Effect.fn(function* (input) {
    const merged = yield* withIssueAdmin(
      input.server,
      Effect.gen(function* () {
        const admin = yield* IssueAdmin;

        return yield* admin.merge(input.issues);
      }),
    );

    yield* Console.log(`Merged ${merged.merged.join(", ")} into ${merged.id}`);
  }),
).pipe(
  Command.withDescription(
    "Merge issues that are the same problem into the one seen first. The others' IDs lead to it, and unmerge splits them apart again",
  ),
);

const unmerge = Command.make(
  "unmerge",
  {
    issue: Argument.String("issue").pipe(
      Argument.withDescription("The issue's ID"),
    ),
    fingerprint: Argument.String("fingerprint").pipe(
      Argument.withDescription(
        "The fingerprint to move out. Leave it out to list the issue's fingerprints",
      ),
      Argument.optional,
    ),
    server: serverFlag(
      "Unmerge the issue on the server at this URL, or $TRIAGE_SERVER, as the admin in $TRIAGE_ADMIN_TOKEN, instead of the server database on this machine",
    ),
  },
  Effect.fn(function* (input) {
    yield* withIssueAdmin(
      input.server,
      Effect.gen(function* () {
        const admin = yield* IssueAdmin;

        if (Option.isNone(input.fingerprint)) {
          const review = yield* admin.review(input.issue);

          for (const { fingerprint, count, rule } of review.fingerprints) {
            yield* Console.log(
              `${String(count).padStart(6)}  ${fingerprint}${rule === undefined ? "" : `  (by rule: ${rule})`}`,
            );
          }

          return;
        }

        const id = yield* admin.unmerge(input.issue, input.fingerprint.value);

        yield* Console.log(`Unmerged ${input.fingerprint.value} into ${id}`);
      }),
    );
  }),
).pipe(
  Command.withDescription(
    "Move a fingerprint's events out of a merged issue into an issue of their own, or back to their own issue when a rule brought them in, or list its fingerprints",
  ),
);

const agreementCommand = Command.make(
  "agreement",
  {
    json,
    server: serverFlag(
      "Compare the decisions on the server at this URL, or $TRIAGE_SERVER, as the admin in $TRIAGE_ADMIN_TOKEN, instead of the server database on this machine",
    ),
  },
  Effect.fn(function* (input) {
    const summaries = yield* withIssueAdmin(
      input.server,
      Effect.gen(function* () {
        const admin = yield* IssueAdmin;

        return yield* admin.agreement;
      }),
    );

    if (input.json) {
      yield* Console.log(JSON.stringify(summaries));

      return;
    }

    for (const summary of summaries) {
      yield* Console.log(
        `${summary.model.padEnd(24)}  ${summary.labelled} labelled  ${summary.clear} clear  ${summary.correct} correct`,
      );
    }
  }),
).pipe(
  Command.withDescription(
    "Compare each decision model with the hand labels: how often it's sure enough to act on, and how often it's right when it is",
  ),
);

const mcp = Command.make(
  "mcp",
  {
    server: serverFlag(
      "Read issues from the server at this URL, or $TRIAGE_SERVER, as the admin in $TRIAGE_ADMIN_TOKEN, instead of the server database on this machine",
    ),
  },
  Effect.fn(function* (input) {
    // Stdout carries the protocol, so logs go to stderr.
    return yield* withIssueAdmin(
      input.server,
      Layer.launch(
        McpServer.toolkit(AllIssueTools).pipe(
          Layer.provide(AllIssueToolsLayer),
          Layer.provide(McpServer.layerStdio(allMcpOptions)),
          Layer.provide(BunStdio.layer),
        ),
      ).pipe(
        Effect.provide(Logger.layer([Logger.withConsoleError(formatLine)])),
      ),
    );
  }),
).pipe(
  Command.withDescription(
    "Serve MCP over stdio, so agents can find and read issues, their events and how similar issues were fixed, and resolve, mute, label or note on them",
  ),
);

// Stdout carries the JSON, so logs go to stderr.
const agentLogger = Logger.layer([Logger.withConsoleError(formatLine)]);

const agentTools = Command.make(
  "tools",
  {
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Print JSON (the only format)"),
      Flag.withDefault(true),
    ),
  },
  Effect.fn(function* () {
    const server = yield* Config.option(Config.String("TRIAGE_SERVER"));
    const token = yield* Config.option(Config.String("TRIAGE_ADMIN_TOKEN"));

    yield* Console.log(
      JSON.stringify(
        Agent.manifest(Option.isSome(server) && Option.isSome(token)),
        null,
        2,
      ),
    );
  }),
).pipe(
  Command.withDescription(
    "Print the Code Mode tools as JSON, and whether $TRIAGE_SERVER and $TRIAGE_ADMIN_TOKEN are set to call them with",
  ),
);

const agentCall = Command.make(
  "call",
  {
    tool: Argument.Literals("tool", Agent.toolNames).pipe(
      Argument.withDescription("The tool to run, from triage agent tools"),
    ),
    server: serverFlag(
      "Act on the server at this URL, or $TRIAGE_SERVER, as the admin in $TRIAGE_ADMIN_TOKEN, instead of the server database on this machine",
    ),
  },
  Effect.fn(
    function* (input) {
      const stdio = yield* Stdio.Stdio;

      const text = yield* stdio.stdin.pipe(
        Stream.decodeText(),
        Stream.mkString,
      );

      const output = yield* withIssueAdmin(
        input.server,
        Agent.call(input.tool, text).pipe(Effect.provide(AllIssueToolsLayer)),
      );

      yield* Console.log(output);
    },
    // The plugin shows the end of stderr, so a failure is one line, not a trace.
    Effect.catchTag("AgentError", (error) =>
      Console.error(`triage: ${error.message}`).pipe(
        Effect.andThen(
          Effect.sync(() => {
            process.exitCode = 1;
          }),
        ),
      ),
    ),
    Effect.provide(Layer.mergeAll(BunStdio.layer, agentLogger)),
  ),
).pipe(
  Command.withDescription(
    "Run a Code Mode tool with its input as JSON on stdin and print its result as JSON",
  ),
);

const agent = Command.make("agent").pipe(
  Command.withDescription(
    "The Code Mode tools the OpenCode plugin registers, from the MCP server's issue tools",
  ),
  Command.withSubcommands([agentTools, agentCall]),
);

/** Whether and how this device decides on issues and suggests fixes. */
const processFlags = {
  decide: Flag.Boolean("decide").pipe(
    Flag.withDescription(
      "Ask a decision model about new issues every few minutes, keeping the answers without acting on them. Off unless set",
    ),
    Flag.withFallbackConfig(Config.Boolean("TRIAGE_DECIDE")),
    Flag.withDefault(false),
  ),
  ...decisionFlags,
  suggest: Flag.Boolean("suggest").pipe(
    Flag.withDescription(
      "Ask a language model every 15 minutes how to fix issues the decision model clearly rates worth fixing, keeping its suggestions. Off unless set",
    ),
    Flag.withFallbackConfig(Config.Boolean("TRIAGE_SUGGEST")),
    Flag.withDefault(false),
  ),
  llmProvider: llmProviderFlag("llm-provider", "llm-url"),
  llmUrl: llmUrlFlag("llm-url"),
  llmModel: llmModelFlag("llm-model").pipe(Flag.optional),
  llmInternal: llmInternalFlag("llm-internal"),
};

/** The decide and suggest loops `input` turns on, for whichever `Work`. */
const processLoops = Effect.fnUntraced(function* (input: {
  readonly decide: boolean;
  readonly provider: Provider;
  readonly url: string;
  readonly model: Option.Option<string>;
  readonly decisionInternal: boolean;
  readonly suggest: boolean;
  readonly llmProvider: LlmProvider;
  readonly llmUrl: Option.Option<string>;
  readonly llmModel: Option.Option<string>;
  readonly llmInternal: boolean;
}) {
  const decider = input.decide
    ? layerShadow({ interval: "5 minutes", limit: 20 }).pipe(
        Layer.provide(triagerLayer(input)),
      )
    : Layer.empty;

  const suggester = input.suggest
    ? layerAutomatic({
        interval: "15 minutes",
        limit: 5,
        decisionModel: `${input.provider}/${decisionModel(input)}`,
      }).pipe(
        Layer.provide(
          suggesterLayer({
            provider: input.llmProvider,
            url: input.llmUrl,
            model: yield* Effect.fromOption(input.llmModel).pipe(
              Effect.mapError(
                () => new CliError.MissingOption({ option: "llm-model" }),
              ),
            ),
            internal: input.llmInternal,
          }),
        ),
      )
    : Layer.empty;

  return Layer.mergeAll(decider, suggester);
});

const serve = Command.make(
  "serve",
  {
    hostname: Flag.String("hostname").pipe(
      Flag.withDescription("The address to listen on"),
      Flag.withFallbackConfig(Config.String("TRIAGE_HOSTNAME")),
      Flag.withDefault("127.0.0.1"),
    ),
    port: Flag.Int("port").pipe(
      Flag.withAlias("p"),
      Flag.withDescription("The port to listen on"),
      Flag.withFallbackConfig(Config.Int("TRIAGE_PORT")),
      Flag.withDefault(7171),
    ),
    trustProxy: Flag.Boolean("trust-proxy").pipe(
      Flag.withDescription(
        "Trust X-Forwarded-Host and X-Forwarded-For from a reverse proxy; only when the proxy is the sole way in",
      ),
      Flag.withFallbackConfig(Config.Boolean("TRIAGE_TRUST_PROXY")),
      Flag.withDefault(false),
    ),
    ingressPort: Flag.Int("ingress-port").pipe(
      Flag.withDescription(
        "A second port for Home Assistant ingress, which only answers --ingress-from, and --ingress-mcp-from on /mcp, and needs no admin token",
      ),
      Flag.withFallbackConfig(Config.Int("TRIAGE_INGRESS_PORT")),
      Flag.optional,
    ),
    ingressFrom: Flag.String("ingress-from").pipe(
      Flag.withDescription(
        "The only address the ingress port answers, Home Assistant's Supervisor",
      ),
      Flag.withFallbackConfig(Config.String("TRIAGE_INGRESS_FROM")),
      Flag.withDefault("172.30.32.2"),
    ),
    ingressMcpFrom: Flag.String("ingress-mcp-from").pipe(
      Flag.withDescription(
        "The address Home Assistant Core reaches the ingress port from, which may use /mcp there without a token",
      ),
      Flag.withFallbackConfig(Config.String("TRIAGE_INGRESS_MCP_FROM")),
      Flag.withDefault("172.30.32.1"),
    ),
    hideSidebar: Flag.Boolean("hide-sidebar").pipe(
      Flag.withDescription(
        "Hide Home Assistant's sidebar and header around the web UI on the ingress port, with a button in the UI's header to show the sidebar. Off unless set",
      ),
      Flag.withFallbackConfig(Config.Boolean("TRIAGE_HIDE_SIDEBAR")),
      Flag.withDefault(false),
    ),
    decideDaily: Flag.Int("decide-daily").pipe(
      Flag.withDescription(
        "The most issues each decision model may decide on in any 24 hours, here with --decide or by workers",
      ),
      Flag.withFallbackConfig(Config.Int("TRIAGE_DECIDE_DAILY")),
      Flag.withDefault(100),
    ),
    suggestDaily: Flag.Int("suggest-daily").pipe(
      Flag.withDescription(
        "The most suggestions each language model may make in any 24 hours, here with --suggest or by workers",
      ),
      Flag.withFallbackConfig(Config.Int("TRIAGE_SUGGEST_DAILY")),
      Flag.withDefault(5),
    ),
    eventDays: Flag.Int("event-days").pipe(
      Flag.withDescription(
        `How many days the server keeps events for. Older ones expire every day, except the latest ${keptSamples} of each issue's for each fingerprint, and still count towards their issues. 0 keeps every event`,
      ),
      Flag.withFallbackConfig(Config.Int("TRIAGE_EVENT_DAYS")),
      Flag.withDefault(90),
      Flag.filterMap(
        (days) => (days >= 0 ? Option.some(days) : Option.none()),
        (days) => `--event-days can't be negative, but was ${days}`,
      ),
    ),
    language: Flag.String("language").pipe(
      Flag.withDescription(`The web UI's language: ${languages.join(", ")}`),
      Flag.withFallbackConfig(Config.String("TRIAGE_LANGUAGE")),
      Flag.withDefault("en"),
      Flag.filterMap(
        (language) =>
          languages.includes(language) ? Option.some(language) : Option.none(),
        (language) =>
          `There's no ${language} translation. Use one of: ${languages.join(", ")}`,
      ),
    ),
    collectCore: Flag.Boolean("collect-core").pipe(
      Flag.withDescription(
        "Collect Home Assistant Core's errors and warnings from the host journal, as the host home-assistant, in a Home Assistant app with journald. Off unless set",
      ),
      Flag.withFallbackConfig(Config.Boolean("TRIAGE_COLLECT_CORE")),
      Flag.withDefault(false),
    ),
    collectSupervisor: Flag.Boolean("collect-supervisor").pipe(
      Flag.withDescription(
        "Collect the Home Assistant Supervisor's errors and warnings from the host journal, as the host home-assistant, in a Home Assistant app with journald. Off unless set",
      ),
      Flag.withFallbackConfig(Config.Boolean("TRIAGE_COLLECT_SUPERVISOR")),
      Flag.withDefault(false),
    ),
    collectHost: Flag.Boolean("collect-host").pipe(
      Flag.withDescription(
        "Collect the Home Assistant host's own crashes, failed units, out-of-memory kills and errors from its journal, as the host home-assistant, in a Home Assistant app with journald. Containers' output is left out. Off unless set",
      ),
      Flag.withFallbackConfig(Config.Boolean("TRIAGE_COLLECT_HOST")),
      Flag.withDefault(false),
    ),
    collectPlugins: Flag.Boolean("collect-plugins").pipe(
      Flag.withDescription(
        "Collect the Home Assistant Supervisor plugins' errors and warnings, such as DNS and audio, from the host journal, as the host home-assistant, in a Home Assistant app with journald. Only lines with a level are read. Off unless set",
      ),
      Flag.withFallbackConfig(Config.Boolean("TRIAGE_COLLECT_PLUGINS")),
      Flag.withDefault(false),
    ),
    collectApps: Flag.Boolean("collect-apps").pipe(
      Flag.withDescription(
        "Collect Home Assistant apps' errors and warnings from the host journal, as the host home-assistant, in a Home Assistant app with journald. Only lines with a level are read, and this app's own are left out. Off unless set",
      ),
      Flag.withFallbackConfig(Config.Boolean("TRIAGE_COLLECT_APPS")),
      Flag.withDefault(false),
    ),
    serverUrl: Flag.String("server-url").pipe(
      Flag.withDescription(
        "Don't run a server here: only collect Home Assistant's errors, as the --collect flags say, and send them to the triage server at this URL with --host-token, keeping them while it can't be reached. For a Home Assistant app whose server runs elsewhere",
      ),
      Flag.withFallbackConfig(Config.String("TRIAGE_SERVER_URL")),
      Flag.optional,
    ),
    hostToken: Flag.Redacted("host-token").pipe(
      Flag.withDescription(
        "The host token to send Home Assistant's errors with, from triage hosts add home-assistant on that server. Needs --server-url",
      ),
      Flag.withFallbackConfig(Config.Redacted("TRIAGE_HOST_TOKEN")),
      Flag.optional,
    ),
    serverInternal: Flag.Boolean("server-internal").pipe(
      Flag.withDescription(
        "Also send the values behind redaction tokens to --server-url, only if it's on this machine's own network, so its web UI can show them. Off unless set",
      ),
      Flag.withFallbackConfig(Config.Boolean("TRIAGE_SERVER_INTERNAL")),
      Flag.withDefault(false),
    ),
    ...processFlags,
  },
  Effect.fnUntraced(function* (input) {
    const logs = [
      ...(input.collectCore ? [HomeAssistantCollector.core] : []),
      ...(input.collectSupervisor ? [HomeAssistantCollector.supervisor] : []),
      ...(input.collectPlugins ? [HomeAssistantCollector.plugins] : []),
      ...(input.collectApps ? [HomeAssistantCollector.apps] : []),
    ];

    const homeAssistantCollection =
      logs.length > 0 || input.collectHost
        ? HomeAssistantCollector.layer({
            host: "home-assistant",
            logs,
            hostJournal: input.collectHost,
          }).pipe(
            Layer.provide(HomeAssistantConfig.layer),
            Layer.provide(
              Layer.merge(
                Journal.layer,
                Redactor.layer.pipe(Layer.provide(Store.layerVault)),
              ),
            ),
          )
        : Layer.empty;

    // Layers release in the reverse of the order they're built in, so the
    // app's own finalizers run between "Stopping" and "Stopped".
    const logged = <E, R>(app: Layer.Layer<never, E, R>) =>
      Layer.effectDiscard(
        Effect.acquireRelease(Effect.logInfo("Started"), () =>
          Effect.logInfo("Stopping"),
        ),
      ).pipe(
        Layer.provide(app),
        Layer.provide(
          Layer.effectDiscard(
            Effect.acquireRelease(
              Effect.logInfo(`Starting triage ${packageJson.version}`),
              () => Effect.logInfo("Stopped"),
            ),
          ),
        ),
      );

    if (Option.isSome(input.serverUrl)) {
      const token = yield* Effect.fromOption(input.hostToken).pipe(
        Effect.mapError(
          () => new CliError.MissingOption({ option: "host-token" }),
        ),
      );

      yield* Effect.logInfo(
        `Only collecting Home Assistant's errors, for the server at ${input.serverUrl.value}`,
      );

      if (input.decide || input.suggest) {
        yield* Effect.logWarning(
          "Not deciding or suggesting here: the server at --server-url does that, or its workers",
        );
      }

      return yield* Layer.launch(
        logged(
          Layer.merge(
            CollectOnly.layer({
              hostname: input.hostname,
              port: input.port,
              ingressPort: input.ingressPort,
              ingressFrom: input.ingressFrom,
              server: input.serverUrl.value,
            }),
            homeAssistantCollection,
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                Uploader.layerTo({
                  url: input.serverUrl.value,
                  token,
                  internal: input.serverInternal,
                }),
                Translations.layer(input.language),
                CollectionStatus.layer,
              ),
            ),
            Layer.provide(Store.layer),
          ),
        ),
      );
    }

    return yield* Server.run(
      logged(
        Layer.mergeAll(
          Server.layer(input),
          Expiry.layer({ days: input.eventDays }),
          MergeSuggestions.layer,
          yield* processLoops(input),
          homeAssistantCollection,
        ).pipe(
          Layer.provide(
            Work.layerStore({
              by: "server",
              decideDaily: input.decideDaily,
              suggestDaily: input.suggestDaily,
            }),
          ),
          Layer.provide(CollectionStatus.layer),
          Layer.provide(tokensLayer),
        ),
      ),
    );
  }),
).pipe(
  Command.withDescription(
    "Run the triage server over HTTP, which collects events from enrolled hosts. Use a reverse proxy or Cloudflare for HTTPS",
  ),
);

const work = Command.make(
  "work",
  processFlags,
  Effect.fnUntraced(function* (input) {
    if (!input.decide && !input.suggest) {
      return yield* new CliError.MissingOption({ option: "decide" });
    }

    return yield* Layer.launch(
      (yield* processLoops(input)).pipe(
        Layer.provide(Work.layerRemote(yield* Config.String("TRIAGE_SERVER"))),
      ),
    );
  }),
).pipe(
  Command.withDescription(
    "Decide on issues and suggest fixes for the server at $TRIAGE_SERVER, authenticating with $TRIAGE_WORKER_TOKEN, within the server's daily limits. Needs --decide, --suggest or both",
  ),
);

const tokenCommands = (options: {
  readonly scope: TokenScope;
  readonly command: string;
  readonly description: string;
  readonly noun: string;
  readonly nameDescription: string;
  readonly variable: string;
}) => {
  const name = Argument.String("name").pipe(
    Argument.withDescription(options.nameDescription),
    Argument.withSchema(TokenName),
  );

  const server = serverFlag(
    "Manage the server at this URL, or $TRIAGE_SERVER, as the admin in $TRIAGE_ADMIN_TOKEN, instead of the server database on this machine",
  );

  const withTokenAdmin = <A, E, R>(
    url: Option.Option<string>,
    effect: Effect.Effect<A, E, R>,
  ) =>
    Option.match(url, {
      onNone: () =>
        effect.pipe(
          Effect.provide(
            TokenAdmin.layerLocal.pipe(Layer.provide(tokensLayer)),
          ),
        ),
      onSome: (url) => effect.pipe(Effect.provide(TokenAdmin.layerRemote(url))),
    });

  const add = Command.make(
    "add",
    { name, server },
    Effect.fn(function* (input) {
      const token = yield* withTokenAdmin(
        input.server,
        Effect.gen(function* () {
          const tokens = yield* TokenAdmin;

          return yield* tokens.issue(options.scope, input.name);
        }),
      );

      yield* Console.log(
        `Added ${input.name}. Set this as ${options.variable}; it won't be shown again:\n${Redacted.value(token)}`,
      );
    }),
  ).pipe(Command.withDescription(`Add ${options.noun} and print its token`));

  const list = Command.make(
    "list",
    { json, server },
    Effect.fn(function* (input) {
      const all = yield* withTokenAdmin(
        input.server,
        Effect.gen(function* () {
          const tokens = yield* TokenAdmin;

          return yield* tokens.list(options.scope);
        }),
      );

      if (input.json) {
        yield* Console.log(JSON.stringify(all));

        return;
      }

      if (all.length === 0) {
        yield* Console.log(
          Option.match(input.server, {
            onNone: () =>
              `No ${options.command} in this machine's server database. To list a server's, add --server <url> or set TRIAGE_SERVER.`,
            onSome: () =>
              `No ${options.command} yet. Add one with triage ${options.command} add <name>.`,
          }),
        );

        return;
      }

      for (const token of all) {
        yield* Console.log(
          `${token.name}  ${new Date(token.createdAt).toISOString()}`,
        );
      }
    }),
  ).pipe(Command.withDescription(`List the ${options.command}, oldest first`));

  const remove = Command.make(
    "remove",
    { name, server },
    Effect.fn(function* (input) {
      yield* withTokenAdmin(
        input.server,
        Effect.gen(function* () {
          const tokens = yield* TokenAdmin;

          yield* tokens.revoke(options.scope, input.name);
        }),
      );

      yield* Console.log(`Removed ${input.name}; its token no longer works`);
    }),
  ).pipe(Command.withDescription(`Remove ${options.noun}, revoking its token`));

  return Command.make(options.command).pipe(
    Command.withDescription(options.description),
    Command.withSubcommands([add, list, remove]),
  );
};

const hosts = tokenCommands({
  scope: "host",
  command: "hosts",
  description: "Manage the hosts that can send events",
  noun: "a host",
  nameDescription:
    "A name for the host that doesn't identify the machine, such as desktop",
  variable: "TRIAGE_TOKEN on the host",
});

const admins = tokenCommands({
  scope: "admin",
  command: "admins",
  description: "Manage the admins that can read issues and manage tokens",
  noun: "an admin",
  nameDescription: "A name for the admin, such as aidan",
  variable: "TRIAGE_ADMIN_TOKEN wherever you read issues",
});

const workers = tokenCommands({
  scope: "worker",
  command: "workers",
  description:
    "Manage the workers that can decide on issues and suggest fixes for this server",
  noun: "a worker",
  nameDescription:
    "A name for the worker that doesn't identify the machine, such as desktop",
  variable: "TRIAGE_WORKER_TOKEN on the worker",
});

const backupsServer = serverFlag(
  "Manage the backups of the server at this URL, or $TRIAGE_SERVER, as the admin in $TRIAGE_ADMIN_TOKEN, instead of those beside the server database on this machine",
);

/** Run `effect` on the server at `url`'s backups, or this machine's without one. */
const withBackupAdmin = <A, E, R>(
  url: Option.Option<string>,
  effect: Effect.Effect<A, E, R>,
) =>
  Option.match(url, {
    onNone: () => effect.pipe(Effect.provide(BackupAdmin.layerLocal)),
    onSome: (url) => effect.pipe(Effect.provide(BackupAdmin.layerRemote(url))),
  });

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const backupName = Argument.String("name").pipe(
  Argument.withDescription(
    "The backup's name on the server, from triage backups list",
  ),
);

const backupsList = Command.make(
  "list",
  { json, server: backupsServer },
  Effect.fn(function* (input) {
    const all = yield* withBackupAdmin(
      input.server,
      BackupAdmin.use((admin) => admin.list),
    );

    if (input.json) {
      yield* Console.log(JSON.stringify(all));

      return;
    }

    if (all.length === 0) {
      yield* Console.log(
        "No backups are kept on the server. Make one with triage backups create.",
      );

      return;
    }

    for (const backup of all) {
      yield* Console.log(
        `${backup.name}  ${megabytes(backup.bytes)}  ${new Date(backup.at).toISOString()}`,
      );
    }
  }),
).pipe(
  Command.withDescription("List the backups kept on the server, newest first"),
);

const backupsCreate = Command.make(
  "create",
  { json, server: backupsServer },
  Effect.fn(function* (input) {
    const made = yield* withBackupAdmin(
      input.server,
      BackupAdmin.use((admin) => admin.create),
    );

    if (input.json) {
      yield* Console.log(JSON.stringify(made));

      return;
    }

    yield* Console.log(
      `Made ${made.name} (${megabytes(made.bytes)}). Download it with triage backups download ${made.name}.`,
    );
  }),
).pipe(
  Command.withDescription(
    "Back up the server's database while it runs, keeping the backup on the server. Its settings aren't in it",
  ),
);

const backupsDownload = Command.make(
  "download",
  {
    name: backupName,
    output: Flag.String("output").pipe(
      Flag.withAlias("o"),
      Flag.withDescription("Where to save it; its own name here by default"),
      Flag.optional,
    ),
    server: backupsServer,
  },
  Effect.fn(function* (input) {
    const file = Option.getOrElse(input.output, () => input.name);

    yield* withBackupAdmin(
      input.server,
      BackupAdmin.use((admin) => admin.save(input.name, file)),
    );

    yield* Console.log(`Saved ${file}`);
  }),
).pipe(Command.withDescription("Download a backup kept on the server"));

const backupsRemove = Command.make(
  "remove",
  { name: backupName, server: backupsServer },
  Effect.fn(function* (input) {
    yield* withBackupAdmin(
      input.server,
      BackupAdmin.use((admin) => admin.remove(input.name)),
    );

    yield* Console.log(`Removed ${input.name}`);
  }),
).pipe(Command.withDescription("Remove a backup kept on the server"));

/** What happens after a restore, which depends on where it ran. */
const restoreDone = (backup: string, restarts: boolean) =>
  Console.log(
    restarts
      ? `Restoring ${backup}: the server checked it and is starting again on it. The database it replaced is kept beside it as server.db.before-restore.`
      : `Checked ${backup} and staged it beside this machine's server database. The server puts it in place when it next starts, keeping the database it replaces as server.db.before-restore, so start or restart it now.`,
  );

const backupsRestore = Command.make(
  "restore",
  { name: backupName, server: backupsServer },
  Effect.fn(function* (input) {
    const restarts = yield* withBackupAdmin(
      input.server,
      BackupAdmin.use((admin) =>
        admin.restore(input.name).pipe(Effect.as(admin.restarts)),
      ),
    );

    yield* restoreDone(input.name, restarts);
  }),
).pipe(
  Command.withDescription(
    "Restore a backup kept on the server, which checks it, then starts again on it",
  ),
);

const backupsUpload = Command.make(
  "upload",
  {
    file: Argument.String("file").pipe(
      Argument.withDescription("The backup file on this machine"),
    ),
    server: backupsServer,
  },
  Effect.fn(function* (input) {
    const restarts = yield* withBackupAdmin(
      input.server,
      BackupAdmin.use((admin) =>
        admin.upload(input.file).pipe(Effect.as(admin.restarts)),
      ),
    );

    yield* restoreDone(input.file, restarts);
  }),
).pipe(
  Command.withDescription(
    "Restore a backup file from this machine, keeping it with the server's backups. The server checks it, then starts again on it",
  ),
);

const backups = Command.make("backups").pipe(
  Command.withDescription(
    "Back up the server's database while it runs, and download, remove or restore its backups",
  ),
  Command.withSubcommands([
    backupsList,
    backupsCreate,
    backupsDownload,
    backupsRemove,
    backupsRestore,
    backupsUpload,
  ]),
);

const eventCount = (count: number) =>
  count === 1 ? "1 event" : `${count} events`;

const deleteCommand = Command.make(
  "delete",
  {
    issues: Argument.String("issue").pipe(
      Argument.withDescription(
        "The IDs of the issues, or links to their pages. The ID of one merged into another is refused",
      ),
      Argument.atLeast(1),
      Argument.map((ids) => ids.map(issueId)),
    ),
    host: Flag.String("host").pipe(
      Flag.withDescription(
        "Delete only the issues' events from this host, the expired ones too",
      ),
      Flag.optional,
    ),
    event: Flag.String("event").pipe(
      Flag.withDescription(
        "Delete only the event with this ID, from triage events. Needs --host and one issue",
      ),
      Flag.optional,
    ),
    server: serverFlag(
      "Delete from the server at this URL, or $TRIAGE_SERVER, as the admin in $TRIAGE_ADMIN_TOKEN, instead of the server database on this machine",
    ),
  },
  Effect.fn(function* (input) {
    if (Option.isSome(input.event)) {
      if (Option.isNone(input.host)) {
        return yield* new CliError.MissingOption({ option: "host" });
      }

      if (input.issues.length !== 1) {
        return yield* new CliError.InvalidValue({
          option: "event",
          value: input.event.value,
          expected: "only one issue with it",
          kind: "flag",
        });
      }
    }

    const host = Option.getOrUndefined(input.host);
    const eventId = Option.getOrUndefined(input.event);

    yield* withIssueAdmin(
      input.server,
      Effect.gen(function* () {
        const admin = yield* IssueAdmin;

        for (const id of input.issues) {
          if (host === undefined) {
            const { events } = yield* admin.remove(id);

            yield* Console.log(`Deleted ${id} and its ${eventCount(events)}`);
            continue;
          }

          const { deleted, issueDeleted } = yield* eventId === undefined
            ? admin.removeHostEvents(id, host)
            : admin.removeEvent(id, host, eventId);

          yield* Console.log(
            `Deleted ${eventCount(deleted)} from ${host} in ${id}${issueDeleted ? ", and the issue, which had no others" : ""}`,
          );
        }
      }),
    );

    const kept = yield* Effect.gen(function* () {
      const all = yield* withBackupAdmin(
        input.server,
        BackupAdmin.use((admin) => admin.list),
      );

      return all.length;
    }).pipe(
      // What was asked for is done, so this can't fail it
      Effect.catch((error) =>
        Effect.as(
          Console.log(`Couldn't check for kept backups: ${error.message}`),
          0,
        ),
      ),
    );

    if (kept > 0) {
      yield* Console.log(
        "Backups kept on the server still hold what was deleted: see triage backups list",
      );
    }
  }),
).pipe(
  Command.withDescription(
    "Delete issues for good, or only some of an issue's events. It can't be undone. To hide noise that keeps happening, mute it instead",
  ),
);

const triage = Command.make("triage").pipe(
  Command.withDescription(
    "Capture crashes and errors from your machines, decide which are worth fixing, and suggest fixes",
  ),
  Command.withSubcommands([
    collect,
    issues,
    issueCommand,
    events,
    similar,
    upload,
    serve,
    work,
    hosts,
    admins,
    workers,
    backups,
    decide,
    suggest,
    label,
    resolve,
    mute,
    reopen,
    note,
    merge,
    unmerge,
    deleteCommand,
    agreementCommand,
    mcp,
    agent,
  ]),
);

// SIGTERM is a request to stop, as from Docker or the Home Assistant
// Supervisor, so stopping because of it exits with 0. Ctrl-C still exits
// with 130.
let terminated = false;

process.once("SIGTERM", () => {
  terminated = true;
});

triage.pipe(
  Command.run({ version: packageJson.version }),
  Effect.provide(
    Layer.mergeAll(
      BunServices.layer,
      layerOptions.pipe(Layer.provide(BunServices.layer)),
      Logger.layer([Logger.withConsoleLog(formatLine)]),
    ),
  ),
  BunRuntime.runMain({
    teardown: (exit, onExit) =>
      terminated && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
        ? onExit(0)
        : Runtime.defaultTeardown(exit, onExit),
  }),
);
