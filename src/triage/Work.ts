import { Api } from "@timmo001/effect-triage";
import { TriageClient } from "@timmo001/effect-triage-client";
import {
  Clock,
  Config,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Schema,
} from "effect";
import { CliError } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { type Position, Store, type StoreError } from "../store/Store.js";

/** The window daily limits count over. */
export const dayMillis = Duration.toMillis(Duration.days(1));

/** How many of an issue's latest events describe it to a model. */
export const issueEvents = 20;

/** The store or the server couldn't give out work or keep an answer. */
export class WorkError extends Schema.TaggedError<WorkError>()("WorkError", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return this.cause instanceof Error
      ? this.cause.message
      : String(this.cause);
  }
}

const toWorkError = (cause: unknown) => new WorkError({ cause });

const toQuery = (after: Position | undefined) =>
  after === undefined ? {} : { afterSeen: after.lastSeen, afterId: after.id };

/**
 * Where decide and suggest get their issues and keep their answers: the local
 * store, or a server this device works for. Daily limits are applied where the
 * answers are stored, so every worker for a server shares them.
 */
export class Work extends Context.Service<
  Work,
  {
    /**
     * Open issues `model` hasn't decided on since they were first seen or
     * last regressed, with their latest events, most recently seen first.
     * Never more than `Api.maxWork`, and fewer than `limit` once the daily
     * limit is near. With `after`, only the issues that come after that one,
     * except from an older server, which starts from the first again.
     */
    toDecide(
      model: string,
      limit: number,
      after?: Position,
    ): Effect.Effect<ReadonlyArray<Api.IssueDetail>, WorkError>;
    /** Store a decision, replacing any earlier one by the same model. */
    saveDecision(decision: Api.Decision): Effect.Effect<void, WorkError>;
    /**
     * Issues `decisionModel` rated at least `worth` that `model` hasn't
     * suggested a fix for, with their latest events, most recently seen
     * first. Limited and continued with `after` as `toDecide` is.
     */
    toSuggest(options: {
      readonly model: string;
      readonly decisionModel: string;
      readonly worth: number;
      readonly limit: number;
      readonly after?: Position | undefined;
    }): Effect.Effect<ReadonlyArray<Api.IssueDetail>, WorkError>;
    /** One issue with its latest events, to suggest a fix for on request. */
    issue(id: string): Effect.Effect<Option.Option<Api.IssueDetail>, WorkError>;
    /** Store a suggestion, replacing any earlier one by the same model. */
    saveSuggestion(suggestion: Api.Suggestion): Effect.Effect<void, WorkError>;
    /**
     * The values this machine keeps behind redaction tokens, for a model on
     * this machine or its own network. Always none when working for another
     * server, which never sends them.
     */
    values(
      tokens: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyArray<Api.Redaction>, WorkError>;
  }
>()("triage/triage/Work") {
  /**
   * Work from the local store, with at most `decideDaily` decisions and
   * `suggestDaily` suggestions per model in any 24 hours. Without them there's
   * no daily limit, for one-off runs someone asked for. Answers are stored as
   * made `by` the server or the CLI.
   */
  static readonly layerStore = (options: {
    readonly by: "server" | "cli";
    readonly decideDaily?: number;
    readonly suggestDaily?: number;
  }) =>
    Layer.effect(
      Work,
      Effect.gen(function* () {
        const store = yield* Store;

        /** How many of `limit` issues one request can give out. */
        const allow = Effect.fnUntraced(function* (
          limit: number,
          daily: number | undefined,
          since: (since: number) => Effect.Effect<number, StoreError>,
        ) {
          const most = Math.min(limit, Api.maxWork);

          if (daily === undefined) {
            return most;
          }

          const used = yield* since(
            (yield* Clock.currentTimeMillis) - dayMillis,
          );

          return Math.min(most, daily - used);
        });

        const details = (ids: ReadonlyArray<{ readonly id: string }>) =>
          Effect.forEach(ids, ({ id }) => store.issue(id, issueEvents)).pipe(
            Effect.map((found) => found.flatMap(Option.toArray)),
          );

        return Work.of({
          toDecide: Effect.fn("Work.toDecide")(function* (model, limit, after) {
            const allowed = yield* allow(limit, options.decideDaily, (since) =>
              store.decidedSince(model, since),
            );

            if (allowed <= 0) {
              return [];
            }

            return yield* details(
              yield* store.undecided(model, allowed, after),
            );
          }, Effect.mapError(toWorkError)),
          saveDecision: (decision) =>
            store
              .saveDecision(decision, options.by)
              .pipe(Effect.mapError(toWorkError)),
          toSuggest: Effect.fn("Work.toSuggest")(function* (request) {
            const allowed = yield* allow(
              request.limit,
              options.suggestDaily,
              (since) => store.suggestedSince(request.model, since),
            );

            if (allowed <= 0) {
              return [];
            }

            return yield* details(
              yield* store.unsuggested({ ...request, limit: allowed }),
            );
          }, Effect.mapError(toWorkError)),
          issue: (id) =>
            store.issue(id, issueEvents).pipe(Effect.mapError(toWorkError)),
          saveSuggestion: (suggestion) =>
            store
              .saveSuggestion(suggestion, options.by)
              .pipe(Effect.mapError(toWorkError)),
          values: (tokens) =>
            store.resolve(tokens).pipe(Effect.mapError(toWorkError)),
        });
      }),
    );

  /**
   * Work for the server at `url`, authenticating with the worker token in
   * `$TRIAGE_WORKER_TOKEN`. The server applies its daily limits.
   */
  static readonly layerRemote = (url: string) =>
    Layer.unwrap(
      Effect.gen(function* () {
        const token = yield* Config.Redacted("TRIAGE_WORKER_TOKEN").pipe(
          Effect.mapError(
            (cause) =>
              new CliError.UserError({
                cause,
                userMessage:
                  "Set TRIAGE_WORKER_TOKEN to a worker token to work for a server. Add one with triage workers add <name>.",
              }),
          ),
        );

        return Layer.effect(
          Work,
          Effect.gen(function* () {
            const client = yield* TriageClient;

            return Work.of({
              toDecide: (model, limit, after) =>
                client.work
                  .toDecide({
                    query: {
                      model,
                      limit,
                      ...toQuery(after),
                    },
                  })
                  .pipe(Effect.mapError(toWorkError)),
              saveDecision: (decision) =>
                client.work
                  .saveDecision({ payload: decision })
                  .pipe(Effect.mapError(toWorkError)),
              toSuggest: ({ after, ...request }) =>
                client.work
                  .toSuggest({ query: { ...request, ...toQuery(after) } })
                  .pipe(Effect.mapError(toWorkError)),
              issue: (id) =>
                client.work.issue({ params: { id } }).pipe(
                  Effect.asSome,
                  Effect.catchTag("IssueNotFound", () => Effect.succeedNone),
                  Effect.mapError(toWorkError),
                ),
              saveSuggestion: (suggestion) =>
                client.work
                  .saveSuggestion({ payload: suggestion })
                  .pipe(Effect.mapError(toWorkError)),
              values: () => Effect.succeed([]),
            });
          }),
        ).pipe(
          Layer.provide(TriageClient.layer({ url, token })),
          Layer.provide(FetchHttpClient.layer),
        );
      }),
    );
}
