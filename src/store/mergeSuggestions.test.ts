import { describe, expect, test } from "bun:test";
import { Event, Issue } from "@timmo001/effect-triage";
import { Effect } from "effect";
import { suggest } from "./mergeSuggestions.js";

const common = {
  host: "omarchy",
  source: "journal",
  timestamp: 0,
  severity: "err",
} as const;

const log = (program: string, message: string) =>
  Event.Event.cases.LogError.make({
    ...common,
    id: message,
    identifier: program,
    message,
  });

const crash = (program: string, frames: ReadonlyArray<string>) =>
  Event.Event.cases.Crash.make({
    ...common,
    id: `${program} ${frames.join()}`,
    executable: `/usr/bin/${program}`,
    signal: "SIGABRT",
    frames: frames.map((name) =>
      name.includes(".so") ? { module: name } : { function: name },
    ),
    message: `${program} dumped core`,
  });

const failure = (unit: string, result: string) =>
  Event.Event.cases.UnitFailure.make({
    ...common,
    id: `${unit} ${result}`,
    unit,
    result,
    message: `${unit} failed`,
  });

/** The rules that pair two events, when `near` of one's happened by the other. */
const rules = (a: Event.Event, b: Event.Event, near = 0) =>
  Effect.runSync(
    suggest(
      [a, b].map((event) => {
        const { id, fingerprint, title } = Issue.fromEvent(event);

        return { id, fingerprint, title, count: 5, event };
      }),
      () => Effect.succeed(near),
    ),
  ).map((pair) => pair.rule);

const traceback = (error: string, ...frames: ReadonlyArray<string>) =>
  [
    "Error doing job",
    "Traceback (most recent call last):",
    ...frames.flatMap((name) => [
      `  File "/app/${name}.py", line 1, in ${name}`,
      `    ${name}()`,
    ]),
    ...(error === "" ? [] : [error]),
  ].join("\n");

// Each rule with a pair it must suggest, then a pair the check of real issues
// showed it mustn't
describe("merge suggestion rules", () => {
  test("crashes sharing a frame, past the ones every abort goes through", () => {
    const outOfMemory = crash("node", ["abort", "OOMErrorHandler", "collect"]);

    expect(
      rules(outOfMemory, crash("node", ["raise", "abort", "OOMErrorHandler"])),
    ).toEqual(["crash-stack"]);
    expect(
      rules(
        crash("node", ["raise", "abort", "libc.so.6", "node::Assert"]),
        crash("node", ["raise", "abort", "libc.so.6", "OOMErrorHandler"]),
      ),
    ).toEqual([]);
  });

  test("crashes with no frame in common only when they keep happening together", () => {
    const first = crash("app", ["render"]);
    const second = crash("app", ["resolve"]);

    expect(rules(first, second, 2)).toEqual(["crash-cooccur"]);
    expect(rules(first, second, 1)).toEqual([]);
  });

  test("a crash and the error its own program logs as it crashes", () => {
    const crashed = crash("kwalletd6", ["createPlatformIntegration"]);

    expect(
      rules(crashed, log("kwalletd6", "No Qt platform plugin"), 5),
    ).toEqual(["crash-log"]);
    expect(rules(crashed, log("plasma", "No Qt platform plugin"), 5)).toEqual(
      [],
    );
  });

  test("a unit that gave up, and not a unit's other ways of failing", () => {
    const exit = failure("sync.service", "exit-code");

    expect(rules(failure("sync.service", "start-limit-hit"), exit, 1)).toEqual([
      "unit-start-limit",
    ]);
    expect(rules(failure("sync.service", "timeout"), exit, 1)).toEqual([]);
  });

  test("a traceback cut short, and not a bare first line", () => {
    const whole = log(
      "core",
      traceback("KeyError: 'a'", "one", "two", "three"),
    );

    expect(rules(log("core", traceback("", "one", "two")), whole)).toEqual([
      "log-prefix",
    ]);
    expect(rules(log("core", "Error doing job"), whole)).toEqual([]);
  });

  test("tracebacks ending in one exception, under the same first line", () => {
    const first = log("core", traceback("TimeoutError", "read"));

    expect(
      rules(first, log("core", traceback("TimeoutError", "write"))),
    ).toEqual(["log-traceback"]);
    expect(
      rules(first, log("core", traceback("KeyError: 'a'", "read"))),
    ).toEqual([]);
  });

  test("the same words, unless the punctuation they quote differs", () => {
    expect(
      rules(
        log("upkeep", "Couldn't sync the repository:"),
        log("upkeep", "Couldn't sync the repository"),
      ),
    ).toEqual(["log-tokens"]);
    expect(
      rules(
        log("qmlformat", "Expected token `;'"),
        log("qmlformat", "Expected token `}'"),
      ),
    ).toEqual([]);
  });
});
