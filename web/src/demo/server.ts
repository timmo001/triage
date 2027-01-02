/**
 * The triage server, faked inside the page: an HTTP client that answers from
 * the demo's data, through `Api.Api`, so requests and answers are the real
 * ones. Nothing it's asked leaves the page, and it changes nothing.
 */
import { Api } from "@timmo001/effect-triage";
import { Effect, Layer, Scope } from "effect";
import {
  HttpClient,
  HttpClientResponse,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import type { DemoData } from "./data.js";
import { arrivingKey, demoStore } from "./store.js";

export interface Options {
  /** What the data's offsets count from, in milliseconds. */
  readonly openedAt: number;
  /** The path the demo is served under, which the API's routes don't have. */
  readonly basePath: string;
  /** Why changes are refused. */
  readonly readOnly: string;
  /** Whether the demo video's new crash has happened. Left out, it never does. */
  readonly arrived?: () => boolean;
}

/** The requests that aren't a `GET` but still only read. */
export const readingPosts: ReadonlyArray<string> = ["/api/redactions/resolve"];

const unused = () => Effect.die(new Error("The demo doesn't answer this."));

const signedIn = Layer.mergeAll(
  Layer.succeed(Api.HostAuthorization, {
    bearer: (effect) =>
      Effect.provideService(effect, Api.CurrentHost, { name: "demo" }),
  }),
  Layer.succeed(Api.AdminAuthorization, {
    bearer: (effect) =>
      Effect.provideService(effect, Api.CurrentAdmin, { name: "demo" }),
  }),
  Layer.succeed(Api.WorkerAuthorization, {
    bearer: (effect) =>
      Effect.provideService(effect, Api.CurrentWorker, { name: "demo" }),
  }),
);

/** The server's limits and defaults for a page of anything. */
const page = (
  query: {
    readonly limit?: number | undefined;
    readonly offset?: number | undefined;
  },
  fallback: number,
  max: number,
) => ({
  limit: Math.min(Math.max(query.limit ?? fallback, 1), max),
  offset: Math.max(query.offset ?? 0, 0),
});

const api = (data: DemoData, { openedAt, arrived }: Options) => {
  const issues = data.issues.filter((issue) => issue.key !== arrivingKey);

  let store = demoStore({ ...data, issues }, openedAt);
  let complete = false;

  const latest = () => {
    if (!complete && arrived?.() === true) {
      complete = true;
      // Counted from now, so the crash is newer than the page
      store = demoStore(data, Date.now());
    }

    return store;
  };

  const found = <A>(id: string, value: A | undefined) =>
    value === undefined
      ? Effect.fail(new Api.IssueNotFound({ id }))
      : Effect.succeed(value);

  const groups = Layer.mergeAll(
    HttpApiBuilder.group(Api.Api, "issues", (handlers) =>
      handlers.handleAll({
        list: ({ query }) =>
          Effect.sync(() => latest().list(query, page(query, 50, 500))),
        counts: ({ query }) => Effect.sync(() => latest().counts(query)),
        get: ({ params }) =>
          Effect.suspend(() => found(params.id, latest().review(params.id))),
        events: ({ params, query }) =>
          Effect.suspend(() =>
            found(
              params.id,
              latest().events(params.id, page(query, 100, Api.maxEventPage)),
            ),
          ),
        similar: ({ params, query }) =>
          Effect.suspend(() =>
            found(
              params.id,
              latest().similar(
                params.id,
                page(query, 10, Api.maxSimilar).limit,
              ),
            ),
          ),
        setStatus: unused,
        addNote: unused,
        setLabel: unused,
        merge: unused,
        unmerge: unused,
        dismissMergeSuggestion: unused,
        restoreMergeSuggestion: unused,
        remove: unused,
        removeEvent: unused,
        removeHostEvents: unused,
      }),
    ),
    HttpApiBuilder.group(Api.Api, "hosts", (handlers) =>
      handlers.handleAll({
        list: () => Effect.sync(() => latest().hosts()),
        collection: () => Effect.succeed({}),
      }),
    ),
    HttpApiBuilder.group(Api.Api, "redactions", (handlers) =>
      handlers.handle("resolve", () => Effect.succeed([])),
    ),
    HttpApiBuilder.group(Api.Api, "backups", (handlers) =>
      handlers.handleAll({
        list: () => Effect.sync(() => latest().backups()),
        create: unused,
        file: unused,
        link: unused,
        remove: unused,
        restore: unused,
        upload: unused,
      }),
    ),
    HttpApiBuilder.group(Api.Api, "system", (handlers) =>
      handlers.handleAll({
        health: () => Effect.void,
        translations: () => Effect.succeed(data.translations),
      }),
    ),
    // The UI never calls these, but every group needs handlers.
    HttpApiBuilder.group(Api.Api, "ingest", (handlers) =>
      handlers.handleAll({
        events: unused,
        warnings: unused,
        redactions: unused,
      }),
    ),
    HttpApiBuilder.group(Api.Api, "work", (handlers) =>
      handlers.handleAll({
        toDecide: unused,
        saveDecision: unused,
        toSuggest: unused,
        issue: unused,
        saveSuggestion: unused,
      }),
    ),
    HttpApiBuilder.group(Api.Api, "tokens", (handlers) =>
      handlers.handleAll({ list: unused, add: unused, remove: unused }),
    ),
    HttpApiBuilder.group(Api.Api, "decisions", (handlers) =>
      handlers.handle("agreement", unused),
    ),
    HttpApiBuilder.group(Api.Api, "backupDownloads", (handlers) =>
      handlers.handle("download", unused),
    ),
  );

  return HttpApiBuilder.layer(Api.Api).pipe(
    Layer.provide(groups),
    Layer.provide(signedIn),
    Layer.provide(HttpServer.layerServices),
  );
};

export const fakeServer = (data: DemoData, options: Options) =>
  Effect.gen(function* () {
    const handler = yield* HttpRouter.toHttpEffect(api(data, options));
    const scope = yield* Effect.scope;
    const basePath = options.basePath.replace(/\/$/, "");

    return HttpClient.make((request, url) => {
      const path = url.pathname.startsWith(`${basePath}/`)
        ? url.pathname.slice(basePath.length)
        : url.pathname;

      // Every change is refused here, before any route sees it.
      if (
        request.method !== "GET" &&
        request.method !== "HEAD" &&
        !(request.method === "POST" && readingPosts.includes(path))
      ) {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ message: options.readOnly }, { status: 403 }),
          ),
        );
      }

      const serverRequest = HttpServerRequest.fromClientRequest({
        ...request,
        url: `${url.origin}${path}`,
      });

      const requestScope = Scope.forkUnsafe(scope);

      return handler.pipe(
        Effect.map((response) =>
          HttpServerResponse.toClientResponse(response, { request }),
        ),
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          serverRequest,
        ),
        Effect.provideService(Scope.Scope, requestScope),
        Effect.orDie,
        Effect.onExit((exit) => Scope.close(requestScope, exit)),
      );
    });
  });
