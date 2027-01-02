import { describe, expect, it } from "bun:test";
import { Effect, Layer, Redacted } from "effect";
import {
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { isRetryableRequest, TriageClient } from "./TriageClient.js";

const mockClient = (
  handler: (
    request: HttpClientRequest.HttpClientRequest,
    attempt: number,
  ) => Effect.Effect<
    HttpClientResponse.HttpClientResponse,
    HttpClientError.HttpClientError
  >,
) => {
  const counts = new Map<string, number>();

  const client = HttpClient.make((request) => {
    const key = `${request.method} ${new URL(request.url).pathname}`;
    const attempt = (counts.get(key) ?? 0) + 1;

    counts.set(key, attempt);

    return handler(request, attempt);
  });

  return {
    counts,
    layer: Layer.succeed(HttpClient.HttpClient, client),
  };
};

const jsonResponse = (
  request: HttpClientRequest.HttpClientRequest,
  body: string,
  status = 200,
) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(body, {
      status,
      headers: { "content-type": "application/json" },
    }),
  );

const transportFailure = (request: HttpClientRequest.HttpClientRequest) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request,
        cause: new Error("connection reset"),
      }),
    }),
  );

describe("isRetryableRequest", () => {
  it("allows reads and idempotent writes, and blocks non-idempotent mutations", () => {
    const check = (method: "GET" | "POST" | "PUT" | "DELETE", path: string) =>
      isRetryableRequest(
        HttpClientRequest.make(method)(`https://triage.example${path}`),
      );

    // Reads
    expect(check("GET", "/api/issues")).toBe(true);
    expect(check("GET", "/api/backups")).toBe(true);
    expect(check("GET", "/prefix/api/issues/abc")).toBe(true);

    // Agent ingest and worker upserts
    expect(check("POST", "/api/events")).toBe(true);
    expect(check("POST", "/api/warnings")).toBe(true);
    expect(check("POST", "/api/redactions")).toBe(true);
    expect(check("POST", "/api/work/decisions")).toBe(true);
    expect(check("POST", "/api/work/suggestions")).toBe(true);

    // Idempotent admin endpoints
    expect(check("POST", "/api/redactions/resolve")).toBe(true);
    expect(check("PUT", "/api/issues/abc/label")).toBe(true);
    expect(check("POST", "/api/issues/abc/merge-suggestions/def/dismiss")).toBe(
      true,
    );
    expect(
      check("DELETE", "/api/issues/abc/merge-suggestions/def/dismiss"),
    ).toBe(true);

    // Non-idempotent writes must never retry
    expect(check("POST", "/api/issues/abc/notes")).toBe(false);
    expect(check("PUT", "/api/issues/abc/status")).toBe(false);
    expect(check("POST", "/api/issues/merge")).toBe(false);
    expect(check("POST", "/api/issues/abc/unmerge")).toBe(false);
    expect(check("DELETE", "/api/issues/abc")).toBe(false);
    expect(check("DELETE", "/api/issues/abc/events/h1/e1")).toBe(false);
    expect(check("DELETE", "/api/issues/abc/hosts/h1")).toBe(false);
    expect(check("POST", "/api/backups")).toBe(false);
    expect(check("POST", "/api/backups/files/a.triage-backup/link")).toBe(
      false,
    );
    expect(check("POST", "/api/backups/files/a.triage-backup/restore")).toBe(
      false,
    );
    expect(check("DELETE", "/api/backups/files/a.triage-backup")).toBe(false);
    expect(check("POST", "/api/backups/restore")).toBe(false);
    expect(check("POST", "/api/tokens/host")).toBe(false);
    expect(check("DELETE", "/api/tokens/host/box")).toBe(false);
  });
});

describe("TriageClient retry policy", () => {
  const makeLayer = (httpLayer: Layer.Layer<HttpClient.HttpClient>) =>
    TriageClient.layer({
      url: "https://triage.example",
      token: Redacted.make("secret"),
    }).pipe(Layer.provide(httpLayer));

  it("never retries addNote, setStatus, or backups.create on 500 or transport error", async () => {
    const { counts, layer } = mockClient((request) =>
      request.url.endsWith("/notes")
        ? Effect.succeed(
            jsonResponse(request, JSON.stringify({ message: "boom" }), 500),
          )
        : transportFailure(request),
    );

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* TriageClient;

        const noteExit = yield* Effect.exit(
          client.issues.addNote({
            params: { id: "iss_1" },
            payload: { text: "hello" },
          }),
        );

        const statusExit = yield* Effect.exit(
          client.issues.setStatus({
            params: { id: "iss_1" },
            payload: { status: "resolved", note: "fixed" },
          }),
        );

        const backupExit = yield* Effect.exit(client.backups.create());

        return { noteExit, statusExit, backupExit };
      }).pipe(Effect.provide(makeLayer(layer))),
    );

    expect(exit.noteExit._tag).toBe("Failure");
    expect(exit.statusExit._tag).toBe("Failure");
    expect(exit.backupExit._tag).toBe("Failure");
    expect(counts.get("POST /api/issues/iss_1/notes")).toBe(1);
    expect(counts.get("PUT /api/issues/iss_1/status")).toBe(1);
    expect(counts.get("POST /api/backups")).toBe(1);
  });

  it("still retries reads, ingest uploads, and worker decisions on transient failures", async () => {
    const { counts, layer } = mockClient((request, attempt) => {
      if (attempt === 1) {
        return Effect.succeed(
          jsonResponse(request, JSON.stringify({ message: "restart" }), 503),
        );
      }

      if (request.url.endsWith("/api/events")) {
        return Effect.succeed(
          jsonResponse(request, JSON.stringify({ added: 1 })),
        );
      }

      if (request.url.endsWith("/api/work/decisions")) {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(null, { status: 204 }),
          ),
        );
      }

      return Effect.succeed(jsonResponse(request, "[]"));
    });

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* TriageClient;

        const hosts = yield* client.hosts.list();

        const ingest = yield* client.ingest.events({
          payload: { events: [] },
        });

        yield* client.work.saveDecision({
          payload: {
            issueId: "iss_1",
            model: "m",
            issueCount: 1,
            worth: 0.9,
            severity: 2,
            cause: "application",
            answers: "{}",
          },
        });

        return { hosts, ingest };
      }).pipe(Effect.provide(makeLayer(layer))),
    );

    expect(result.hosts).toEqual([]);
    expect(result.ingest).toEqual({ added: 1 });
    expect(counts.get("GET /api/hosts")).toBe(2);
    expect(counts.get("POST /api/events")).toBe(2);
    expect(counts.get("POST /api/work/decisions")).toBe(2);
  });
});
