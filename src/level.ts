/**
 * The level a log line gives itself. A container's runtime puts everything it
 * writes to stderr in the journal at error, so the line says more than its
 * priority does.
 */
import {
  type Event,
  Fingerprint,
  type Severity,
} from "@timmo001/effect-triage";
import { Option, Predicate, Schema } from "effect";
import { burstWindowMillis } from "./store/rules.js";

/** A line's level: below warning, which triage leaves out, or its severity. */
export type Level =
  Extract<Severity.Severity, "crit" | "err" | "warning"> | "below";

/**
 * The level a word names, or nothing when it isn't a level. Single letters, as
 * in OpenThread's `[W]` or PulseAudio's `W:`, only count in capitals when
 * they're marked out, in brackets or before a colon.
 */
export const levelNamed = (
  name: string,
  marked: boolean,
): Level | undefined => {
  const upper = name.toUpperCase();

  if (upper.length === 1 && (!marked || name !== upper)) {
    return undefined;
  }

  switch (upper) {
    case "EMERG":
    case "ALERT":
    case "PANIC":
    case "DPANIC":
    case "FATAL":
    case "CRITICAL":
    case "CRIT":
    case "C":
    case "F":
      return "crit";
    case "ERROR":
    case "ERR":
    case "E":
      return "err";
    case "WARNING":
    case "WARN":
    case "WRN":
    case "W":
      return "warning";
    case "NOTICE":
    case "INFO":
    case "INF":
    case "N":
    case "I":
    case "DEBUG":
    case "DBG":
    case "D":
    case "TRACE":
    case "TRC":
    case "T":
      return "below";
    default:
      return undefined;
  }
};

// `Note:` and `log:` start plenty of lines that aren't levels, so these only
// count in brackets or where a format puts its level.
const formatLevel = (name: string) =>
  ["LOG", "Note", "NOTE", "V"].includes(name)
    ? "below"
    : levelNamed(name, true);

/** Formats that put their level where {@link levelLine} doesn't look. */
const formats: ReadonlyArray<RegExp> = [
  // JSON that redaction has broken, so doesn't parse, with its level first
  /^\{"(?:level|lvl|severity)":"(?<level>[A-Za-z]+)"/,
  // glog: `I20261224 14:03:45.123456`
  /^(?<level>[IWEF])\d{8} \d{2}:\d{2}:\d{2}/,
  // Key and value pairs, as slog and logrus write: `time=... level=info`
  /^(?:[^\s\d]*\d\S*\s+){0,2}(?:[A-Za-z_][\w.-]*=(?:"(?:[^"\\]|\\.)*"|[^\s"]*)\s+)*?level="?(?<level>[A-Za-z]+)"?(?:\s|$)/,
  // PostgreSQL: `2026-12-24 14:03:45.123 UTC [42] LOG:`
  /^\d{4}-\d{2}-\d{2} [\d:.]+ [\w+-]+ \[\d+\](?: \S+@\S+)? (?<level>DEBUG|INFO|NOTICE|WARNING|ERROR|LOG|FATAL|PANIC)\d?:/,
  // MariaDB: `2026-12-24 14:03:45 0 [Note]`
  /^\d{4}-\d{2}-\d{2} +\d{1,2}:\d{2}:\d{2} +\d+ +\[(?<level>Note|Warning|ERROR)\]/,
  // Gunicorn: `[2026-12-24 14:03:45 +0000] [42] [INFO]`
  /^\[\d{4}-\d{2}-\d{2} [^\]]*\] \[\d+\] \[(?<level>[A-Z]+)\]/,
  // Tautulli: `2026-12-24 14:03:45 - WARNING ::`
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} - (?<level>[A-Z]+) +::/,
  // Glances: `2026-12-24 14:03:45,123 -- INFO -- Message`
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2},\d+ -- (?<level>[A-Z]+) -- /,
  // ONNX Runtime: `2026-12-24 14:03:45.123 [W:onnxruntime:Default]`
  /^(?:[^\s\d]*\d\S*\s+){0,2}\[(?<level>[VIWEF]):onnxruntime:/,
];

/**
 * A line with a level near its start, after up to two timestamp-like words:
 * `[12:00:00] ERROR: Message` from `bashio`, `2026-10-10 12:00:00 WRN Message`,
 * `3d.08:40:51.599 [W] Mle-: Message`, `E: [pulseaudio] Message` or
 * `[ERROR] plugin/errors: Message`. A word only counts as a level in brackets,
 * in capitals or before a colon, so `Error connecting` doesn't.
 */
const levelLine =
  /^(?:[^\s\d]*\d\S*\s+){0,2}(?:\[(?<bracketed>[A-Za-z]+)\]|(?<word>[A-Za-z]+)(?<colon>:)?)(?:\s+|$)(?<message>.*)$/s;

const JsonLine = Schema.fromJsonString(
  Schema.Struct({
    level: Schema.optionalKey(Schema.Unknown),
    lvl: Schema.optionalKey(Schema.Unknown),
    severity: Schema.optionalKey(Schema.Unknown),
  }),
);

const decodeJsonLine = Schema.decodeUnknownOption(JsonLine);

/**
 * The level a line gives and what it says after it, or nothing when it gives
 * none. JSON and key and value lines are kept whole.
 */
export const readLevel = (
  text: string,
): { readonly level: Level; readonly message: string } | undefined => {
  const line = Fingerprint.uncoloured(text);

  // A JSON line only gives its level as a key: its words aren't the line's.
  const json = line.startsWith("{") ? decodeJsonLine(line) : Option.none();

  if (Option.isSome(json)) {
    const name = json.value.level ?? json.value.lvl ?? json.value.severity;

    const level = Predicate.isString(name) ? levelNamed(name, true) : undefined;

    return level === undefined ? undefined : { level, message: line.trim() };
  }

  for (const format of formats) {
    const name = format.exec(line)?.groups?.level;

    if (name !== undefined) {
      const level = formatLevel(name);

      return level === undefined ? undefined : { level, message: line.trim() };
    }
  }

  // Nor are the words of broken JSON.
  const match = line.startsWith('{"')
    ? undefined
    : levelLine.exec(line)?.groups;

  if (match === undefined) {
    return undefined;
  }

  const { bracketed, word, colon } = match;

  const level =
    bracketed !== undefined
      ? formatLevel(bracketed)
      : word !== undefined &&
          (word === word.toUpperCase() || colon !== undefined)
        ? levelNamed(word, colon !== undefined)
        : undefined;

  return level === undefined
    ? undefined
    : { level, message: (match.message ?? "").trim() };
};

const isInfoOrWarning = (level: Level | "continued" | undefined) =>
  level === "below" || level === "warning";

/**
 * Read lines in order, each as its writer's, such as a container's. Only the
 * first line of a traceback has a level, so a line without one that's within
 * {@link burstWindowMillis} of its writer's info or warning line is
 * `continued` from it.
 */
export const followLevels = () => {
  // When each writer's last line with a level was, if it was info or warning.
  const open = new Map<string, number>();

  return (writer: string, line: string, timestamp: number) => {
    const level = readLevel(line)?.level;

    if (level !== undefined) {
      if (isInfoOrWarning(level)) {
        open.set(writer, timestamp);
      } else {
        open.delete(writer);
      }

      return level;
    }

    const since = open.get(writer);

    return since !== undefined &&
      timestamp >= since &&
      timestamp - since <= burstWindowMillis
      ? "continued"
      : undefined;
  };
};

/**
 * Whether an event could be from a container's output. An agent from before
 * levels were read sends nothing that says so, so this goes by what a
 * container's log error looks like: from the journal, not the kernel's or
 * systemd's, and of no package but the runtime's.
 */
const mayBeContainer = (event: Event.Event) =>
  Predicate.isTagged(event, "LogError") &&
  event.source === "journal" &&
  event.identifier !== "kernel" &&
  event.identifier !== "systemd" &&
  (event.package === undefined ||
    event.package.name === "conmon" ||
    event.package.name === "docker");

/** Whether an event is a container's info or warning line, which isn't an error. */
export const isContainerInfoOrWarning = (event: Event.Event): boolean =>
  mayBeContainer(event) && isInfoOrWarning(readLevel(event.message)?.level);

/**
 * A batch of events without containers' info and warning lines, and the lines
 * that carry them on.
 */
export const withoutContainerInfoOrWarning = (
  events: ReadonlyArray<Event.Event>,
): ReadonlyArray<Event.Event> => {
  const follow = followLevels();

  return events.filter((event) => {
    if (!mayBeContainer(event)) {
      return true;
    }

    const level = follow(
      `${event.host}\n${event.identifier ?? event.unit}`,
      event.message,
      event.timestamp,
    );

    return level !== "continued" && !isInfoOrWarning(level);
  });
};
