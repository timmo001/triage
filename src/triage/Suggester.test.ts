import { describe, expect, test } from "bun:test";
import { Api, Event } from "@timmo001/effect-triage";
import { ConfigProvider, Effect, Layer, Option, Schema } from "effect";
import { Store } from "../store/Store.js";
import { Suggester } from "./Suggester.js";
import { Work } from "./Work.js";

const decodeRequest = Schema.decodeUnknownSync(
  Schema.Struct({
    messages: Schema.Tuple([
      Schema.Struct({
        content: Schema.Tuple([Schema.Struct({ text: Schema.String })]),
      }),
    ]),
  }),
);

const decodeIssue = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      issue: Schema.Struct({ messages: Schema.Tuple([Schema.String]) }),
    }),
  ),
);

const answer = (stop_reason: "end_turn" | "refusal") =>
  Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "stub",
    content:
      stop_reason === "refusal" ? [] : [{ type: "text", text: "Restart it" }],
    stop_reason,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  });

/** An error as Anthropic's API sends it, which has one type for every 400. */
const failure = (status: number, message: string) =>
  Response.json(
    { type: "error", error: { type: "invalid_request_error", message } },
    { status },
  );

const tooLong = () => failure(400, "prompt is too long: 250000 tokens");

const noCredit = () =>
  failure(400, "Your credit balance is too low to access the Anthropic API.");

/**
 * Run `use` against a stub Anthropic API that answers the issues in `failing`
 * with that response, and a store with `ids` all rated worth fixing, latest
 * first, that allows `daily` suggestions. `run` suggests up to that many fixes,
 * and `asked` are the issues the API was asked about.
 */
const withStub = (
  ids: ReadonlyArray<string>,
  failing: ReadonlyMap<string, () => Response>,
  use: (
    run: (
      limit: number,
    ) => Effect.Effect<
      ReadonlyArray<string>,
      Effect.Error<ReturnType<Suggester["Service"]["suggestWorth"]>>
    >,
    asked: Array<string>,
  ) => Effect.Effect<void, unknown>,
  daily = 1000,
) => {
  const asked: Array<string> = [];
  const now = Date.now();

  return Effect.gen(function* () {
    const api = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          fetch: async (request) => {
            const body = decodeRequest(await request.json());

            const [id] = decodeIssue(body.messages[0].content[0].text).issue
              .messages;

            asked.push(id);

            return failing.get(id)?.() ?? answer("end_turn");
          },
        }),
      ),
      (api) => Effect.promise(() => api.stop(true)),
    );

    yield* Effect.gen(function* () {
      const store = yield* Store;
      const suggester = yield* Suggester;

      yield* store.add(
        ids.map((id, index) =>
          Event.Event.cases.LogError.make({
            id,
            host: "laptop",
            source: "journal",
            timestamp: now - index * 1000,
            severity: "err",
            identifier: id,
            message: id,
          }),
        ),
      );

      for (const issue of yield* store.undecided("decider", ids.length)) {
        yield* store.saveDecision(
          {
            issueId: issue.id,
            model: "decider",
            issueCount: issue.count,
            worth: 0.9,
            severity: 2,
            cause: "application",
            answers: "{}",
          },
          "server",
        );
      }

      yield* use(
        (limit) =>
          suggester
            .suggestWorth({ decisionModel: "decider", worth: 0.8, limit })
            .pipe(
              Effect.map((made) =>
                made.map(({ evidence }) => evidence[0]?.id ?? ""),
              ),
            ),
        asked,
      );
    }).pipe(
      Effect.provide(
        Suggester.layer({
          provider: "anthropic",
          url: Option.some(`http://127.0.0.1:${api.port}`),
          model: "stub",
          reveal: false,
        }).pipe(
          Layer.provide(Work.layerStore({ by: "server", suggestDaily: daily })),
          Layer.provideMerge(Store.layerFile(":memory:")),
          Layer.provide(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.runPromise);
};

describe("suggestWorth", () => {
  test("carries on past refused issues and doesn't ask about them again", () =>
    withStub(
      ["long", "flagged", "a", "b", "c"],
      new Map([
        ["long", tooLong],
        ["flagged", () => answer("refusal")],
      ]),
      (run, asked) =>
        Effect.gen(function* () {
          expect(yield* run(2)).toEqual(["a"]);
          expect(yield* run(2)).toEqual(["b", "c"]);
          expect(asked).toEqual(["long", "flagged", "a", "b", "c"]);
        }),
    ));

  test("gets past more refused issues than one request holds", () => {
    const refused = Array.from(
      { length: Api.maxWork + 10 },
      (_, index) => `refused-${index}`,
    );

    return withStub(
      [...refused, "a", "b"],
      new Map(refused.map((id) => [id, tooLong])),
      (run, asked) =>
        Effect.gen(function* () {
          expect(yield* run(1)).toEqual(["a"]);
          expect(yield* run(1)).toEqual(["b"]);
          expect(asked).toEqual([...refused, "a", "b"]);
        }),
    );
  });

  test("counts refusals the model answered towards the daily limit", () =>
    withStub(
      ["flagged", "a", "b"],
      new Map([["flagged", () => answer("refusal")]]),
      (run, asked) =>
        Effect.gen(function* () {
          yield* run(5);
          yield* run(5);
          expect(asked).toEqual(["flagged", "a"]);
        }),
      2,
    ));

  test("picks up every issue once the account works again", () => {
    // Worded in a way nothing recognises as the account's.
    const noFunds = () => failure(400, "Top up to continue");

    const failing = new Map([
      ["b", noFunds],
      ["c", noFunds],
    ]);

    return withStub(["a", "b", "c"], failing, (run) =>
      Effect.gen(function* () {
        expect(yield* run(5)).toEqual(["a"]);

        failing.clear();

        expect(yield* run(5)).toEqual(["b", "c"]);
      }),
    );
  });

  test.each([
    ["no credit", noCredit],
    ["a 401", () => failure(401, "Stub error")],
    ["a 404", () => failure(404, "Stub error")],
    ["a 429", () => failure(429, "Stub error")],
    ["a 500", () => failure(500, "Stub error")],
  ])("ends the run on %s and leaves nothing out", (_, response) => {
    const failing = new Map([["b", response]]);

    return withStub(["a", "b", "c"], failing, (run, asked) =>
      Effect.gen(function* () {
        yield* Effect.flip(run(5));
        expect(asked).toEqual(["a", "b"]);

        failing.clear();

        expect(yield* run(5)).toEqual(["b", "c"]);
      }),
    );
  });
});
