import { describe, expect, test } from "bun:test";
import path from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Api, Version } from "@timmo001/effect-triage";
import { Effect, FileSystem, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { buildDemo, demoData } from "../web/build-demo.ts";
import { marker } from "../web/src/demo/data.ts";
import { fakeServer, readingPosts } from "../web/src/demo/server.ts";
import { arrivingKey } from "../web/src/demo/store.ts";

const root = path.join(import.meta.dir, "..");

const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) =>
  effect.pipe(Effect.provide(BunServices.layer), Effect.runPromise);

/** Every file a build wrote, as text. */
const contents = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const texts: Array<string> = [];

  for (const file of yield* fs.readDirectory(dir, { recursive: true })) {
    const entry = path.join(dir, file);

    if ((yield* fs.stat(entry)).type === "File") {
      texts.push(yield* fs.readFileString(entry));
    }
  }

  return texts.join("\n");
});

/** A fake server, asked the way the web UI asks it. */
const server = Effect.gen(function* () {
  const client = yield* fakeServer(yield* demoData, {
    openedAt: Date.now(),
    basePath: "/embeds/demo/",
    readOnly: "read only",
  });

  return client.pipe(
    HttpClient.mapRequest(HttpClientRequest.setHeader(Version.header, "0.0.0")),
  );
});

const url = (pathname: string) => `http://demo.test/embeds/demo${pathname}`;

describe("the demo", () => {
  test(
    "its data decodes and is the same on every build",
    () =>
      Effect.gen(function* () {
        const data = yield* demoData;

        expect(yield* demoData).toEqual(data);

        const client = yield* server;

        /** Reads a route and decodes the answer as the web UI would. */
        const read = Effect.fnUntraced(function* <A>(
          route: string,
          schema: Schema.Codec<A, unknown>,
        ) {
          const response = yield* client.get(url(route));

          expect(response.status).toBe(200);

          return yield* Schema.decodeUnknownEffect(schema)(
            yield* response.json,
          );
        });

        const issues = yield* read(
          "/api/issues/?limit=500",
          Schema.Array(Api.IssueSummary),
        );

        // All but the crash only the demo video asks for
        expect(issues.map((issue) => issue.id).toSorted()).toEqual(
          data.issues
            .filter((issue) => issue.key !== arrivingKey)
            .map((issue) => issue.id)
            .toSorted(),
        );
        expect(new Set(issues.map((issue) => issue.id)).size).toBe(
          issues.length,
        );

        for (const { id } of issues) {
          yield* read(`/api/issues/${id}`, Api.IssueReview);
          yield* read(`/api/issues/${id}/events`, Api.IssueEvents);
          yield* read(
            `/api/issues/${id}/similar`,
            Schema.Array(Api.SimilarIssue),
          );
        }

        yield* read("/api/issues/counts", Api.IssueCounts);
        yield* read("/api/hosts/", Schema.Array(Api.HostSummary));
        yield* read("/api/backups/", Schema.Array(Api.BackupFile));
        yield* read("/api/translations", Api.Translations);
      }).pipe(Effect.scoped, run),
    // Reads every issue, which outlasts the default when other checks run
    30_000,
  );

  test("refuses every write in the API", () =>
    Effect.gen(function* () {
      const writes = Object.values(Api.Api.groups)
        .flatMap((group) => Object.values(group.endpoints))
        .filter(
          (endpoint) =>
            endpoint.method !== "GET" &&
            !(
              endpoint.method === "POST" && readingPosts.includes(endpoint.path)
            ),
        );

      expect(readingPosts).toEqual(["/api/redactions/resolve"]);
      expect(writes.length).toBeGreaterThan(10);

      const client = yield* server;

      for (const { method, path: route } of writes) {
        const response = yield* client.execute(
          HttpClientRequest.make(method)(url(route.replace(/:\w+/g, "x"))),
        );

        expect({ method, route, status: response.status }).toEqual({
          method,
          route,
          status: 403,
        });
      }
    }).pipe(Effect.scoped, run));

  test(
    "none of it is in the real web UI",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const out = yield* fs.makeTempDirectoryScoped();

        yield* buildDemo(path.join(out, "demo"));

        const real = yield* Effect.promise(() =>
          Bun.build({
            entrypoints: [path.join(root, "web", "index.html")],
            outdir: path.join(out, "web"),
            minify: true,
            conditions: ["bun"],
          }),
        );

        expect(real.success).toBe(true);
        expect(yield* contents(path.join(out, "demo"))).toContain(marker);
        expect(yield* contents(path.join(out, "web"))).not.toContain(marker);
      }).pipe(Effect.scoped, run),
    60_000,
  );
});
