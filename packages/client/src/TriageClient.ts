import { Api } from "@timmo001/effect-triage";
import { Context, Effect, Layer, Redacted, Schedule } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient, HttpApiMiddleware } from "effect/http-api";

/**
 * Whether a request can be sent again after a transient error (a lost answer
 * or 5xx) without duplicating or corrupting server state.
 *
 * - Reads (`GET`, `HEAD`, `OPTIONS`) change nothing.
 * - `POST /api/events`, `/api/warnings`, `/api/redactions`: deduplicated in
 *   SQLite (`ON CONFLICT (host, id) DO NOTHING`, `ON CONFLICT (...) DO UPDATE`,
 *   `INSERT OR IGNORE`), so resending a batch keeps the exact same rows.
 * - `POST /api/work/decisions`, `/suggestions`: upsert on `(issue_id, model)`.
 * - `POST /api/redactions/resolve`: read-only lookup sent via POST for its
 *   token list body.
 * - `PUT /api/issues/:id/label`: upserts the single hand label on `issue_id`.
 * - `POST|DELETE /api/issues/:id/merge-suggestions/:otherId/dismiss`: sets or
 *   clears the dismissed state for a pair.
 *
 * Non-idempotent writes (adding a note, `PUT /api/issues/:id/status` which
 * appends a note row, creating/restoring/linking/removing backups, merging or
 * unmerging, adding/removing tokens, deleting issues or events) are never
 * retried automatically.
 */
export const isRetryableRequest = (
  request: HttpClientRequest.HttpClientRequest,
): boolean => {
  const { method } = request;

  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return true;
  }

  let pathname: string;

  try {
    pathname = new URL(request.url, "http://triage.invalid").pathname;
  } catch {
    return false;
  }

  if (method === "POST") {
    return (
      /\/api\/(events|warnings|redactions)$/.test(pathname) ||
      /\/api\/work\/(decisions|suggestions)$/.test(pathname) ||
      pathname.endsWith("/api/redactions/resolve") ||
      /\/api\/issues\/[^/]+\/merge-suggestions\/[^/]+\/dismiss$/.test(pathname)
    );
  }

  if (method === "PUT") {
    return /\/api\/issues\/[^/]+\/label$/.test(pathname);
  }

  if (method === "DELETE") {
    return /\/api\/issues\/[^/]+\/merge-suggestions\/[^/]+\/dismiss$/.test(
      pathname,
    );
  }

  return false;
};

/**
 * Retries transient failures only for requests that are safe to send again
 * ({@link isRetryableRequest}), passing non-idempotent writes straight through.
 */
export const retrySafe =
  (options: {
    readonly schedule: Schedule.Schedule<unknown>;
    readonly times: number;
  }) =>
  <E, R>(
    client: HttpClient.HttpClient.With<E, R>,
  ): HttpClient.HttpClient.With<E, R> => {
    const retrying = client.pipe(HttpClient.retryTransient(options));

    return HttpClient.makeWith<never, never, E, R>(
      (requestEffect) =>
        requestEffect.pipe(
          Effect.flatMap((request) =>
            isRetryableRequest(request)
              ? retrying.execute(request)
              : client.execute(request),
          ),
        ),
      Effect.succeed,
    );
  };

export interface TriageClientOptions {
  /** The triage server's base URL, such as `https://triage.example.com`. */
  readonly url: string;
  /**
   * A host token to upload events, an admin token to read issues, or a
   * worker token to fetch work and send back answers. Each is refused by the
   * others' endpoints.
   */
  readonly token: Redacted.Redacted;
}

/** A typed client for a triage server's HTTP API. */
export class TriageClient extends Context.Service<
  TriageClient,
  HttpApiClient.ForApi<typeof Api.Api>
>()("@timmo001/effect-triage-client/TriageClient") {
  /** A client for the given server, authenticating with a token. */
  static readonly layer = (options: TriageClientOptions) => {
    const bearer: HttpApiMiddleware.HttpApiMiddlewareClient<
      never,
      never,
      never
    > = ({ next, request }) =>
      next(HttpClientRequest.bearerToken(request, options.token));

    return Layer.effect(
      TriageClient,
      HttpApiClient.make(Api.Api, {
        transformClient: (client) =>
          client.pipe(
            HttpClient.mapRequest(
              HttpClientRequest.prependUrl(options.url.replace(/\/+$/, "")),
            ),
            retrySafe({
              schedule: Schedule.exponential("200 millis"),
              times: 3,
            }),
          ),
      }),
    ).pipe(
      Layer.provide([
        HttpApiMiddleware.layerClient(Api.HostAuthorization, bearer),
        HttpApiMiddleware.layerClient(Api.AdminAuthorization, bearer),
        HttpApiMiddleware.layerClient(Api.WorkerAuthorization, bearer),
      ]),
    );
  };
}
