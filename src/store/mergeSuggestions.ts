import { Api, Event, Fingerprint } from "@timmo001/effect-triage";
import { Effect } from "effect";

/** An open issue, with an event of the fingerprint it's titled from. */
export interface Candidate {
  readonly id: string;
  readonly fingerprint: string;
  readonly title: string;
  readonly count: number;
  readonly event: Event.Event;
}

/** Two issues that may be the same problem, `a` before `b`. */
export interface Pair {
  readonly a: string;
  readonly b: string;
  readonly rule: Api.MergeSuggestionRule;
}

/**
 * How many of `mine`'s latest events had one of `other`'s on the same host
 * within {@link Api.nearbyMillis}.
 */
export type Near<E, R> = (
  mine: string,
  other: string,
) => Effect.Effect<number, E, R>;

/** The most suggestions shown on one issue. */
export const maxPerIssue = 5;

/** Which rules' suggestions come first, the surest ones. */
export const rulePriority: ReadonlyArray<Api.MergeSuggestionRule> = [
  "log-prefix",
  "log-traceback",
  "crash-stack",
  "crash-log",
  "unit-start-limit",
  "crash-cooccur",
  "log-tokens",
];

/** The most open issues a program can have for its errors' wording to count. */
export const maxWordingIssues = 50;

/** The most errors sharing a title to compare, as they're compared in pairs. */
const maxSameTitle = 200;

const crashFrames = 3;

/** Frames a crash passes through whatever caused it. */
const plumbing = new Set([
  "pthread_kill",
  "__pthread_kill",
  "__pthread_kill_implementation",
  "__pthread_kill_internal",
  "raise",
  "__GI_raise",
  "gsignal",
  "abort",
  "__GI_abort",
  "kill",
  "__libc_start_main",
  "__libc_start_call_main",
  "_start",
  "__kernel_vsyscall",
  "main",
  "__clone",
  "__clone3",
  "clone",
  "clone3",
  "start_thread",
  "g_main_loop_run",
  "g_main_context_dispatch",
  "g_main_context_iteration",
]);

const handler = /signalHandler|AbortHandler/i;

/** Modules that say nothing about a crash when a frame in them has no name. */
const genericModule =
  /^(?:libc\.so|libpthread\.so|libstdc\+\+\.so|linux-gate\.so|linux-vdso\.so|ld-linux|libglib-2\.0\.so|libgobject-2\.0\.so|libQt6(?:Core|Gui|Widgets)\.so)/;

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** The functions and modules of a crash's first few frames that tell it apart. */
const signature = (event: Event.Event) => {
  const functions = new Set<string>();
  const modules = new Set<string>();

  if (!Event.Event.guards.Crash(event)) {
    return { functions, modules };
  }

  const executable = basename(event.executable);

  const meaningful = event.frames
    .flatMap<{ name?: string; module?: string | undefined }>((frame) => {
      const name = frame.function;

      const module =
        frame.module === undefined ? undefined : basename(frame.module);

      const generic =
        module === undefined ||
        module === executable ||
        genericModule.test(module);

      if (name !== undefined) {
        return plumbing.has(name) || handler.test(name)
          ? []
          : [{ name, module: generic ? undefined : module }];
      }

      return generic ? [] : [{ name, module }];
    })
    .slice(0, crashFrames);

  for (const { name, module } of meaningful) {
    if (name !== undefined) functions.add(name);

    if (module !== undefined) modules.add(module);
  }

  return { functions, modules };
};

const shares = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  [...a].some((value) => b.has(value));

type Signature = ReturnType<typeof signature>;

const sameStack = (a: Signature, b: Signature) =>
  shares(a.functions, b.functions) ||
  ((a.functions.size === 0 || b.functions.size === 0) &&
    shares(a.modules, b.modules));

const traceback = "Traceback (most recent call last):";

/** The exception a Python traceback ends in, unless it was cut off. */
const exception = (message: string) => {
  const last = message.trimEnd().split("\n").at(-1) ?? "";

  return message.includes(traceback) &&
    /^[A-Za-z_][\w.]*(?::(?: .*)?)?$/.test(last)
    ? Fingerprint.template(last)
    : undefined;
};

/** The error a Home Assistant frontend log names before its stack. */
const frontendError = (message: string) => {
  const lines = message.split("\n").map((line) => line.trim());

  if (!lines[0]?.startsWith("Uncaught error from ")) {
    return undefined;
  }

  const frame = lines.findIndex((line) => line.startsWith("at "));

  const error = lines
    .slice(1, frame === -1 ? undefined : frame)
    .find((line) => /^(?:Uncaught )?[A-Za-z]*(?:Error|Exception):/.test(line));

  return error === undefined ? "" : Fingerprint.template(error);
};

const framesIn = (message: string) =>
  message.match(/File "[^"]*", line [^,\n]+, in /g)?.length ?? 0;

const logFacts = (candidate: Candidate) => ({
  candidate,
  body: candidate.fingerprint.split("|").slice(2).join("|"),
  exception: exception(candidate.event.message),
  frontend: frontendError(candidate.event.message),
  frames: framesIn(candidate.event.message),
});

type LogFacts = ReturnType<typeof logFacts>;

/** How two errors with the same title are the same, if they are. */
const sameLog = (
  a: LogFacts,
  b: LogFacts,
): Api.MergeSuggestionRule | undefined => {
  // Home Assistant's frontend logs every error under the same first line, so
  // only the error it names tells them apart
  if (a.frontend !== undefined || b.frontend !== undefined) {
    return a.frontend && a.frontend === b.frontend
      ? "log-traceback"
      : undefined;
  }

  const [short, long] = a.body.length <= b.body.length ? [a, b] : [b, a];

  // A bare first line is the start of every traceback logged under it, so a
  // traceback counts only when it's cut off well inside its frames
  if (
    long.body.startsWith(short.body) &&
    (!long.body.includes(traceback) || short.frames >= 2)
  ) {
    return "log-prefix";
  }

  return a.exception !== undefined && a.exception === b.exception
    ? "log-traceback"
    : undefined;
};

/**
 * The words of an error's first line, and any punctuation it quotes, which is
 * often all that tells two parser errors apart.
 */
const wording = (message: string) => {
  const line = Fingerprint.headline(message).toLowerCase();

  const words = line
    .replace(/<[a-z]+>/g, " ")
    .split(/[^a-z0-9_]+/)
    .filter((word) => word.length >= 2);

  return words.length < 2
    ? undefined
    : [
        ...new Set([
          ...words,
          ...Array.from(
            line.matchAll(/[`'"]([^\w\s`'"<>]{1,3})[`'"]/g),
            (quoted) => `'${quoted[1]}'`,
          ),
        ]),
      ]
        .sort()
        .join(" ");
};

const pair = (a: string, b: string, rule: Api.MergeSuggestionRule): Pair =>
  a < b ? { a, b, rule } : { a: b, b: a, rule };

/** Every two of `items`, once. */
const pairs = <A>(items: ReadonlyArray<A>) =>
  items.flatMap((first, index) =>
    items.slice(index + 1).map((second) => [first, second] as const),
  );

const groups = <A>(items: ReadonlyArray<A>, key: (item: A) => string) =>
  [...Map.groupBy(items, key).values()].filter((group) => group.length > 1);

/** The pairs of open issues that may be the same problem. */
export const suggest = Effect.fnUntraced(function* <E, R>(
  candidates: ReadonlyArray<Candidate>,
  near: Near<E, R>,
) {
  const found: Array<Pair> = [];

  const of = (kind: string) =>
    candidates.filter((candidate) =>
      candidate.fingerprint.startsWith(`${kind}|`),
    );

  const crashes = of("crash");
  const units = of("unit");
  const logs = of("log");

  // The same program and signal, never one signal against another
  for (const group of groups(crashes, (crash) =>
    Fingerprint.family(crash.fingerprint),
  )) {
    for (const [a, b] of pairs(
      group.map((crash) => ({ ...crash, signature: signature(crash.event) })),
    )) {
      if (sameStack(a.signature, b.signature)) {
        found.push(pair(a.id, b.id, "crash-stack"));
        continue;
      }

      const [fewer, more] = a.count <= b.count ? [a, b] : [b, a];

      if ((yield* near(fewer.id, more.id)) >= 2) {
        found.push(pair(a.id, b.id, "crash-cooccur"));
      }
    }
  }

  // The error a program logs as it crashes
  const logsByProgram = Map.groupBy(logs, (log) =>
    Fingerprint.program(log.fingerprint),
  );

  for (const crash of crashes) {
    const program = Fingerprint.program(crash.fingerprint);

    if (program === undefined) continue;

    for (const log of logsByProgram.get(program) ?? []) {
      const together = yield* near(crash.id, log.id);

      if (together >= 2 && together / Math.min(crash.count, 20) >= 0.5) {
        found.push(pair(crash.id, log.id, "crash-log"));
      }
    }
  }

  // A unit that gave up restarting, and what kept failing
  for (const limit of units) {
    const [, unit, result] = limit.fingerprint.split("|");

    if (result !== "start-limit-hit") continue;

    const causes = [
      ...units.filter((other) => {
        const [, name, otherResult] = other.fingerprint.split("|");

        return name === unit && otherResult !== "start-limit-hit";
      }),
      ...crashes.filter(
        (crash) =>
          crash.event.unit !== undefined &&
          Fingerprint.unitTemplate(crash.event.unit) === unit,
      ),
    ];

    for (const cause of causes) {
      if ((yield* near(limit.id, cause.id)) >= 1) {
        found.push(pair(limit.id, cause.id, "unit-start-limit"));
      }
    }
  }

  const titled = new Set<string>();

  for (const group of groups(logs, (log) => log.title)) {
    if (group.length > maxSameTitle) continue;

    for (const [a, b] of pairs(group.map(logFacts))) {
      const rule = sameLog(a, b);

      if (rule !== undefined) {
        const same = pair(a.candidate.id, b.candidate.id, rule);

        titled.add(`${same.a} ${same.b}`);
        found.push(same);
      }
    }
  }

  // The same words with other punctuation or numbers, only for programs
  // with few enough errors that sharing every word means something
  for (const group of logsByProgram.values()) {
    if (group.length > maxWordingIssues) continue;

    const worded = group.flatMap((log) => {
      const words = wording(log.event.message);

      return words === undefined
        ? []
        : [{ log, words, exception: exception(log.event.message) }];
    });

    for (const same of groups(worded, (entry) => entry.words)) {
      for (const [a, b] of pairs(same)) {
        const next = pair(a.log.id, b.log.id, "log-tokens");

        if (
          a.log.title !== b.log.title &&
          a.exception === b.exception &&
          !titled.has(`${next.a} ${next.b}`)
        ) {
          found.push(next);
        }
      }
    }
  }

  return found;
});
