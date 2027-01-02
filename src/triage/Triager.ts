import {
  CloudflareClient,
  CloudflareDecisionModel,
} from "@effect/ai-cloudflare";
import { TypeSafeClient, TypeSafeDecisionModel } from "@effect/ai-typesafe";
import { Api, Event, Issue } from "@timmo001/effect-triage";
import {
  Config,
  Context,
  type Duration,
  Effect,
  Layer,
  Option,
  Predicate,
  Schedule,
  Schema,
  type Types,
} from "effect";
import { type AiError, Decision, DecisionModel } from "effect/ai";
import { FetchHttpClient } from "effect/http";
import type { LabelledDecision } from "../store/Store.js";
import { revealed } from "./internal.js";
import { Work } from "./Work.js";

/** How sure a model must be before its answer counts as a clear yes or no. */
export const clear = 0.8;

/** Summarise each model's decisions against the hand labels. */
export const agreement = (
  rows: ReadonlyArray<LabelledDecision>,
): ReadonlyArray<Api.Agreement> => {
  const byModel = new Map<string, Types.Mutable<Api.Agreement>>();

  for (const row of rows) {
    const summary = byModel.get(row.model) ?? {
      model: row.model,
      labelled: 0,
      clear: 0,
      correct: 0,
    };

    summary.labelled += 1;

    if (row.worth >= clear || row.worth <= 1 - clear) {
      summary.clear += 1;

      if (row.worth >= clear === row.label) {
        summary.correct += 1;
      }
    }

    byModel.set(row.model, summary);
  }

  return [...byModel.values()];
};

/**
 * The longest title, message or crash frame sent to the model, so a state fits
 * in about 1k tokens.
 */
const maxMessage = 300;

/** How many distinct messages and crash frames describe an issue. */
const maxSamples = 3;

const maxFrames = 5;

const State = Schema.Struct({
  issue: Schema.Struct({
    kind: Issue.Kind,
    title: Schema.String,
    events: Schema.Int,
    messages: Schema.Array(Schema.String),
    frames: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
});

const Questions = Decision.make({
  input: State,
  decisions: {
    worth: Decision.probability({
      instructions:
        "`issue` is a real fault worth a developer's time to investigate and fix",
      criteria: {
        false: "Expected, harmless or one-off noise, or caused by the user",
        true: "A real fault that will keep happening until it's fixed",
      },
    }),
    severity: Decision.rate({
      instructions:
        "How much does `issue` affect the person using the machine? none: not noticed; minor: a small annoyance; major: a feature or app stops working; critical: data loss, or the session or machine goes down",
      criteria: ["none", "minor", "major", "critical"],
    }),
    cause: Decision.classify({
      instructions: "What most likely causes `issue`?",
      criteria: {
        application: "A bug in an application or service",
        configuration: "A missing or wrong setting, file or dependency",
        hardware: "Hardware, firmware or a driver",
        user: "Something the user did, such as a wrong password",
        transient: "A temporary network, device or timing problem",
        other: "Anything else",
      },
    }),
  },
});

export interface Decided {
  readonly issue: Issue.Issue;
  readonly answers: Decision.Answers<typeof Questions.decisions>;
}

const frame = (frame: Event.Frame) =>
  [frame.function, frame.module]
    .filter((part) => part !== undefined)
    .join(" ")
    .slice(0, maxMessage);

/** Describe an issue from its stored, redacted events, never raw journal fields. */
export const toState = (
  issue: Issue.Issue,
  events: ReadonlyArray<Event.Event>,
): typeof State.Type => {
  const messages = [
    ...new Set(events.map((event) => event.message.slice(0, maxMessage))),
  ].slice(0, maxSamples);

  const crash = events.find(Event.Event.guards.Crash);

  const described: Types.Mutable<typeof State.Type.issue> = {
    kind: issue.kind,
    title: issue.title.slice(0, maxMessage),
    events: issue.count,
    messages,
  };

  if (crash !== undefined) {
    described.frames = crash.frames
      .slice(0, maxFrames)
      .map(frame)
      .filter((line) => line !== "");
  }

  return { issue: described };
};

/**
 * Asks a decision model whether issues are worth fixing, in shadow mode: the
 * answers are only stored, to compare models and hand labels before they
 * drive anything.
 */
export class Triager extends Context.Service<
  Triager,
  {
    /**
     * Decide on issues the model hasn't seen yet, most recently seen first,
     * within the daily limit where the answers are kept. An issue the model's
     * API rejects is logged and skipped, then left out until a restart.
     */
    decide(
      limit: number,
    ): Effect.Effect<
      ReadonlyArray<Decided>,
      Effect.Error<ReturnType<typeof decideAll>>
    >;
  }
>()("triage/triage/Triager") {
  /**
   * Any TypeSafe System One API at `url`, such as Ollaya or Ollama locally,
   * with `$TRIAGE_DECISION_API_KEY` when it needs one, or Clef on Cloudflare
   * Workers AI with `$CLOUDFLARE_ACCOUNT_ID` and `$CLOUDFLARE_API_TOKEN`.
   * Decisions are kept as `provider/model`.
   */
  static readonly layer = (options: {
    readonly provider: Provider;
    readonly url: string;
    readonly model: string;
    /**
     * Show the model the values behind redaction tokens this machine keeps,
     * only for a model on this machine or its own network.
     */
    readonly reveal: boolean;
  }) =>
    Layer.effect(
      Triager,
      Effect.gen(function* () {
        const work = yield* Work;
        const decisions = yield* DecisionModel.DecisionModel;
        const name = `${options.provider}/${options.model}`;
        const rejected = new Set<string>();

        return Triager.of({
          decide: (limit) =>
            decideAll(work, decisions, name, limit, options.reveal, rejected),
        });
      }),
    ).pipe(
      Layer.provide(
        decisionModel(options).pipe(Layer.provide(FetchHttpClient.layer)),
      ),
    );
}

/**
 * Where decisions are made: any TypeSafe System One API, local or hosted, or
 * Clef on Cloudflare.
 */
export const Provider = Schema.Literals(["typesafe", "cloudflare"]);

export type Provider = typeof Provider.Type;

/**
 * Decide on new issues every `interval`, still in shadow mode, up to `limit`
 * a run. A failed run, such as the model being unreachable, is logged and
 * tried again next time.
 */
export const layerShadow = (options: {
  readonly interval: Duration.Input;
  readonly limit: number;
}) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const triager = yield* Triager;

      yield* triager.decide(options.limit).pipe(
        Effect.tap((decided) =>
          decided.length === 0
            ? Effect.void
            : Effect.logInfo(
                `Decided on ${decided.length} new issue${decided.length === 1 ? "" : "s"}`,
              ),
        ),
        Effect.catch((error) =>
          Effect.logWarning(`Couldn't decide on new issues: ${error.message}`),
        ),
        Effect.repeat(Schedule.spaced(options.interval)),
        Effect.forkScoped,
      );
    }),
  );

const decisionModel = (options: {
  readonly provider: Provider;
  readonly url: string;
  readonly model: string;
}) =>
  options.provider === "cloudflare"
    ? CloudflareDecisionModel.layer({ model: options.model }).pipe(
        Layer.provide(CloudflareClient.layerConfig()),
      )
    : TypeSafeDecisionModel.layer({ model: options.model }).pipe(
        Layer.provide(
          TypeSafeClient.layerConfig({
            apiUrl: Config.succeed(options.url),
            apiKey: Config.Redacted("TRIAGE_DECISION_API_KEY").pipe(
              Config.withDefault(undefined),
            ),
          }),
        ),
      );

/**
 * Whether the API refused what one issue's request holds, such as a state too
 * long for the model. An unknown model is an `InvalidRequestError` too, with a
 * 404, but would fail for every issue.
 */
const isRejection = ({ reason }: AiError.AiError) =>
  Predicate.isTagged(reason, "InvalidRequestError") &&
  reason.http?.response?.status === 422;

/**
 * Up to `limit` undecided issues that aren't in `rejected`. Rejected issues
 * stay undecided and one request holds only so many, so this asks for the
 * issues after the last answer's until it has enough or there are no more.
 */
const notRejected = Effect.fnUntraced(function* (
  work: Work["Service"],
  name: string,
  limit: number,
  rejected: ReadonlySet<string>,
) {
  const size = limit + Math.min(rejected.size, Api.maxWork);
  const found = new Map<string, Api.IssueDetail>();
  let page = yield* work.toDecide(name, size);

  // A short first answer can mean the daily limit is near, and later ones
  // don't add to what it allows.
  const wanted = Math.min(limit, page.length);

  while (true) {
    // None are new at the end, or from an older server repeating its answer.
    const added = page.filter(({ issue }) => !found.has(issue.id));

    for (const detail of added) {
      found.set(detail.issue.id, detail);
    }

    const issues = [...found.values()].filter(
      ({ issue }) => !rejected.has(issue.id),
    );

    const last = page.at(-1);

    if (issues.length >= wanted || added.length === 0 || last === undefined) {
      return issues.slice(0, wanted);
    }

    page = yield* work.toDecide(name, size, last.issue);
  }
});

/** Decide on up to `limit` issues, adding those the API rejects to `rejected`. */
const decideAll = Effect.fnUntraced(function* (
  work: Work["Service"],
  decisions: DecisionModel.DecisionModel,
  name: string,
  limit: number,
  reveal: boolean,
  rejected: Set<string>,
) {
  const issues = yield* notRejected(work, name, limit, rejected);

  const decided: Array<Decided> = [];

  for (const { issue, events } of issues) {
    const shown = reveal
      ? yield* revealed(work, issue, events)
      : { issue, events };

    const response = yield* decisions
      .decide(Questions, { input: toState(shown.issue, shown.events) })
      .pipe(
        Effect.asSome,
        Effect.catchIf(isRejection, (error) =>
          Effect.logWarning(
            `Skipping issue ${issue.id}, which the decision model rejected: ${error.message}`,
          ).pipe(Effect.as(Option.none())),
        ),
      );

    if (Option.isNone(response)) {
      rejected.add(issue.id);

      continue;
    }

    const { answers } = response.value;

    yield* work.saveDecision({
      issueId: issue.id,
      model: name,
      issueCount: issue.count,
      worth: answers.worth.probability,
      severity: answers.severity.rating,
      cause: answers.cause.label,
      answers: JSON.stringify(answers),
    });

    decided.push({ issue, answers });
  }

  return decided;
});
