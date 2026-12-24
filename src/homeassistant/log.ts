import {
  Event,
  Fingerprint,
  type Severity,
  type Warning,
} from "@timmo001/effect-triage";
import { type Entry, isContainerEntry, text } from "../journal/Entry.js";
import { levelNamed, readLevel } from "../level.js";
import type { Redact } from "../redact.js";

/** The journal's `SYSLOG_IDENTIFIER` for Home Assistant Core's container. */
export const coreIdentifier = "homeassistant";

/**
 * Where Core's events come from, apart from the host's own journal, and the
 * store's cursor key for reading them.
 */
export const coreSource = "homeassistant-core";

/** The journal's `SYSLOG_IDENTIFIER` for the Supervisor's container. */
export const supervisorIdentifier = "hassio_supervisor";

/**
 * Where the Supervisor's events come from, and the store's cursor key for
 * reading them. The Supervisor logs in the same format as Core, so its records
 * are read the same way.
 */
export const supervisorSource = "homeassistant-supervisor";

/**
 * Where apps' events come from, and the store's cursor key for reading them.
 * Every app's log is read together.
 */
export const appsSource = "homeassistant-apps";

/**
 * Where events from the Home Assistant host's own journal come from, such as
 * its kernel, systemd and NetworkManager, and the store's cursor key for
 * reading it.
 */
export const hostSource = "homeassistant-host";

/**
 * Whether a journal entry is the host's own rather than a container's. Docker
 * puts every container's stderr in the journal at error, but Core's, the
 * Supervisor's, its plugins' and apps' are read as their own logs, so reading
 * them as the host's too would collect them twice.
 */
export const isHostEntry = (entry: Entry) => !isContainerEntry(entry);

/**
 * Where the Supervisor's plugins' events come from, such as DNS and audio, and
 * the store's cursor key for reading them. Every plugin's log is read
 * together.
 */
export const pluginsSource = "homeassistant-plugins";

/**
 * Whether a journal identifier is one of the Supervisor's plugins'
 * containers, such as `hassio_dns`, but not the Supervisor's own.
 */
export const isPlugin = (identifier: string) =>
  /^hassio_./.test(identifier) && identifier !== supervisorIdentifier;

/**
 * Whether a journal identifier is an app's container, `app_<slug>`, or
 * `addon_<slug>` on older Supervisors.
 */
export const isApp = (identifier: string) =>
  /^(?:app|addon)_./.test(identifier);

/**
 * Whether a journal identifier is the app running on `hostname`, such as
 * triage's own. The Supervisor names an app's container `app_<slug>` and its
 * host `<slug>` with `-` for `_`, but a slug can have `-` in it too.
 */
export const isAppOn = (identifier: string, hostname: string) =>
  hostname !== "" &&
  identifier.replace(/^(?:app|addon)_/, "").replace(/-/g, "_") ===
    hostname.replace(/-/g, "_");

/**
 * The start of a Core log record, in Core's own format:
 * `2026-10-10 12:00:00.123 ERROR (MainThread) [homeassistant.core] Message`.
 * The Supervisor adds the UTC offset to its timestamps from 2026.10.5:
 * `2026-10-10 12:00:00.123+01:00`.
 */
const recordStart =
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}(?::\d{2})?)? (?<level>[A-Z]+) \(.*?\) \[(?<logger>[^\]]+)\] (?<message>.*)$/s;

const lineOf = (entry: Entry) =>
  Fingerprint.uncoloured(text(entry, "MESSAGE") ?? "");

const programOf = (entry: Entry) =>
  text(entry, "SYSLOG_IDENTIFIER") ?? coreIdentifier;

/** How to read a log's lines. */
export interface Formats {
  /**
   * Also read lines in other programs' formats, as apps write them, each one
   * on its own. Lines in Core's format still take the lines that follow them.
   */
  readonly other?: boolean;
}

const startsRecord = (line: string, formats: Formats) =>
  recordStart.test(line) ||
  (formats.other === true && readLevel(line) !== undefined);

/**
 * Where the last record starts in `entries`, or `undefined` when none does.
 * The lines from there on may be followed by more of its traceback.
 */
export const lastRecordStart = (
  entries: ReadonlyArray<Entry>,
  formats: Formats = {},
): number | undefined => {
  const index = entries.findLastIndex((entry) =>
    startsRecord(lineOf(entry), formats),
  );

  return index === -1 ? undefined : index;
};

/**
 * Split what's been read so far into the entries to store now and the ones to
 * hold back for the next batch. A full batch means more entries are already
 * waiting, so its last record, with any traceback, is held back in case it goes
 * on. A record that was already held back once and still fills the batch is
 * stored as it is, so one longer than a batch can't hold up reading for good.
 */
export const splitBatch = (
  carried: ReadonlyArray<Entry>,
  batch: ReadonlyArray<Entry>,
  full: boolean,
  formats: Formats = {},
) => {
  const all = [...carried, ...batch];
  const start = full ? lastRecordStart(all, formats) : undefined;

  const split =
    start === undefined || (start === 0 && carried.length > 0)
      ? all.length
      : start;

  return { entries: all.slice(0, split), carried: all.slice(split) };
};

/** One record, with the lines that followed it, such as a traceback. */
export interface LogRecord {
  /** The journal entry that started it. */
  readonly entry: Entry;
  /** The program that wrote it, by its journal identifier, such as an app's. */
  readonly program: string;
  readonly severity: Severity.Severity;
  /**
   * The logger that logged it, such as `homeassistant.components.hue`, or
   * the program when reading other formats, as for apps, whose own logger, if
   * any, starts the message instead.
   */
  readonly logger: string;
  /** Its message, then any lines that followed it. */
  readonly lines: ReadonlyArray<string>;
}

/**
 * Group a log's journal entries into records. The journal holds one entry per
 * line written, so a traceback's lines follow the record that logged it, from
 * the same program. Records below warning are left out, and so are lines
 * before a program's first record, such as the end of a traceback that
 * started in an earlier batch, and lines in no format triage knows.
 */
export const recordsOf = (
  entries: ReadonlyArray<Entry>,
  formats: Formats = {},
): ReadonlyArray<LogRecord> => {
  const records: Array<{
    entry: Entry;
    program: string;
    severity: Severity.Severity | "below";
    logger: string;
    lines: Array<string>;
  }> = [];

  // The record each program's next lines carry on, while it can.
  const open = new Map<string, { lines: Array<string> }>();

  for (const entry of entries) {
    const line = lineOf(entry);
    const program = programOf(entry);
    const start = recordStart.exec(line)?.groups;

    if (start !== undefined) {
      const logger = start.logger ?? program;
      const message = start.message ?? "";

      // An app in Core's format is still named by the app, with its own
      // logger kept in the message, so its loggers group apart.
      const record = {
        entry,
        program,
        severity: levelNamed(start.level ?? "", false) ?? "below",
        logger: formats.other === true ? program : logger,
        lines: [formats.other === true ? `[${logger}] ${message}` : message],
      };

      records.push(record);
      open.set(program, record);

      continue;
    }

    const other = formats.other === true ? readLevel(line) : undefined;

    if (other === undefined) {
      open.get(program)?.lines.push(line);

      continue;
    }

    records.push({
      entry,
      program,
      severity: other.level,
      logger: program,
      lines: [other.message],
    });
    open.delete(program);
  }

  return records.flatMap(({ severity, ...record }) =>
    severity === "below" ? [] : [{ ...record, severity }],
  );
};

/** How long before an error the log's other records are kept with it, in milliseconds. */
const breadcrumbMillis = 30_000;

/** The most of the log's earlier records kept with an error. */
const breadcrumbRecords = 10;

/**
 * The most earlier records kept to find breadcrumbs in, from every program
 * in the log, so a busy app doesn't push out a quieter one's.
 */
const recentRecords = 100;

const levelNames: Record<Severity.Severity, string> = {
  emerg: "CRITICAL",
  alert: "CRITICAL",
  crit: "CRITICAL",
  err: "ERROR",
  warning: "WARNING",
  notice: "INFO",
  info: "INFO",
  debug: "DEBUG",
};

const millisOf = (record: LogRecord) =>
  Math.floor(record.entry.__REALTIME_TIMESTAMP / 1000);

/** A record's first line, with its level and logger, as a breadcrumb. */
const breadcrumbOf = (record: LogRecord) =>
  `${levelNames[record.severity]} [${record.logger}] ${record.lines[0] ?? ""}`;

/**
 * Pair each record with what the same program logged in the
 * {@link breadcrumbMillis} before it, from any logger, oldest first, carrying
 * on from the records in `previous`. Returns the records to carry on from next
 * time too, since batches don't line up with what happened.
 */
export const withBreadcrumbs = (
  previous: ReadonlyArray<LogRecord>,
  records: ReadonlyArray<LogRecord>,
) => {
  let recent = previous;

  const paired = records.map((record) => {
    const at = millisOf(record);

    const breadcrumbs = recent
      .filter(
        (earlier) =>
          earlier.program === record.program &&
          at - millisOf(earlier) <= breadcrumbMillis,
      )
      .slice(-breadcrumbRecords)
      .map(breadcrumbOf);

    recent = [...recent, record].slice(-recentRecords);

    return { record, breadcrumbs };
  });

  return { records: paired, recent };
};

const integrationLogger =
  /^(?<prefix>homeassistant\.components|custom_components)\.(?<domain>[a-z0-9_]+)/;

/**
 * The integration a logger belongs to: `homeassistant.components.hue.light`
 * is the built-in `hue`, and `custom_components.thing` the custom `thing`.
 */
export const integrationOf = (
  logger: string,
): Event.Integration | undefined => {
  const match = integrationLogger.exec(logger)?.groups;

  return match?.domain === undefined
    ? undefined
    : {
        domain: match.domain,
        custom: match.prefix === "custom_components",
      };
};

const common = (record: LogRecord, host: string) => {
  const bootId = text(record.entry, "_BOOT_ID");

  return {
    host,
    bootId: bootId === undefined ? "" : Fingerprint.issueId(bootId),
    timestamp: Math.floor(record.entry.__REALTIME_TIMESTAMP / 1000),
  };
};

const unchanged: Redact = (text) => text;

/**
 * Turn a Core or Supervisor record at error or worse into a log error from its
 * logger, with any traceback after the message and what was logged just
 * before, or nothing for a warning. Redacted here, before it's stored, like
 * every other event, with Home Assistant's own names taken out of the message
 * by `redactNames` first.
 */
export const eventOf = (
  record: LogRecord,
  options: {
    readonly host: string;
    readonly redact: Redact;
    /** Where it was read from, Core's log unless given. */
    readonly source?: string;
    readonly breadcrumbs?: ReadonlyArray<string>;
    readonly redactNames?: Redact;
  },
): Event.Event | undefined => {
  if (record.severity === "warning") {
    return undefined;
  }

  const {
    host,
    redact,
    source = coreSource,
    breadcrumbs = [],
    redactNames = unchanged,
  } = options;

  const { bootId, ...rest } = common(record, host);
  const identifier = redact(record.logger);
  const integration = integrationOf(identifier);
  const redactText = (text: string) => redact(redactNames(text));

  return Event.Event.cases.LogError.make({
    ...rest,
    id: Fingerprint.issueId(record.entry.__CURSOR),
    source,
    ...(bootId !== "" && { bootId }),
    severity: record.severity,
    identifier,
    message: redactText(record.lines.join("\n").trimEnd()),
    ...(breadcrumbs.length > 0 && {
      breadcrumbs: breadcrumbs.map(redactText),
    }),
    ...(integration !== undefined && { integration }),
  });
};

/**
 * Turn a Core or Supervisor record at warning into one occurrence of a warning
 * from its logger.
 */
export const warningOf = (
  record: LogRecord,
  host: string,
  redact: Redact,
  redactNames: Redact = unchanged,
): Warning.Warning | undefined => {
  // Only redacted once it's a warning, so a redaction token's value is only
  // kept for what's stored.
  if (record.severity !== "warning") {
    return undefined;
  }

  const example = redact(redactNames(record.lines[0] ?? ""));
  const template = Fingerprint.summary(example);

  if (template === "") {
    return undefined;
  }

  const { timestamp, ...rest } = common(record, host);

  return {
    ...rest,
    identifier: Fingerprint.programName(redact(record.logger)),
    template,
    example,
    count: 1,
    firstSeen: timestamp,
    lastSeen: timestamp,
  };
};
