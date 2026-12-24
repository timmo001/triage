import { BunHttpServer } from "@effect/platform-bun";
import { Api, Version } from "@timmo001/effect-triage";
import {
  Deferred,
  Duration,
  Effect,
  Layer,
  Option,
  Redacted,
  Stream,
} from "effect";
import {
  HttpMiddleware,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api";
import { McpServer } from "effect/ai";
import packageJson from "../../package.json" with { type: "json" };
import { CollectionStatus } from "../homeassistant/Status.js";
import { withoutContainerInfoOrWarning } from "../level.js";
import { isKind } from "../redact.js";
import {
  AllIssueTools,
  AllIssueToolsLayer,
  allMcpOptions,
  IssueTools,
  IssueToolsLayer,
  mcpOptions,
} from "../mcp/IssueTools.js";
import { Store } from "../store/Store.js";
import { agreement } from "../triage/Triager.js";
import { Work } from "../triage/Work.js";
import * as Backups from "./Backups.js";
import * as HomeAssistant from "./HomeAssistant.js";
import { IssueAdmin } from "./IssueAdmin.js";
import { Restart } from "./Restart.js";
import { Tokens } from "./Tokens.js";
import { Translations } from "./Translations.js";
import { bundleWeb } from "./webBundle.js" with { type: "macro" };

const defaultIssues = 50;

const maxIssues = 500;

const defaultEvents = 100;

const defaultSimilar = 10;

const HostAuthorizationLayer = Layer.effect(
  Api.HostAuthorization,
  Effect.gen(function* () {
    const tokens = yield* Tokens;

    return Api.HostAuthorization.of({
      bearer: Effect.fn(function* (httpEffect, { credential }) {
        const host = yield* tokens
          .authenticate("host", credential)
          .pipe(Effect.orDie, Effect.map(Option.getOrUndefined));

        if (host === undefined) {
          return yield* new Api.Unauthorized({
            message: "Missing or unknown host token",
          });
        }

        return yield* Effect.provideService(httpEffect, Api.CurrentHost, {
          name: host,
        });
      }),
    });
  }),
);

const AdminAuthorizationLayer = Layer.effect(
  Api.AdminAuthorization,
  Effect.gen(function* () {
    const tokens = yield* Tokens;

    return Api.AdminAuthorization.of({
      bearer: Effect.fn(function* (httpEffect, { credential }) {
        const admin = yield* tokens
          .authenticate("admin", credential)
          .pipe(Effect.orDie, Effect.map(Option.getOrUndefined));

        if (admin === undefined) {
          return yield* new Api.Unauthorized({
            message: "Missing or unknown admin token",
          });
        }

        return yield* Effect.provideService(httpEffect, Api.CurrentAdmin, {
          name: admin,
        });
      }),
    });
  }),
);

const WorkerAuthorizationLayer = Layer.effect(
  Api.WorkerAuthorization,
  Effect.gen(function* () {
    const tokens = yield* Tokens;

    return Api.WorkerAuthorization.of({
      bearer: Effect.fn(function* (httpEffect, { credential }) {
        const worker = yield* tokens
          .authenticate("worker", credential)
          .pipe(Effect.orDie, Effect.map(Option.getOrUndefined));

        if (worker === undefined) {
          return yield* new Api.Unauthorized({
            message: "Missing or unknown worker token",
          });
        }

        return yield* Effect.provideService(httpEffect, Api.CurrentWorker, {
          name: worker,
        });
      }),
    });
  }),
);

/** A requested number of issues, between 1 and `max`. */
const bounded = (limit: number | undefined, fallback: number, max: number) =>
  Math.min(Math.max(limit ?? fallback, 1), max);

const IngestHandlers = HttpApiBuilder.group(
  Api.Api,
  "ingest",
  Effect.fn(function* (handlers) {
    const store = yield* Store;

    return handlers
      .handle(
        "events",
        Effect.fn(function* ({ payload }) {
          const host = yield* Api.CurrentHost;

          // Checked here too, for hosts on a version that sends them all.
          const added = yield* store
            .add(
              withoutContainerInfoOrWarning(payload.events).map((event) => ({
                ...event,
                host: host.name,
              })),
            )
            .pipe(Effect.orDie);

          return { added };
        }),
      )
      .handle(
        "warnings",
        Effect.fn(function* ({ payload }) {
          const host = yield* Api.CurrentHost;

          const added = yield* store
            .addWarnings(
              payload.warnings.map((warning) => ({
                ...warning,
                host: host.name,
              })),
            )
            .pipe(Effect.orDie);

          return { added };
        }),
      )
      .handle("redactions", ({ payload }) =>
        store
          .remember(
            payload.redactions.flatMap((redaction) =>
              isKind(redaction.kind)
                ? [{ ...redaction, kind: redaction.kind }]
                : [],
            ),
          )
          .pipe(
            Effect.map((added) => ({ added })),
            Effect.orDie,
          ),
      );
  }),
);

const IssuesHandlers = HttpApiBuilder.group(
  Api.Api,
  "issues",
  Effect.fn(function* (handlers) {
    const store = yield* Store;

    return handlers.handleAll({
      list: ({ query }) =>
        store
          .issues({
            ...query,
            limit: bounded(query.limit, defaultIssues, maxIssues),
            offset: Math.max(query.offset ?? 0, 0),
          })
          .pipe(Effect.orDie),
      counts: ({ query }) => store.issueCounts(query).pipe(Effect.orDie),
      get: Effect.fn(function* ({ params }) {
        const review = yield* store
          .review(params.id, Api.latestEvents)
          .pipe(Effect.orDie);

        if (Option.isNone(review)) {
          return yield* new Api.IssueNotFound({ id: params.id });
        }

        return review.value;
      }),
      events: Effect.fn(function* ({ params, query }) {
        const page = yield* store
          .events(params.id, {
            limit: bounded(query.limit, defaultEvents, Api.maxEventPage),
            offset: Math.max(query.offset ?? 0, 0),
          })
          .pipe(Effect.orDie);

        if (Option.isNone(page)) {
          return yield* new Api.IssueNotFound({ id: params.id });
        }

        return page.value;
      }),
      similar: Effect.fn(function* ({ params, query }) {
        const similar = yield* store
          .similar(
            params.id,
            bounded(query.limit, defaultSimilar, Api.maxSimilar),
          )
          .pipe(Effect.orDie);

        if (Option.isNone(similar)) {
          return yield* new Api.IssueNotFound({ id: params.id });
        }

        return similar.value;
      }),
      setStatus: Effect.fn(function* ({ params, payload }) {
        const admin = yield* Api.CurrentAdmin;

        yield* store
          .setStatus(params.id, payload.status, {
            by: admin.name,
            note: payload.note,
          })
          .pipe(
            Effect.catchTags({
              IssueNotFound: () =>
                Effect.fail(new Api.IssueNotFound({ id: params.id })),
              StoreError: Effect.die,
            }),
          );
      }),
      addNote: Effect.fn(function* ({ params, payload }) {
        const admin = yield* Api.CurrentAdmin;

        yield* store.addNote(params.id, payload.text, admin.name).pipe(
          Effect.catchTags({
            IssueNotFound: () =>
              Effect.fail(new Api.IssueNotFound({ id: params.id })),
            StoreError: Effect.die,
          }),
        );
      }),
      setLabel: ({ params, payload }) =>
        store.label(params.id, payload.label === "worth").pipe(
          Effect.catchTags({
            IssueNotFound: () =>
              Effect.fail(new Api.IssueNotFound({ id: params.id })),
            StoreError: Effect.die,
          }),
        ),
      merge: Effect.fn(function* ({ payload }) {
        const admin = yield* Api.CurrentAdmin;

        return yield* store.merge(payload.ids, admin.name).pipe(
          Effect.catchTags({
            IssueNotFound: (error) =>
              Effect.fail(new Api.IssueNotFound({ id: error.issueId })),
            NothingToMerge: () =>
              Effect.fail(new Api.NothingToMerge({ ids: payload.ids })),
            StoreError: Effect.die,
          }),
        );
      }),
      dismissMergeSuggestion: Effect.fn(function* ({ params }) {
        const admin = yield* Api.CurrentAdmin;

        yield* store
          .dismissMergeSuggestion(params.id, params.otherId, admin.name)
          .pipe(
            Effect.catchTags({
              IssueNotFound: (error) =>
                Effect.fail(new Api.IssueNotFound({ id: error.issueId })),
              StoreError: Effect.die,
            }),
          );
      }),
      restoreMergeSuggestion: Effect.fn(function* ({ params }) {
        yield* store.restoreMergeSuggestion(params.id, params.otherId).pipe(
          Effect.catchTags({
            IssueNotFound: (error) =>
              Effect.fail(new Api.IssueNotFound({ id: error.issueId })),
            StoreError: Effect.die,
          }),
        );
      }),
      unmerge: Effect.fn(function* ({ params, payload }) {
        const admin = yield* Api.CurrentAdmin;

        const id = yield* store
          .unmerge(params.id, payload.fingerprint, admin.name)
          .pipe(
            Effect.catchTags({
              IssueNotFound: () =>
                Effect.fail(new Api.IssueNotFound({ id: params.id })),
              FingerprintNotFound: (error) =>
                Effect.fail(
                  new Api.FingerprintNotFound({
                    id: error.issueId,
                    fingerprint: error.fingerprint,
                  }),
                ),
              NothingToUnmerge: (error) =>
                Effect.fail(new Api.NothingToUnmerge({ id: error.issueId })),
              StoreError: Effect.die,
            }),
          );

        return { id };
      }),
      remove: Effect.fn(function* ({ params }) {
        const events = yield* store.deleteIssue(params.id).pipe(
          Effect.catchTags({
            IssueNotFound: () =>
              Effect.fail(new Api.IssueNotFound({ id: params.id })),
            IssueRedirected: (error) =>
              Effect.fail(
                new Api.IssueRedirected({
                  id: params.id,
                  targetId: error.targetId,
                }),
              ),
            StoreError: Effect.die,
          }),
        );

        return { id: params.id, events };
      }),
      removeEvent: ({ params }) =>
        store.deleteEvent(params.id, params.host, params.eventId).pipe(
          Effect.catchTags({
            IssueNotFound: () =>
              Effect.fail(new Api.IssueNotFound({ id: params.id })),
            IssueRedirected: (error) =>
              Effect.fail(
                new Api.IssueRedirected({
                  id: params.id,
                  targetId: error.targetId,
                }),
              ),
            EventNotFound: () => Effect.fail(new Api.EventNotFound(params)),
            StoreError: Effect.die,
          }),
        ),
      removeHostEvents: ({ params }) =>
        store.deleteHostEvents(params.id, params.host).pipe(
          Effect.catchTags({
            IssueNotFound: () =>
              Effect.fail(new Api.IssueNotFound({ id: params.id })),
            IssueRedirected: (error) =>
              Effect.fail(
                new Api.IssueRedirected({
                  id: params.id,
                  targetId: error.targetId,
                }),
              ),
            HostEventsNotFound: () =>
              Effect.fail(new Api.HostEventsNotFound(params)),
            StoreError: Effect.die,
          }),
        ),
    });
  }),
);

const WorkHandlers = HttpApiBuilder.group(
  Api.Api,
  "work",
  Effect.fn(function* (handlers) {
    const work = yield* Work;
    const store = yield* Store;

    return handlers.handleAll({
      toDecide: ({ query }) =>
        work
          .toDecide(query.model, bounded(query.limit, Api.maxWork, Api.maxWork))
          .pipe(Effect.orDie),
      saveDecision: Effect.fn(function* ({ payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* store.saveDecision(payload, worker.name).pipe(Effect.orDie);
      }),
      toSuggest: ({ query }) =>
        work
          .toSuggest({
            model: query.model,
            decisionModel: query.decisionModel,
            worth: query.worth,
            limit: bounded(query.limit, Api.maxWork, Api.maxWork),
          })
          .pipe(Effect.orDie),
      issue: Effect.fn(function* ({ params }) {
        const detail = yield* work.issue(params.id).pipe(Effect.orDie);

        if (Option.isNone(detail)) {
          return yield* new Api.IssueNotFound({ id: params.id });
        }

        return detail.value;
      }),
      saveSuggestion: Effect.fn(function* ({ payload }) {
        const worker = yield* Api.CurrentWorker;

        yield* store.saveSuggestion(payload, worker.name).pipe(Effect.orDie);
      }),
    });
  }),
);

const DecisionsHandlers = HttpApiBuilder.group(
  Api.Api,
  "decisions",
  Effect.fn(function* (handlers) {
    const store = yield* Store;

    return handlers.handle("agreement", () =>
      store.labelledDecisions.pipe(Effect.map(agreement), Effect.orDie),
    );
  }),
);

const HostsHandlers = HttpApiBuilder.group(
  Api.Api,
  "hosts",
  Effect.fn(function* (handlers) {
    const store = yield* Store;
    const collectionStatus = yield* CollectionStatus;

    return handlers.handleAll({
      list: () => store.hosts.pipe(Effect.orDie),
      collection: () =>
        collectionStatus.get.pipe(
          Effect.map(
            Option.match({
              onNone: () => ({}),
              onSome: (homeAssistant) => ({ homeAssistant }),
            }),
          ),
        ),
    });
  }),
);

const TokensHandlers = HttpApiBuilder.group(
  Api.Api,
  "tokens",
  Effect.fn(function* (handlers) {
    const tokens = yield* Tokens;

    return handlers.handleAll({
      list: ({ params }) => tokens.list(params.scope).pipe(Effect.orDie),
      add: ({ params, payload }) =>
        tokens.issue(params.scope, payload.name).pipe(
          Effect.map((token) => ({ token: Redacted.value(token) })),
          Effect.catchTag("StoreError", Effect.die),
        ),
      remove: ({ params }) =>
        tokens
          .revoke(params.scope, params.name)
          .pipe(Effect.catchTag("StoreError", Effect.die)),
    });
  }),
);

/** A backup as a file to save, under its own name. */
const asFile = (download: Backups.Download) =>
  HttpApiSchema.withHeaders({
    // Headers are already sent by the time anything fails, so a failure ends
    // the download early and is only logged
    body: download.data.pipe(
      Stream.tapError((error) =>
        Effect.logWarning(
          `The download of ${download.name} stopped: ${error.message}`,
        ),
      ),
    ),
    headers: {
      "content-disposition": `attachment; filename="${download.name}"`,
    },
  });

const BackupsHandlers = HttpApiBuilder.group(
  Api.Api,
  "backups",
  Effect.fn(function* (handlers) {
    const backups = yield* Backups.Backups;

    return handlers.handleAll({
      list: () => backups.list,
      create: () => backups.create,
      file: ({ params }) => backups.file(params.name).pipe(Effect.map(asFile)),
      link: ({ params }) =>
        backups
          .link(params.name)
          .pipe(
            Effect.map((code) => ({ path: `api/backups/download/${code}` })),
          ),
      remove: ({ params }) => backups.remove(params.name),
      restore: ({ params }) => backups.restore(params.name),
      upload: ({ payload }) => backups.upload(payload),
    });
  }),
);

const BackupDownloadsHandlers = HttpApiBuilder.group(
  Api.Api,
  "backupDownloads",
  Effect.fn(function* (handlers) {
    const backups = yield* Backups.Backups;

    return handlers.handle("download", ({ params }) =>
      backups.download(params.code).pipe(Effect.map(asFile)),
    );
  }),
);

const SystemHandlers = HttpApiBuilder.group(Api.Api, "system", (handlers) =>
  Effect.gen(function* () {
    const translations = yield* Translations;

    return handlers.handleAll({
      health: () => HttpMiddleware.withLoggerDisabled(Effect.void),
      translations: () => Effect.succeed(translations),
    });
  }),
);

/**
 * Looks up the values behind redaction tokens only when `resolve` is set, for
 * the web UI through Home Assistant, where someone signed in is looking. On
 * any other port it answers with nothing, so an admin token alone, as an agent
 * has, can't read them.
 */
const RedactionsHandlers = (resolve: boolean) =>
  HttpApiBuilder.group(
    Api.Api,
    "redactions",
    Effect.fn(function* (handlers) {
      const store = yield* Store;

      return handlers.handle("resolve", ({ payload }) =>
        resolve
          ? store.resolve(payload.tokens).pipe(Effect.orDie)
          : Effect.succeed([]),
      );
    }),
  );

/** The paths open to any version, so a page can always load its text. */
const anyVersion = new Set(["/api/health", "/api/translations"]);

/**
 * Refuses a web UI call from another version than the server's, such as a
 * page the browser kept from before the server was updated, so it reloads onto
 * the new one. Only a client that says its version is held to it: hosts,
 * agents and the event streams don't send one.
 */
const VersionGuard = HttpRouter.middleware(
  Effect.succeed((httpEffect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const client = request.headers[Version.header];

      if (
        client === undefined ||
        client === packageJson.version ||
        anyVersion.has(new URL(request.url, "http://triage").pathname)
      ) {
        return yield* httpEffect;
      }

      return HttpServerResponse.jsonUnsafe(
        {
          message: `This page is triage ${client} and the server runs ${packageJson.version}. Reload to use the new version.`,
          server: packageJson.version,
          client,
        },
        { status: 426 },
      );
    }),
  ),
).layer;

const apiRoutes = (
  adminAuthorization: Layer.Layer<Api.AdminAuthorization, never, Tokens>,
  options: { readonly resolveTokens: boolean },
) =>
  HttpApiBuilder.layer(Api.Api, {
    openapiPath: "/api/openapi.json",
  }).pipe(
    Layer.provide([
      IngestHandlers,
      IssuesHandlers,
      HostsHandlers,
      WorkHandlers,
      DecisionsHandlers,
      TokensHandlers,
      RedactionsHandlers(options.resolveTokens),
      BackupsHandlers,
      BackupDownloadsHandlers,
      SystemHandlers,
    ]),
    Layer.provide([
      HostAuthorizationLayer,
      adminAuthorization,
      WorkerAuthorizationLayer,
    ]),
    Layer.provide(VersionGuard),
  );

/**
 * The triage API's routes, needing a `Store`, `Tokens`, `Translations`,
 * `CollectionStatus`, `Backups` and the local `Work`.
 */
export const routes = apiRoutes(AdminAuthorizationLayer, {
  resolveTokens: false,
});

/**
 * Admin access for Home Assistant ingress, where Home Assistant has already
 * signed the user in. Only safe behind `ingressGuard`.
 */
const IngressAdminAuthorizationLayer = Layer.succeed(
  Api.AdminAuthorization,
  Api.AdminAuthorization.of({
    bearer: (httpEffect) =>
      Effect.provideService(httpEffect, Api.CurrentAdmin, {
        name: "home-assistant",
      }),
  }),
);

const mcpPath = "/mcp";

/** An MCP server at `/mcp`, reading this server's issues. */
const mcpServer = <A, E, R>(
  tools: Layer.Layer<A, E, R>,
  options: typeof mcpOptions | typeof allMcpOptions,
) =>
  tools.pipe(
    Layer.provide(IssueAdmin.layerLocal({ by: "mcp" })),
    Layer.provide(McpServer.layerHttp({ ...options, path: mcpPath })),
  );

/** With the delete tools, for the port that takes an admin token. */
const mcpRoutes = mcpServer(
  McpServer.toolkit(AllIssueTools).pipe(Layer.provide(AllIssueToolsLayer)),
  allMcpOptions,
);

/** Without them for Assist on the ingress port, which nothing makes ask. */
const ingressMcpRoutes = mcpServer(
  McpServer.toolkit(IssueTools).pipe(Layer.provide(IssueToolsLayer)),
  mcpOptions,
);

/** Refuses MCP requests without an admin token. */
const McpAdminAuthorization = HttpRouter.middleware(
  Effect.gen(function* () {
    const tokens = yield* Tokens;

    return (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;

        const bearer = /^Bearer (.+)$/i.exec(
          request.headers["authorization"] ?? "",
        )?.[1];

        const admin =
          bearer === undefined
            ? Option.none()
            : yield* tokens
                .authenticate("admin", Redacted.make(bearer))
                .pipe(Effect.orDie);

        return Option.isNone(admin)
          ? HttpServerResponse.empty({ status: 401 })
          : yield* httpEffect;
      });
  }),
).layer;

/**
 * Lets the Supervisor reach everything on the ingress port, and Home Assistant
 * Core reach only `/mcp`, so Assist can use triage's tools.
 */
const ingressGuard =
  (options: { readonly supervisor: string; readonly core: string }) =>
  <E, R>(
    httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
      const from = (address: string) =>
        Option.exists(
          request.remoteAddress,
          (remote) => remote === address || remote === `::ffff:${address}`,
        );

      const mcp = new URL(request.url, "http://triage").pathname === mcpPath;

      if (from(options.supervisor) || (mcp && from(options.core))) {
        return httpEffect;
      }

      return (
        mcp
          ? Effect.logWarning(
              `Refused MCP from ${Option.getOrElse(request.remoteAddress, () => "an unknown address")}`,
            )
          : Effect.void
      ).pipe(Effect.as(HttpServerResponse.empty({ status: 403 })));
    });

const contentTypes = new Map([
  ["html", "text/html; charset=utf-8"],
  ["js", "text/javascript; charset=utf-8"],
  ["css", "text/css; charset=utf-8"],
  ["svg", "image/svg+xml"],
  ["png", "image/png"],
  ["webmanifest", "application/manifest+json"],
]);

const { "index.html": indexWeb, ...assets } = bundleWeb();

const indexHtml = indexWeb?.body ?? "";

/** Assets at least this big are also kept gzipped, for browsers that take it. */
const compressFrom = 1024;

const hashedHeaders = {
  "cache-control": "public, max-age=31536000, immutable",
  vary: "accept-encoding",
};

/** For the files that keep their names, which the browser must recheck. */
const unhashedHeaders = {
  "cache-control": "no-cache",
  vary: "accept-encoding",
};

/** A file whose name carries a content hash, such as `index-r20khhep.js`. */
const isHashed = (name: string) => /-[a-z0-9]{8}\.\w+$/.test(name);

/**
 * The web UI's assets, built into the binary. Those with a content hash in
 * their name never change. The service worker, manifest and icons keep their
 * names, so they're rechecked. The bigger ones are compressed once here, so the
 * page's script, a few hundred kilobytes, isn't sent whole on every load.
 */
const webFiles = new Map(
  Object.entries(assets).map(([name, file]) => {
    const contentType = contentTypes.get(name.split(".").pop() ?? "");
    const headers = isHashed(name) ? hashedHeaders : unhashedHeaders;

    const bytes = file.base64
      ? Buffer.from(file.body, "base64")
      : new TextEncoder().encode(file.body);

    const plain = HttpServerResponse.uint8Array(bytes, {
      contentType,
      headers,
    });

    return [
      name,
      {
        plain,
        gzipped:
          file.base64 || bytes.length < compressFrom
            ? plain
            : HttpServerResponse.uint8Array(Bun.gzipSync(bytes), {
                contentType,
                headers: { ...headers, "content-encoding": "gzip" },
              }),
      },
    ];
  }),
);

const acceptsGzip = (request: HttpServerRequest.HttpServerRequest) =>
  /(?:^|,)\s*gzip\s*(?:;|,|$)/.test(request.headers["accept-encoding"] ?? "");

const notFound = HttpServerResponse.empty({ status: 404 });

/**
 * The page, with its base set to `base` so links and assets resolve under it.
 * Under ingress, `data-hide-sidebar` tells it whether to hide Home Assistant's
 * sidebar.
 */
const page = (base: string, hideSidebar?: boolean) =>
  HttpServerResponse.text(
    (hideSidebar === undefined
      ? indexHtml
      : indexHtml.replace("<html ", `<html data-hide-sidebar="${hideSidebar}" `)
    ).replace('<base href="/"', `<base href="${base}"`),
    {
      contentType: contentTypes.get("html"),
      headers: { "cache-control": "no-cache" },
    },
  );

const rootPage = page("/");

/** Home Assistant's ingress prefix, such as `/api/hassio_ingress/<token>`. */
const ingressPath = /^\/api\/hassio_ingress\/[\w-]+$/;

/**
 * The web UI. Asset files are served as they are, and every other path outside
 * the API gets the page, which routes in the browser. Under ingress the page's
 * base is the path Home Assistant serves it from.
 */
const web = (
  options:
    | { readonly ingress: false }
    | { readonly ingress: true; readonly hideSidebar: boolean },
) =>
  HttpRouter.add("GET", "/*", (request) => {
    const path = new URL(request.url, "http://triage").pathname.slice(1);
    const file = webFiles.get(path);

    if (file !== undefined) {
      return Effect.succeed(acceptsGzip(request) ? file.gzipped : file.plain);
    }

    if (
      path === "api" ||
      path.startsWith("api/") ||
      path === mcpPath.slice(1) ||
      (path.includes(".") && path !== "index.html")
    ) {
      return Effect.succeed(notFound);
    }

    const prefix = request.headers["x-ingress-path"];

    return Effect.succeed(
      options.ingress && prefix !== undefined && ingressPath.test(prefix)
        ? page(`${prefix}/`, options.hideSidebar)
        : rootPage,
    );
  });

export interface ServeOptions {
  readonly hostname: string;
  readonly port: number;
  /**
   * Trust `X-Forwarded-Host` and `X-Forwarded-For` from a reverse proxy in
   * front of the server. Only set this when the proxy is the sole way in, as
   * clients can otherwise send these headers themselves.
   */
  readonly trustProxy: boolean;
  /**
   * A second port for Home Assistant ingress, which only answers `ingressFrom`
   * and treats every request as an admin's, since Home Assistant has already
   * signed the user in.
   */
  readonly ingressPort: Option.Option<number>;
  /** The address ingress requests come from: the Supervisor's. */
  readonly ingressFrom: string;
  /**
   * The address Home Assistant Core reaches the ingress port from, which may
   * use `/mcp` there.
   */
  readonly ingressMcpFrom: string;
  /**
   * Hide Home Assistant's sidebar and header around the web UI under ingress,
   * with a button in the UI's header to show the sidebar.
   */
  readonly hideSidebar: boolean;
  /** The web UI's language, one of the bundled translations. */
  readonly language: string;
}

/**
 * How long a stop waits for open requests, such as the web UI's event streams,
 * before closing them, so a restart after a restore doesn't hang on them.
 */
const gracefulShutdownTimeout = Duration.seconds(3);

/**
 * The largest request the server takes: a backup's upload can be as big as the
 * store, more than Bun's default of 128 MB.
 */
const maxRequestBodySize = 2 ** 40;

/**
 * Serve the triage API over plain HTTP. For HTTPS, put it behind a reverse
 * proxy or Cloudflare, which handle TLS. A restore needs a `Restart`, which
 * `run` gives it.
 */
export const layer = (options: ServeOptions) =>
  Layer.mergeAll(
    HttpRouter.serve(
      Layer.mergeAll(
        routes,
        mcpRoutes.pipe(Layer.provide(McpAdminAuthorization)),
        web({ ingress: false }),
      ),
      // The proxy is the only way in, so every peer is one
      options.trustProxy
        ? {
            middleware: HttpMiddleware.xForwardedHeaders({
              trustedProxies: () => true,
            }),
          }
        : {},
    ).pipe(
      Layer.provide(
        BunHttpServer.layer({
          hostname: options.hostname,
          port: options.port,
          gracefulShutdownTimeout,
          maxRequestBodySize,
        }),
      ),
    ),
    Option.match(options.ingressPort, {
      onNone: () => Layer.empty,
      onSome: (port) =>
        Layer.merge(
          HttpRouter.serve(
            Layer.mergeAll(
              apiRoutes(IngressAdminAuthorizationLayer, {
                resolveTokens: true,
              }),
              ingressMcpRoutes,
              web({ ingress: true, hideSidebar: options.hideSidebar }),
            ),
            {
              middleware: ingressGuard({
                supervisor: options.ingressFrom,
                core: options.ingressMcpFrom,
              }),
            },
          ).pipe(
            Layer.provide(
              BunHttpServer.layer({
                hostname: options.hostname,
                port,
                gracefulShutdownTimeout,
                maxRequestBodySize,
              }),
            ),
          ),
          HomeAssistant.layerDiscovery({ port, path: mcpPath }),
        ),
    }),
  ).pipe(
    Layer.provide([
      Translations.layer(options.language),
      Backups.Backups.layer,
    ]),
  );

/**
 * Run `app`, the server and everything beside it, until it's stopped, putting
 * a staged restore in place before each start. Asked to restart, such as by a
 * restore, it stops everything, closing the store, and starts it again in this
 * process. `app` must open the store itself, so each start opens it anew.
 */
export const run = <E, R>(app: Layer.Layer<never, E, R>) =>
  Effect.gen(function* () {
    while (true) {
      yield* Backups.applyPending;

      const restarting = yield* Deferred.make<void>();

      const restart = Layer.succeed(
        Restart,
        Restart.of({
          request: Deferred.succeed(restarting, undefined).pipe(Effect.asVoid),
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          // A memo map of its own, so nothing built before is reused
          yield* Layer.buildWithMemoMap(
            app.pipe(Layer.provide(restart)),
            yield* Layer.makeMemoMap,
            yield* Effect.scope,
          );
          yield* Deferred.await(restarting);
          // So the request that asked gets its answer first
          yield* Effect.sleep(Duration.seconds(1));
          yield* Effect.logInfo("Restarting the server");
        }),
      );
    }
  });
