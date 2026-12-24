import { Option, Predicate, Schema } from "effect";
import { Event } from "./Event.js";

/** How many crash frames take part in a crash's fingerprint. */
const crashFrames = 3;

const replacements: ReadonlyArray<readonly [RegExp, string]> = [
  // A whole URL, path and all, so the same failure with several endpoints is
  // one issue. It may already hold a redacted <ip>, but a bare < or > around
  // it, and trailing punctuation, stay outside it.
  [
    /\b[a-z][a-z0-9+.-]*:\/\/(?:<\w+>|[^\s'"`)\]<>])*(?:<\w+>|[^\s'"`)\]<>.,;:!?])/gi,
    "<url>",
  ],
  [
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    "<uuid>",
  ],
  [/\b[0-9a-f]{2}([:_-])[0-9a-f]{2}(?:\1[0-9a-f]{2}){4}\b/gi, "<mac>"],
  [/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "<ip>"],
  // Dates and times, before their parts are read as paths and numbers:
  // ISO 8601, then slashed, HTTP and syslog ones, and a date or time alone.
  [
    /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2}(?::\d{2})?)?\b/g,
    "<timestamp>",
  ],
  [
    /\b(?:\d{4}\/\d{2}\/\d{2}|\d{1,2}\/\d{1,2}\/\d{4})[T ,]+\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?(?:\s*[AP]M)?\b/gi,
    "<timestamp>",
  ],
  [
    /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{4}\s+\d{2}:\d{2}:\d{2}(?:\s*(?:GMT|UTC|[+-]\d{4}))?\b/g,
    "<timestamp>",
  ],
  [
    /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\b/g,
    "<timestamp>",
  ],
  [
    /\b(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3])[0-5]\d[0-5]\dZ?\b/g,
    "<timestamp>",
  ],
  [/\b(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b/g, "<date>"],
  [
    /(?<![:\w])(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?(?![:\w])/g,
    "<time>",
  ],
  [/\b0x[0-9a-f]+\b/gi, "<hex>"],
  [/\b[0-9a-f]{12,}\b/gi, "<hex>"],
  [/(?<![\w<])\/[^\s:,;'")\]]+/g, "<path>"],
  // A number with a unit of time, size, frequency or signal, such as a
  // back-off's 30s or an OOM kill's 512kB, keeping the unit.
  [
    /(?<!\w)-?\d+(?:\.\d+)?(?=(?:ns|us|µs|ms|s|min|m|h|d|[kKMGT]i?B|[kKMGT]|B|[kMG]?Hz|dBm|dB)\b)/g,
    "<n>",
  ],
  [/(?<!\w)-?\b\d+(?:\.\d+)?\b/g, "<n>"],
];

/**
 * Redaction tokens, such as `<ip:71d0a3c2e94b>`, which a host can show the value
 * behind. They group as their kind, `<ip>`, like a plain placeholder.
 */
const tokens = /<([a-z]+):[0-9a-f]{12}>/g;

/** Text with its redaction tokens turned back into plain placeholders. */
export const untokened = (text: string): string => text.replace(tokens, "<$1>");

/** Terminal colour codes, which some logs have even when not in a terminal. */
const colours = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/** Text without its terminal colour codes. */
export const uncoloured = (text: string): string => text.replace(colours, "");

/**
 * Reduce a log message to its template by replacing the parts that change
 * between occurrences: redaction tokens, URLs, UUIDs, MAC and IP addresses,
 * dates and times, hex values, paths and numbers, with or without a unit.
 * Colour codes are left out.
 */
export const template = (message: string): string =>
  replacements
    .reduce(
      (text, [pattern, replacement]) => text.replace(pattern, replacement),
      uncoloured(untokened(message)),
    )
    .replace(/\s+/g, " ")
    .trim();

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/**
 * A unit's name without the parts that change between runs, so they group as
 * one: a templated unit's instance of only numbers, such as a process or user
 * ID, the random or PID suffix of an app's transient scope, `systemd-run`'s
 * generated names and login session numbers.
 */
export const unitTemplate = (unit: string) =>
  untokened(unit)
    .replace(/@[\d_-]+(?=\.[a-z]+$)/, "@<n>")
    .replace(/^(app-.+)-(?:[0-9a-f]{8}|\d+)(?=\.scope$)/, "$1-<id>")
    .replace(
      /^run-(?:p\d+-i\d+|u\d+|r[0-9a-f]+)(?=\.(?:service|scope)$)/,
      "run-<id>",
    )
    .replace(/^session-\w+(?=\.scope$)/, "session-<id>");

const decodeJsonLog = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);

const jsonFieldsAndBraces =
  /"(logger|component|msg|message|error|err)":"((?:[^"\\]|\\.)*)"|[{}]/g;

// Redaction can take a quote with what it replaces, leaving a line that isn't
// JSON any more, so its fields are read one at a time. Braces say how deep
// each one is, so an outer field wins over a nested one of the same name.
const brokenJsonLog = (line: string) => {
  const log: Record<string, string> = {};
  const depths: Record<string, number> = {};
  let depth = 0;

  for (const [found, key = "", value = ""] of line.matchAll(
    jsonFieldsAndBraces,
  )) {
    if (found === "{") {
      depth++;
    } else if (found === "}") {
      depth--;
    } else if (depth < (depths[key] ?? Infinity)) {
      log[key] = value;
      depths[key] = depth;
    }
  }

  if ((depths.message ?? Infinity) < (depths.msg ?? Infinity)) {
    delete log.msg;
  }

  return log.msg || log.message || log.error || log.err
    ? Option.some(log)
    : Option.none();
};

const jsonLog = (message: string) => {
  const line = uncoloured(message).trim();

  return line.startsWith("{")
    ? Option.orElse(decodeJsonLog(line), () => brokenJsonLog(line))
    : Option.none();
};

/**
 * What a JSON log line says, by its logger, message and error, or nothing
 * when it has neither a message nor an error. The rest changes from line to
 * line, such as a request's headers.
 */
const said = (
  log: Readonly<Record<string, Schema.Json>>,
): string | undefined => {
  const message = [log.msg, log.message].find(Predicate.isString) ?? "";

  const error =
    [
      log.error,
      log.err,
      Predicate.hasProperty(log.error, "message")
        ? log.error.message
        : undefined,
      Predicate.hasProperty(log.err, "message") ? log.err.message : undefined,
    ].find(Predicate.isString) ?? "";

  return message === "" && error === ""
    ? undefined
    : [
        [log.logger, log.component].find(Predicate.isString) ?? "",
        message,
        error,
      ]
        .flatMap((part) => (part === "" ? [] : [template(part)]))
        .join(": ");
};

/** What a message groups by: {@link said} for JSON, or else its template. */
export const summary = (message: string): string =>
  Option.match(jsonLog(message), {
    onNone: () => template(message),
    onSome: (log) => said(log) ?? template(message),
  });

/**
 * A message in one line, for a title: {@link said} for JSON, or else the
 * template of its first line. Request headers are never shown.
 */
export const headline = (message: string): string =>
  Option.match(jsonLog(message), {
    onNone: () => template(message.split("\n")[0] ?? ""),
    onSome: (log) =>
      said(log) ??
      template(
        JSON.stringify(log, (key, value: Schema.Json) =>
          /headers$/i.test(key) ? undefined : value,
        ),
      ),
  });

/**
 * A program's name without what changes between its releases: the build a
 * Home Assistant frontend error is logged under.
 */
export const programName = (identifier: string): string =>
  identifier.replace(/^(frontend\.js\.modern)\.[0-9a-z]+$/i, "$1");

/**
 * The grouping key for an event. Events with the same fingerprint belong to
 * the same issue, on any host. Redaction tokens count as their kind, so a
 * host keeping the values behind them groups the same as one that doesn't.
 */
export const fingerprint = (event: Event): string =>
  untokened(fingerprintOf(event));

const fingerprintOf = (event: Event): string =>
  Event.match(event, {
    Crash: (crash) =>
      [
        "crash",
        basename(crash.executable),
        crash.signal,
        ...crash.frames
          .slice(0, crashFrames)
          .map(
            (frame) =>
              frame.function ??
              (frame.module === undefined ? "?" : basename(frame.module)),
          ),
      ].join("|"),
    UnitFailure: (failure) =>
      [
        "unit",
        unitTemplate(failure.unit ?? failure.identifier ?? "?"),
        failure.result ?? "",
      ].join("|"),
    OutOfMemory: (oom) =>
      ["oom", oom.process ?? unitTemplate(oom.unit ?? "?")].join("|"),
    LogError: (log) =>
      [
        "log",
        log.identifier === undefined
          ? unitTemplate(log.unit ?? "?")
          : programName(log.identifier),
        summary(log.message),
      ].join("|"),
  });

/**
 * The start of a fingerprint that similar issues share: a crash of the same
 * program with the same signal, the same unit failing in any way, another
 * error from the same program, or another OOM kill.
 */
export const family = (key: string): string => {
  const parts = key.split("|");

  switch (parts[0]) {
    case "crash":
      return `${parts.slice(0, 3).join("|")}|`;
    case "unit":
    case "log":
      return `${parts.slice(0, 2).join("|")}|`;
    case "oom":
      return "oom|";
    default:
      return key;
  }
};

/**
 * The program or unit a fingerprint belongs to: the crashed executable, the
 * failed unit, the program that logged the error or the process killed for
 * memory. Warnings from it are shown with the issue.
 */
export const program = (key: string): string | undefined => {
  const [, name] = key.split("|");

  return name === undefined || name === "" || name === "?" ? undefined : name;
};

const encoder = new TextEncoder();

/** The FNV-1a 64-bit prime, 2^40 + 0x1b3, as the low part of its product. */
const prime = 0x1b3;

/**
 * A short, stable ID for a fingerprint: 64-bit FNV-1a as 16 hex digits. The
 * hash is kept as two 32-bit halves, since multiplying by the prime in plain
 * number arithmetic is several times quicker than with BigInt and this runs
 * for every event and warning.
 */
export const issueId = (fingerprint: string): string => {
  let high = 0xcbf29ce4;
  let low = 0x84222325;

  for (const byte of encoder.encode(fingerprint)) {
    low = (low ^ byte) >>> 0;

    // hash * (2^40 + 0x1b3) mod 2^64: the low half shifted up by 40 bits
    // lands in the high half, and the small multiple carries into it.
    const product = low * prime;

    high =
      ((low << 8) +
        Math.imul(high, prime) +
        Math.floor(product / 0x100000000)) >>>
      0;
    low = product >>> 0;
  }

  return high.toString(16).padStart(8, "0") + low.toString(16).padStart(8, "0");
};
