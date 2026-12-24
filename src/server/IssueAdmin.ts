import { Api, type Issue, TriageClient } from "@timmo001/effect-triage-client";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { Redactor } from "../redact.js";
import {
  type IssueNotFound,
  type ListOptions,
  Store,
  type StoreError,
} from "../store/Store.js";
import { agreement } from "../triage/Triager.js";
import { adminToken } from "./adminToken.js";

/** The store or the server couldn't read or change an issue. */
export class IssueAdminError extends Schema.TaggedError<IssueAdminError>()(
  "IssueAdminError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return this.cause instanceof Error
      ? this.cause.message
      : String(this.cause);
  }
}

const toIssueAdminError = (cause: unknown) => new IssueAdminError({ cause });

/**
 * Lists, reads, labels, resolves, mutes and reopens a server's issues, notes
 * on them, and compares its decision models with the labels, here or over its
 * API. Notes are redacted with this machine's names before they're stored or
 * sent.
 */
export class IssueAdmin extends Context.Service<
  IssueAdmin,
  {
    /** The latest seen issues first, unless `options` sorts them otherwise. */
    list(
      options: ListOptions,
    ): Effect.Effect<ReadonlyArray<Api.IssueSummary>, IssueAdminError>;
    /** Resolve, mute or reopen an issue, with a note on why. */
    setStatus(
      id: string,
      status: Issue.Status,
      note?: string,
    ): Effect.Effect<void, Api.IssueNotFound | IssueAdminError>;
    addNote(
      id: string,
      text: string,
    ): Effect.Effect<void, Api.IssueNotFound | IssueAdminError>;
    setLabel(
      id: string,
      label: Api.Label,
    ): Effect.Effect<void, Api.IssueNotFound | IssueAdminError>;
    /** Merge issues into the one seen first, which the others' IDs lead to. */
    merge(
      ids: ReadonlyArray<string>,
    ): Effect.Effect<
      Api.Merged,
      Api.IssueNotFound | Api.NothingToMerge | IssueAdminError
    >;
    /**
     * Move a fingerprint's events out of an issue into an issue of their own,
     * returning its ID.
     */
    unmerge(
      id: string,
      fingerprint: string,
    ): Effect.Effect<
      string,
      | Api.IssueNotFound
      | Api.FingerprintNotFound
      | Api.NothingToUnmerge
      | IssueAdminError
    >;
    /** Delete an issue and everything it owns. It can't be undone. */
    remove(
      id: string,
    ): Effect.Effect<
      Api.DeletedIssue,
      Api.IssueNotFound | Api.IssueRedirected | IssueAdminError
    >;
    /** Delete one event, and the issue if it was its last. */
    removeEvent(
      id: string,
      host: string,
      eventId: string,
    ): Effect.Effect<
      Api.DeletedEvents,
      | Api.IssueNotFound
      | Api.IssueRedirected
      | Api.EventNotFound
      | IssueAdminError
    >;
    /** Delete an issue's events from a host, and the issue if none are left. */
    removeHostEvents(
      id: string,
      host: string,
    ): Effect.Effect<
      Api.DeletedEvents,
      | Api.IssueNotFound
      | Api.IssueRedirected
      | Api.HostEventsNotFound
      | IssueAdminError
    >;
    readonly agreement: Effect.Effect<
      ReadonlyArray<Api.Agreement>,
      IssueAdminError
    >;
    /** An issue with its latest events, notes and what the models made of it. */
    review(
      id: string,
    ): Effect.Effect<Api.IssueReview, Api.IssueNotFound | IssueAdminError>;
    /** A page of an issue's events, newest first. */
    events(
      id: string,
      page: { readonly limit: number; readonly offset: number },
    ): Effect.Effect<Api.IssueEvents, Api.IssueNotFound | IssueAdminError>;
    /**
     * Issues like this one, with their suggested fixes and notes, resolved
     * ones first.
     */
    similar(
      id: string,
      limit: number,
    ): Effect.Effect<
      ReadonlyArray<Api.SimilarIssue>,
      Api.IssueNotFound | IssueAdminError
    >;
  }
>()("triage/server/IssueAdmin") {
  /**
   * The issues in this machine's server database. `by` is who its notes and
   * status changes are from, such as `cli` or `mcp`.
   */
  static readonly layerLocal = (options: { readonly by: string }) =>
    Layer.effect(
      IssueAdmin,
      Effect.gen(function* () {
        const store = yield* Store;
        const { redact } = yield* Redactor;

        const notFound =
          (id: string) =>
          <A>(effect: Effect.Effect<A, IssueNotFound | StoreError>) =>
            effect.pipe(
              Effect.catchTags({
                IssueNotFound: () => Effect.fail(new Api.IssueNotFound({ id })),
                StoreError: (error) => Effect.fail(toIssueAdminError(error)),
              }),
            );

        return IssueAdmin.of({
          list: (options) =>
            store.issues(options).pipe(Effect.mapError(toIssueAdminError)),
          setStatus: (id, status, note) =>
            store
              .setStatus(id, status, {
                by: options.by,
                note: note === undefined ? undefined : redact(note),
              })
              .pipe(notFound(id)),
          addNote: (id, text) =>
            store.addNote(id, redact(text), options.by).pipe(notFound(id)),
          setLabel: (id, label) =>
            store.label(id, label === "worth").pipe(notFound(id)),
          merge: (ids) =>
            store.merge(ids, options.by).pipe(
              Effect.catchTags({
                IssueNotFound: (error) =>
                  Effect.fail(new Api.IssueNotFound({ id: error.issueId })),
                NothingToMerge: () =>
                  Effect.fail(new Api.NothingToMerge({ ids })),
                StoreError: (error) => Effect.fail(toIssueAdminError(error)),
              }),
            ),
          unmerge: (id, fingerprint) =>
            store.unmerge(id, fingerprint, options.by).pipe(
              Effect.catchTags({
                IssueNotFound: () => Effect.fail(new Api.IssueNotFound({ id })),
                FingerprintNotFound: (error) =>
                  Effect.fail(
                    new Api.FingerprintNotFound({
                      id: error.issueId,
                      fingerprint,
                    }),
                  ),
                NothingToUnmerge: (error) =>
                  Effect.fail(new Api.NothingToUnmerge({ id: error.issueId })),
                StoreError: (error) => Effect.fail(toIssueAdminError(error)),
              }),
            ),
          remove: (id) =>
            store.deleteIssue(id).pipe(
              Effect.map((events) => ({ id, events })),
              Effect.catchTags({
                IssueNotFound: () => Effect.fail(new Api.IssueNotFound({ id })),
                IssueRedirected: ({ targetId }) =>
                  Effect.fail(new Api.IssueRedirected({ id, targetId })),
                StoreError: (error) => Effect.fail(toIssueAdminError(error)),
              }),
            ),
          removeEvent: (id, host, eventId) =>
            store.deleteEvent(id, host, eventId).pipe(
              Effect.catchTags({
                IssueNotFound: () => Effect.fail(new Api.IssueNotFound({ id })),
                IssueRedirected: ({ targetId }) =>
                  Effect.fail(new Api.IssueRedirected({ id, targetId })),
                EventNotFound: () =>
                  Effect.fail(new Api.EventNotFound({ id, host, eventId })),
                StoreError: (error) => Effect.fail(toIssueAdminError(error)),
              }),
            ),
          removeHostEvents: (id, host) =>
            store.deleteHostEvents(id, host).pipe(
              Effect.catchTags({
                IssueNotFound: () => Effect.fail(new Api.IssueNotFound({ id })),
                IssueRedirected: ({ targetId }) =>
                  Effect.fail(new Api.IssueRedirected({ id, targetId })),
                HostEventsNotFound: () =>
                  Effect.fail(new Api.HostEventsNotFound({ id, host })),
                StoreError: (error) => Effect.fail(toIssueAdminError(error)),
              }),
            ),
          agreement: store.labelledDecisions.pipe(
            Effect.map(agreement),
            Effect.mapError(toIssueAdminError),
          ),
          review: (id) =>
            store.review(id, Api.latestEvents).pipe(
              Effect.mapError(toIssueAdminError),
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.fail(new Api.IssueNotFound({ id })),
                  onSome: Effect.succeed,
                }),
              ),
            ),
          events: (id, page) =>
            store.events(id, page).pipe(
              Effect.mapError(toIssueAdminError),
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.fail(new Api.IssueNotFound({ id })),
                  onSome: Effect.succeed,
                }),
              ),
            ),
          similar: (id, limit) =>
            store.similar(id, limit).pipe(
              Effect.mapError(toIssueAdminError),
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.fail(new Api.IssueNotFound({ id })),
                  onSome: Effect.succeed,
                }),
              ),
            ),
        });
      }),
    ).pipe(Layer.provide(Redactor.layerPlain));

  /** The issues of the server at `url`, as the admin in `$TRIAGE_ADMIN_TOKEN`. */
  static readonly layerRemote = (url: string) =>
    Layer.unwrap(
      Effect.gen(function* () {
        const token = yield* adminToken;

        return Layer.effect(
          IssueAdmin,
          Effect.gen(function* () {
            const client = yield* TriageClient;
            const { redact } = yield* Redactor;

            const notFound = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              effect.pipe(
                Effect.mapError((error) =>
                  Schema.is(Api.IssueNotFound)(error)
                    ? error
                    : toIssueAdminError(error),
                ),
              );

            const isMergeError = Schema.is(
              Schema.Union([
                Api.IssueNotFound,
                Api.NothingToMerge,
                Api.FingerprintNotFound,
                Api.NothingToUnmerge,
              ]),
            );

            const isDeleteError = Schema.is(
              Schema.Union([
                Api.IssueNotFound,
                Api.IssueRedirected,
                Api.EventNotFound,
                Api.HostEventsNotFound,
              ]),
            );

            return IssueAdmin.of({
              remove: (id) =>
                client.issues
                  .remove({ params: { id } })
                  .pipe(
                    Effect.mapError((error) =>
                      Schema.is(Api.IssueNotFound)(error) ||
                      Schema.is(Api.IssueRedirected)(error)
                        ? error
                        : toIssueAdminError(error),
                    ),
                  ),
              removeEvent: (id, host, eventId) =>
                client.issues
                  .removeEvent({ params: { id, host, eventId } })
                  .pipe(
                    Effect.catchIf(
                      (error) => !isDeleteError(error),
                      (error) => Effect.fail(toIssueAdminError(error)),
                    ),
                  ),
              removeHostEvents: (id, host) =>
                client.issues.removeHostEvents({ params: { id, host } }).pipe(
                  Effect.catchIf(
                    (error) => !isDeleteError(error),
                    (error) => Effect.fail(toIssueAdminError(error)),
                  ),
                ),
              list: (options) =>
                client.issues
                  .list({ query: options })
                  .pipe(Effect.mapError(toIssueAdminError)),
              setStatus: (id, status, note) =>
                client.issues
                  .setStatus({
                    params: { id },
                    payload: {
                      status,
                      ...(note !== undefined && { note: redact(note) }),
                    },
                  })
                  .pipe(notFound),
              addNote: (id, text) =>
                client.issues
                  .addNote({ params: { id }, payload: { text: redact(text) } })
                  .pipe(notFound),
              setLabel: (id, label) =>
                client.issues
                  .setLabel({ params: { id }, payload: { label } })
                  .pipe(notFound),
              merge: (ids) =>
                client.issues.merge({ payload: { ids } }).pipe(
                  Effect.catchIf(
                    (error) => !isMergeError(error),
                    (error) => Effect.fail(toIssueAdminError(error)),
                  ),
                ),
              unmerge: (id, fingerprint) =>
                client.issues
                  .unmerge({ params: { id }, payload: { fingerprint } })
                  .pipe(
                    Effect.map((unmerged) => unmerged.id),
                    Effect.catchIf(
                      (error) => !isMergeError(error),
                      (error) => Effect.fail(toIssueAdminError(error)),
                    ),
                  ),
              agreement: client.decisions
                .agreement()
                .pipe(Effect.mapError(toIssueAdminError)),
              review: (id) =>
                client.issues.get({ params: { id } }).pipe(notFound),
              events: (id, page) =>
                client.issues
                  .events({ params: { id }, query: page })
                  .pipe(notFound),
              similar: (id, limit) =>
                client.issues
                  .similar({ params: { id }, query: { limit } })
                  .pipe(notFound),
            });
          }),
        ).pipe(
          Layer.provide(TriageClient.layer({ url, token })),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(Redactor.layerPlain),
        );
      }),
    );
}
