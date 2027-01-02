import { Api, Issue } from "@timmo001/effect-triage";
import { retrySafe } from "@timmo001/effect-triage-client";
import { versionMismatchStatus } from "@timmo001/groundwork-pwa/update";
import {
  Cause,
  Data,
  Effect,
  Equal,
  Exit,
  Layer,
  Option,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import { type HttpApiClient, HttpApiMiddleware } from "effect/http-api";
import { Atom, AtomHttpApi, AsyncResult, Reactivity } from "effect/reactivity";
import { registry } from "./AtomController.js";
import * as env from "./env.js";
import { t } from "./i18n.js";
import { update } from "./pwa.js";

const storage = Atom.runtime(env.storage);

/** The admin token, kept in the browser. Empty until someone signs in. */
export const token = Atom.kvs({
  runtime: storage,
  key: "triage-admin-token",
  schema: Schema.String,
  defaultValue: () => "",
});

/**
 * The triage API, relative to the page so it works under a path prefix such
 * as Home Assistant's ingress.
 */
export class TriageApi extends AtomHttpApi.Service<TriageApi>()(
  "triage/web/TriageApi",
  {
    api: Api.Api,
    httpClient: (get) => {
      const bearer: HttpApiMiddleware.HttpApiMiddlewareClient<
        never,
        never,
        never
      > = ({ next, request }) =>
        next(HttpClientRequest.bearerToken(request, get(token)));

      return Layer.mergeAll(
        env.httpClient,
        HttpApiMiddleware.layerClient(Api.HostAuthorization, bearer),
        HttpApiMiddleware.layerClient(Api.AdminAuthorization, bearer),
        HttpApiMiddleware.layerClient(Api.WorkerAuthorization, bearer),
      );
    },
    baseUrl: new URL(".", document.baseURI).href.replace(/\/$/, ""),
    // Says the page's version, which the server must share, and covers the
    // server restarting, so a page doesn't fail mid-scroll.
    transformClient: (http) =>
      http.pipe(
        HttpClient.mapRequest(HttpClientRequest.setHeaders(update.headers)),
        HttpClient.tap((response) =>
          Effect.sync(() => {
            if (response.status === versionMismatchStatus) {
              update.mismatched();
            }
          }),
        ),
        retrySafe({
          schedule: Schedule.exponential("250 millis"),
          times: 5,
        }),
      ),
  },
) {}

const issuesKey = ["issues"];

/** The states the issue list shows until others are picked. */
export const defaultStates: ReadonlyArray<Issue.State> = [
  "regressed",
  "new",
  "ongoing",
];

/** How the issue list is filtered, sorted and grouped, kept between visits. */
export const ListSettings = Schema.Struct({
  /** The states to show, or the defaults when not set. */
  state: Schema.optional(Schema.Array(Issue.State)),
  sort: Api.IssueSort,
  order: Api.SortOrder,
  group: Schema.optional(Api.IssueGrouping),
  host: Schema.optional(Schema.Array(Schema.String)),
  kind: Schema.optional(Schema.Array(Issue.Kind)),
  label: Schema.optional(Schema.Array(Api.LabelFilter)),
  /** Only issues with a merge suggestion. */
  suggested: Schema.optional(Schema.Boolean),
  search: Schema.optional(Schema.String),
});

export interface ListSettings extends Schema.Schema.Type<typeof ListSettings> {}

export const listSettings = Atom.kvs({
  runtime: storage,
  key: "triage-issue-list",
  schema: ListSettings,
  defaultValue: (): ListSettings => ({ sort: "lastSeen", order: "desc" }),
});

/** The groups someone has collapsed in the issue list, by group row ID. */
export const collapsedGroups = Atom.kvs({
  runtime: storage,
  key: "triage-collapsed-groups",
  schema: Schema.Array(Schema.String),
  defaultValue: (): ReadonlyArray<string> => [],
});

export const RowHeights = Schema.Struct({
  narrow: Schema.Finite,
  wide: Schema.Finite,
});

export interface RowHeights extends Schema.Schema.Type<typeof RowHeights> {}

/** The average issue row height last measured, so skeletons can match it. */
export const rowHeights = Atom.kvs({
  runtime: storage,
  key: "triage-row-heights",
  schema: RowHeights,
  defaultValue: (): RowHeights => ({ narrow: 52, wide: 46 }),
});

/** How many issues each page of the list fetches. */
const pageSize = 100;

/** Requests that couldn't be made or understood are defects, as in queries. */
const asDefects = <A, E, R>(
  effect: Effect.Effect<
    A,
    E | HttpClientError.HttpClientError | Schema.SchemaError,
    R
  >,
) =>
  Effect.catchIf(
    effect,
    (error) =>
      Schema.isSchemaError(error) || HttpClientError.isHttpClientError(error),
    (error) => Effect.die(error),
  );

/**
 * The issues matching the list settings, a page at a time. Writing to it
 * fetches the next page; changing the settings starts again from the first.
 */
export const issueList = TriageApi.runtime.factory.withReactivity(issuesKey)(
  TriageApi.runtime.pull((get) => {
    const settings = get(listSettings);

    return Stream.paginate(0, (offset) =>
      TriageApi.use((client) =>
        client.issues.list({
          query: {
            ...settings,
            state: settings.state ?? defaultStates,
            limit: pageSize,
            offset,
          },
        }),
      ).pipe(
        asDefects,
        Effect.map(
          (page) =>
            [
              page,
              page.length < pageSize
                ? Option.none()
                : Option.some(offset + pageSize),
            ] as const,
        ),
      ),
    );
  }),
);

/** The settings the counts depend on, so changing the state or sort keeps them. */
const countFilters = Atom.make((get): Api.IssueFilters => {
  const { host, kind, label, suggested, search } = get(listSettings);

  return { host, kind, label, suggested, search };
}).pipe(Atom.withEquality<Api.IssueFilters>(Equal.equals));

/** How many issues match the list's filters, in all and in each state. */
export const issueCounts = TriageApi.runtime.factory.withReactivity(issuesKey)(
  TriageApi.runtime.atom((get) => {
    const query = get(countFilters);

    return TriageApi.use((client) => client.issues.counts({ query })).pipe(
      asDefects,
    );
  }),
);

export type BulkAction =
  { readonly status: Issue.Status } | { readonly label: Api.Label };

/**
 * Refreshes what shows `keys` after a change whose outcome may have landed:
 * a success, a domain refusal, or an unknown outcome (5xx or dropped answer)
 * when the server can still answer a quick health check. When the server is
 * down, leaves what's shown alone instead of replacing it with an error.
 */
const serverReachable = TriageApi.use((client) =>
  client.system.health().pipe(
    Effect.as(true),
    Effect.catchCause(() => Effect.succeed(false)),
  ),
);

const thenRefresh =
  (keys: ReadonlyArray<string>) =>
  <A, E, R>(change: Effect.Effect<A, E, R>) =>
    Effect.onExit(change, (exit) => refreshAfter([exit], keys));

/** Whether the server took a change or refused it with a known answer. */
const answered = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) || !Cause.hasDies(exit.cause);

/** Whether a failure may have already been applied on the server (5xx or no answer). */
export const uncertainOutcome = (cause: Cause.Cause<unknown>): boolean => {
  const error = Option.getOrElse(Cause.findErrorOption(cause), () =>
    Cause.squash(cause),
  );

  return (
    HttpClientError.isHttpClientError(error) &&
    (error.response === undefined || error.response.status >= 500)
  );
};

const refreshAfter = (
  exits: ReadonlyArray<Exit.Exit<unknown, unknown>>,
  keys: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const anyAnswered = exits.some(answered);

    const anyUncertain = exits.some(
      (exit) => Exit.isFailure(exit) && uncertainOutcome(exit.cause),
    );

    if (!anyAnswered && !anyUncertain) {
      return;
    }

    if (anyUncertain && !(yield* serverReachable)) {
      return;
    }

    yield* Reactivity.invalidate(keys);
  });

/**
 * Apply an action to several issues, then refresh everything showing them.
 * Each one's outcome comes back in order, so one refused doesn't stop the
 * rest. Once the server doesn't answer one, those not yet sent aren't tried.
 */
export const bulkAction = TriageApi.runtime.fn(
  (input: {
    readonly ids: ReadonlyArray<string>;
    readonly action: BulkAction;
  }) =>
    TriageApi.use((client) =>
      Effect.gen(function* () {
        let unanswered: Exit.Exit<never> | undefined;

        const exits = yield* Effect.forEach(
          input.ids,
          (id) =>
            Effect.suspend(() => {
              if (unanswered !== undefined) {
                return Effect.succeed(unanswered);
              }

              const change =
                "status" in input.action
                  ? client.issues.setStatus({
                      params: { id },
                      payload: { status: input.action.status },
                    })
                  : client.issues.setLabel({
                      params: { id },
                      payload: { label: input.action.label },
                    });

              return change.pipe(
                asDefects,
                Effect.tapDefect((defect) =>
                  Effect.sync(() => {
                    unanswered = Exit.die(defect);
                  }),
                ),
                Effect.exit,
              );
            }),
          { concurrency: 4 },
        );

        yield* refreshAfter(exits, issuesKey);

        return exits;
      }),
    ),
);

/**
 * Delete issues for good, then refresh everything showing them. Each one's
 * outcome comes back in order, so one failing doesn't stop the rest.
 */
export const removeIssues = TriageApi.runtime
  .fn(
    (input: {
      readonly ids: ReadonlyArray<string>;
      readonly onDone: () => void;
    }) =>
      TriageApi.use((client) =>
        Effect.forEach(
          input.ids,
          (id) =>
            client.issues.remove({ params: { id } }).pipe(
              asDefects,
              Effect.exit,
              Effect.tap(() => Effect.sync(input.onDone)),
            ),
          { concurrency: 4 },
        ),
      ).pipe(Effect.tap((exits) => refreshAfter(exits, issuesKey))),
  )
  .pipe(Atom.keepAlive);

/** Delete one of an issue's events, or without `eventId` all from a host. */
export const removeEvents = TriageApi.runtime
  .fn(
    (input: {
      readonly id: string;
      readonly host: string;
      readonly eventId?: string;
    }) =>
      TriageApi.use((client) =>
        Effect.gen(function* () {
          const { id, host, eventId } = input;

          return eventId === undefined
            ? yield* client.issues.removeHostEvents({ params: { id, host } })
            : yield* client.issues.removeEvent({
                params: { id, host, eventId },
              });
        }),
      ).pipe(asDefects, thenRefresh(issuesKey)),
  )
  .pipe(Atom.keepAlive);

/** How many issues the command menu finds, the latest seen first. */
const searchSize = 500;

/** The latest issues in every state, for the command menu to find. */
export const searchIssues = TriageApi.query("issues", "list", {
  query: { limit: searchSize, sort: "lastSeen", order: "desc" },
  reactivityKeys: issuesKey,
});

export const hosts = TriageApi.query("hosts", "list", {
  reactivityKeys: issuesKey,
});

/** What the server collects itself, such as Home Assistant Core's errors. */
export const collection = TriageApi.query("hosts", "collection", {
  reactivityKeys: issuesKey,
});

/**
 * A query that keeps its previous data when a background refresh fails, so a
 * refresh after an uncertain mutation never replaces the page with an error.
 */
const safeQuery = <A, E>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
): Atom.Atom<AsyncResult.AsyncResult<A, E>> =>
  Atom.make((get) => {
    const result = get(atom);

    if (
      AsyncResult.isFailure(result) &&
      Option.isSome(result.previousSuccess)
    ) {
      return AsyncResult.success(result.previousSuccess.value.value, {
        waiting: result.waiting,
      });
    }

    return result;
  });

export const issue = Atom.family((id: string) =>
  safeQuery(
    TriageApi.query("issues", "get", {
      params: { id },
      reactivityKeys: issuesKey,
    }),
  ),
);

/** How many events each page of an issue's events fetches. */
const eventPageSize = 20;

/**
 * An issue's events, newest first, a page at a time. Writing to it fetches the
 * next page.
 */
export const issueEvents = Atom.family((id: string) =>
  TriageApi.runtime.pull(() =>
    Stream.paginate(0, (offset) =>
      TriageApi.use((client) =>
        client.issues.events({
          params: { id },
          query: { limit: eventPageSize, offset },
        }),
      ).pipe(
        asDefects,
        Effect.map(({ events, total }) => {
          const next = offset + events.length;

          return [
            events,
            events.length === 0 || next >= total
              ? Option.none()
              : Option.some(next),
          ] as const;
        }),
      ),
    ),
  ),
);

const mutation = <I, A, E>(
  keys: ReadonlyArray<string>,
  run: (
    client: HttpApiClient.ForApi<typeof Api.Api>,
    input: I,
  ) => Effect.Effect<
    A,
    E | HttpClientError.HttpClientError | Schema.SchemaError
  >,
) =>
  TriageApi.runtime.fn((input: I) =>
    TriageApi.use((client) => run(client, input)).pipe(
      asDefects,
      thenRefresh(keys),
    ),
  );

export const setStatus = mutation(
  issuesKey,
  (
    client,
    input: {
      readonly params: { readonly id: string };
      readonly payload: {
        readonly status: Issue.Status;
        readonly note?: string;
      };
    },
  ) => client.issues.setStatus(input),
);

export const addNote = mutation(
  issuesKey,
  (
    client,
    input: {
      readonly params: { readonly id: string };
      readonly payload: { readonly text: string };
    },
  ) => client.issues.addNote(input),
);

export const setLabel = mutation(
  issuesKey,
  (
    client,
    input: {
      readonly params: { readonly id: string };
      readonly payload: { readonly label: Api.Label };
    },
  ) => client.issues.setLabel(input),
);

/**
 * The values behind redaction tokens, such as `<ip:71d0a3c2e94b>`, that the
 * server has shown so far, by token. Only filled through Home Assistant,
 * where the server captured them on the same machine.
 */
export const tokenValues = Atom.make<ReadonlyMap<string, Api.Redaction>>(
  new Map(),
).pipe(Atom.keepAlive);

/** Ask the server for the values behind tokens, adding them to `tokenValues`. */
export const resolveTokens = TriageApi.runtime
  .fn(
    Effect.fnUntraced(function* (tokens: ReadonlyArray<string>, get) {
      const found = yield* TriageApi.use((client) =>
        client.redactions.resolve({ payload: { tokens } }),
      ).pipe(asDefects);

      if (found.length === 0) {
        return;
      }

      const next = new Map(get(tokenValues));

      for (const redaction of found) {
        next.set(redaction.token, redaction);
      }

      get.set(tokenValues, next);
    }),
  )
  .pipe(Atom.keepAlive);

export const mergeIssues = mutation(
  issuesKey,
  (
    client,
    input: { readonly payload: { readonly ids: ReadonlyArray<string> } },
  ) => client.issues.merge(input),
);

export const unmergeIssue = mutation(
  issuesKey,
  (
    client,
    input: {
      readonly params: { readonly id: string };
      readonly payload: { readonly fingerprint: string };
    },
  ) => client.issues.unmerge(input),
);

export const dismissMergeSuggestion = mutation(
  issuesKey,
  (
    client,
    input: {
      readonly params: { readonly id: string; readonly otherId: string };
    },
  ) => client.issues.dismissMergeSuggestion(input),
);

export const restoreMergeSuggestion = mutation(
  issuesKey,
  (
    client,
    input: {
      readonly params: { readonly id: string; readonly otherId: string };
    },
  ) => client.issues.restoreMergeSuggestion(input),
);

const backupsKey = ["backups"];

/** Refreshes an issue's paged events only when the server can answer. */
export const refreshIssueEventsIfReachable = TriageApi.runtime.fn(
  (id: string) =>
    Effect.gen(function* () {
      if (yield* serverReachable) {
        registry.refresh(issueEvents(id));
      }
    }),
);

const backupsQuery = TriageApi.query("backups", "list", {
  reactivityKeys: backupsKey,
});

/** The backups kept on the server, newest first. */
export const backups = safeQuery(backupsQuery);

export const refreshBackups = () => registry.refresh(backupsQuery);

/** Make a backup on the server, then list it. */
export const createBackup = TriageApi.runtime.fn(() =>
  TriageApi.use((client) => client.backups.create()).pipe(
    asDefects,
    thenRefresh(backupsKey),
  ),
);

/** Remove a kept backup, then list the rest. */
export const removeBackup = TriageApi.runtime.fn((name: string) =>
  TriageApi.use((client) => client.backups.remove({ params: { name } })).pipe(
    asDefects,
    thenRefresh(backupsKey),
  ),
);

/** A one-time path that downloads a kept backup without a token. */
export const backupLink = TriageApi.runtime.fn((name: string) =>
  TriageApi.use((client) => client.backups.link({ params: { name } })).pipe(
    asDefects,
  ),
);

/** Restore a kept backup; the server restarts once it's checked it. */
export const restoreBackup = TriageApi.runtime.fn((name: string) =>
  TriageApi.use((client) => client.backups.restore({ params: { name } })).pipe(
    asDefects,
  ),
);

export type Route = Data.TaggedEnum<{
  Issues: {};
  Issue: { readonly id: string };
  Backups: {};
}>;

export const Route = Data.taggedEnum<Route>();

/**
 * Where the UI lives, from the page's `<base>`: `/`, or Home Assistant's
 * ingress path. Every route is relative to it.
 */
const basePath = new URL(document.baseURI).pathname;

const issuePattern = new URLPattern({ pathname: "/issues/:id" });

const parseRoute = (): Route => {
  const path = env.currentPage();

  if (path === "/backups") {
    return Route.Backups();
  }

  const id = issuePattern.exec({ pathname: path })?.pathname.groups["id"];

  return id === undefined
    ? Route.Issues()
    : Route.Issue({ id: decodeURIComponent(id) });
};

/** The link within the UI that a click lands on, if any. */
const appLink = (event: MouseEvent) => {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return undefined;
  }

  const link = event
    .composedPath()
    .find((target) => target instanceof HTMLAnchorElement);

  if (
    link === undefined ||
    link.target !== "" ||
    link.hasAttribute("download") ||
    link.origin !== location.origin ||
    !link.pathname.startsWith(basePath)
  ) {
    return undefined;
  }

  return link;
};

/**
 * Shows a page of the UI, as following one of its links would. `replace`
 * leaves no way back to the current one, such as a deleted issue.
 */
export const navigate = (
  href: string,
  options?: { readonly replace?: boolean },
) => {
  const url = new URL(href, document.baseURI).href;

  if (options?.replace === true) {
    history.replaceState(null, "", url);
  } else if (url !== location.href) {
    history.pushState(null, "", url);
  }

  window.scrollTo(0, 0);
  window.dispatchEvent(new PopStateEvent("popstate"));
};

/**
 * The page to show, from the URL's path. Links within the UI change the path
 * without reloading, and the back and forward buttons follow it.
 */
export const route = Atom.readable((get) => {
  const update = () => get.setSelf(parseRoute());

  const onClick = (event: MouseEvent) => {
    const link = appLink(event);

    if (link === undefined) {
      return;
    }

    event.preventDefault();

    if (link.href !== location.href) {
      navigate(link.href);
    }
  };

  window.addEventListener("popstate", update);
  document.addEventListener("click", onClick);
  get.addFinalizer(() => {
    window.removeEventListener("popstate", update);
    document.removeEventListener("click", onClick);
  });

  return parseRoute();
});

/** Links resolve against the page's base, so they work under any prefix. */
export const homeHref = env.pageHref("");

export const issueHref = (id: string) =>
  env.pageHref(`issues/${encodeURIComponent(id)}`);

export const backupsHref = env.pageHref("backups");

/**
 * Restore the backup in `file`, from this device, telling `progress` how much
 * is sent. The server keeps it with its backups, checks it, then restarts.
 */
export const uploadBackup = (
  file: File,
  progress: (sent: number) => void,
): Promise<void> =>
  new Promise((resolve, reject) => {
    // Not fetch, which can't tell how much of a large file is sent
    const request = new XMLHttpRequest();
    const signedIn = registry.get(token);

    request.open("POST", new URL("api/backups/restore", document.baseURI));
    request.setRequestHeader("content-type", "application/octet-stream");

    for (const [name, value] of Object.entries(update.headers)) {
      request.setRequestHeader(name, value);
    }

    if (signedIn !== "") {
      request.setRequestHeader("authorization", `Bearer ${signedIn}`);
    }

    request.upload.addEventListener("progress", (event) =>
      progress(event.loaded),
    );
    request.addEventListener("load", () => {
      if (request.status < 300) {
        resolve();

        return;
      }

      // Shows the Reload banner, as other requests from an old page do
      if (request.status === versionMismatchStatus) {
        update.mismatched();
        reject(new Error(t("update.message")));

        return;
      }

      if (request.status === 401) {
        reject(new Error(t("error.tokenRefused")));

        return;
      }

      if (request.status >= 500) {
        reject(new Error(`${t("error.server")} ${t("error.uncertain")}`));

        return;
      }

      reject(
        new Error(
          Option.match(decodeFailure(request.responseText), {
            onNone: () => t("error.server"),
            onSome: (failure) => failure.message,
          }),
        ),
      );
    });
    request.addEventListener("error", () =>
      reject(new Error(`${t("error.uploadStopped")} ${t("error.uncertain")}`)),
    );
    request.send(file);
  });

const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ message: Schema.String })),
);

/**
 * Wait for the server to stop and start again after a restore, by its health,
 * then load the page again on the restored store.
 */
export const reloadWhenBack = async () => {
  const health = new URL("api/health", document.baseURI);

  // The server answers the restore before it stops, then starts again in a
  // few seconds
  await new Promise((resolve) => setTimeout(resolve, 2500));

  for (;;) {
    const up = await fetch(health, { cache: "no-store" }).then(
      (response) => response.ok,
      () => false,
    );

    if (up) {
      location.reload();

      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
};
