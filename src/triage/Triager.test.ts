import { describe, expect, test } from "bun:test";
import { Api, Event, Issue } from "@timmo001/effect-triage";
import { ConfigProvider, Effect, Layer, Schema, Struct } from "effect";
import { toState, Triager } from "./Triager.js";
import { Work } from "./Work.js";

const detail = (id: string): Api.IssueDetail => {
  const event = Event.Event.cases.LogError.make({
    id,
    host: "laptop",
    source: "journal",
    timestamp: 0,
    severity: "err",
    identifier: "example",
    message: id,
  });

  return {
    issue: Struct.assign(Issue.fromEvent(event), { id }),
    events: [event],
    warnings: [],
    expired: 0,
  };
};

const decodeRequest = Schema.decodeUnknownSync(
  Schema.Struct({
    state: Schema.Struct({
      issue: Schema.Struct({ messages: Schema.Tuple([Schema.String]) }),
    }),
  }),
);

const answers = {
  model: "stub",
  answers: {
    worth: { type: "noul", noul: 0.9 },
    severity: {
      type: "score",
      score: 1,
      probabilities: { 0: 0, 1: 1, 2: 0, 3: 0 },
      confidence: 1,
    },
    cause: {
      type: "choice",
      choice: "application",
      probabilities: {
        application: 1,
        configuration: 0,
        hardware: 0,
        user: 0,
        transient: 0,
        other: 0,
      },
      confidence: 1,
    },
  },
};

/**
 * Run `use` against a stub System One API that answers the issues in
 * `failing` with that HTTP status. `ids` are the undecided issues, latest
 * first, `asked` the ones the API was asked about and `saved` the ones decided.
 * Work comes as from a server with `daily` decisions left, or an `older` one
 * that always answers from the first issue.
 */
const withStub = (
  ids: ReadonlyArray<string>,
  failing: Record<string, number>,
  use: (
    triager: Triager["Service"],
    asked: ReadonlyArray<string>,
    saved: ReadonlyArray<string>,
  ) => Effect.Effect<void, unknown>,
  {
    daily = Number.POSITIVE_INFINITY,
    older = false,
  }: { readonly daily?: number; readonly older?: boolean } = {},
) => {
  const asked: Array<string> = [];
  const saved: Array<string> = [];
  const unused = () => Effect.die("unused");

  const work = Layer.succeed(Work, {
    toDecide: (_, limit, after) =>
      Effect.sync(() =>
        ids
          .slice(after === undefined || older ? 0 : ids.indexOf(after.id) + 1)
          .filter((id) => !saved.includes(id))
          .slice(0, Math.min(limit, Api.maxWork, daily - saved.length))
          .map(detail),
      ),
    saveDecision: ({ issueId }) =>
      Effect.sync(() => {
        saved.push(issueId);
      }),
    toSuggest: unused,
    issue: unused,
    saveSuggestion: unused,
    values: unused,
  });

  return Effect.gen(function* () {
    const api = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          fetch: async (request) => {
            const [id] = decodeRequest(await request.json()).state.issue
              .messages;

            const status = failing[id];

            asked.push(id);

            return status === undefined
              ? Response.json(answers)
              : Response.json({ message: "Stub error" }, { status });
          },
        }),
      ),
      (api) => Effect.promise(() => api.stop(true)),
    );

    yield* Effect.gen(function* () {
      yield* use(yield* Triager, asked, saved);
    }).pipe(
      Effect.provide(
        Triager.layer({
          provider: "typesafe",
          url: `http://127.0.0.1:${api.port}`,
          model: "stub",
          reveal: false,
        }).pipe(
          Layer.provide(work),
          Layer.provide(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.runPromise);
};

test("a very long title or crash frame gives a bounded state", () => {
  const long = "Memory Growth ".repeat(1200);

  const crash = Event.Event.cases.Crash.make({
    id: "crash",
    host: "laptop",
    source: "journal",
    timestamp: 0,
    severity: "err",
    message: long,
    executable: "/usr/bin/example",
    signal: "SIGSEGV",
    frames: [{ function: long }],
  });

  const { issue } = toState(
    Struct.assign(Issue.fromEvent(crash), { title: long }),
    [crash],
  );

  expect(issue.title).toBe(long.slice(0, 300));
  expect(issue.frames).toEqual([long.slice(0, 300)]);
});

describe("decide", () => {
  test("carries on past rejected issues and doesn't ask about them again", () =>
    withStub(
      ["long", "longer", "a", "b", "c"],
      { long: 422, longer: 422 },
      (triager, asked, saved) =>
        Effect.gen(function* () {
          yield* triager.decide(3);
          expect(saved).toEqual(["a"]);

          // As many rejected issues as the limit don't use it up.
          yield* triager.decide(2);
          expect(saved).toEqual(["a", "b", "c"]);
          expect(asked).toEqual(["long", "longer", "a", "b", "c"]);
        }),
    ));

  test("keeps to the daily limit past as many rejected issues", () =>
    withStub(
      ["long", "a", "longer", "b", "c"],
      { long: 422, longer: 422 },
      (triager, _, saved) =>
        Effect.gen(function* () {
          yield* triager.decide(10);
          yield* triager.decide(10);
          yield* triager.decide(10);
          expect(saved).toEqual(["a", "b"]);
        }),
      { daily: 2 },
    ));

  describe("with more rejected issues than one request holds", () => {
    const rejected = Array.from(
      { length: Api.maxWork + 10 },
      (_, index) => `rejected-${index}`,
    );

    const failing = Object.fromEntries(rejected.map((id) => [id, 422]));

    test("gets to the others, newest first", () =>
      withStub(
        ["a", ...rejected, "b", "c", "d"],
        failing,
        (triager, _, saved) =>
          Effect.gen(function* () {
            yield* triager.decide(50);
            yield* triager.decide(11);
            expect(saved).toEqual(["a"]);

            yield* triager.decide(2);
            expect(saved).toEqual(["a", "b", "c"]);
          }),
      ));

    test("ends the run when an older server repeats its answer", () =>
      withStub(
        [...rejected, "a"],
        failing,
        (triager, asked, saved) =>
          Effect.gen(function* () {
            yield* triager.decide(50);
            expect(yield* triager.decide(50)).toEqual([]);
            expect(asked).toHaveLength(Api.maxWork);
            expect(saved).toEqual([]);
          }),
        { older: true },
      ));
  });

  // An unknown model's 404 has the same error reason as a rejected issue.
  test.each([401, 404, 500])("ends the run on a %d", (status) =>
    withStub(["a", "b", "c"], { b: status }, (triager, asked, saved) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(triager.decide(3));

        expect(error.message).toContain("Stub error");
        expect(asked).not.toContain("c");
        expect(saved).toEqual(["a"]);
      }),
    ),
  );
});
