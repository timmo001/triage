import type { Event } from "@timmo001/effect-triage";

/** Quoted when a shell would change it, such as the `\x2d` in an app's unit. */
const quoted = (unit: string) =>
  /^[\w@.:-]+$/.test(unit) ? unit : `'${unit}'`;

/** The commands that show a unit's state and its logs. */
export const unitCommands = (
  unit: string,
  scope: NonNullable<Event.Event["scope"]>,
): ReadonlyArray<string> =>
  scope === "user"
    ? [
        `systemctl --user status ${quoted(unit)}`,
        `journalctl --user-unit ${quoted(unit)}`,
      ]
    : [`systemctl status ${quoted(unit)}`, `journalctl -u ${quoted(unit)}`];

/**
 * A command in Markdown, up to the end of its line, code span or pipe, or the
 * next command in the same sentence.
 */
const commandPattern =
  /(?:\bsudo(?:[ \t]|\\\n)+)?\b(?:journalctl|systemctl)\b(?:\\\n|(?!\b(?:sudo(?:[ \t]|\\\n)+)?(?:journalctl|systemctl)\b)[^\n`|;&])*/g;

/** Space between a command's words, with any line continuations. */
const gap = String.raw`(?:\s|\\\n)`;

const verbs = new Set(
  "status start stop restart try-restart reload reload-or-restart enable disable reenable mask unmask edit revert cat show kill clean reset-failed is-active is-enabled is-failed list-dependencies".split(
    " ",
  ),
);

/**
 * The `systemctl` options whose value is the next word, unless it's joined on.
 * Not `--host` and `--machine`, whose units aren't this machine's.
 */
const takesValue =
  /^(?:-[^-tpPsno]*[tpPsno]|--(?:type|state|property|signal|lines|output|what|kill-whom|kill-who|kill-value|job-mode|preset-mode|check-inhibitors|drop-in|timestamp))$/;

/**
 * `-H`, `-M`, `--host` or `--machine`, for units on another machine or in a
 * container. Not a letter in a value joined to its option, as in `-tMount`.
 */
const elsewhere =
  /\s(?:-(?:(?![tpPsnogSUcDuHM])[a-zA-Z])*[HM]|--(?:host|machine)(?=[\s=\\]|$))/;

/** A whole `--user` or `--system`, which a line continuation ends too. */
const userFlag = /\s--user(?=\s|\\\n|$)/;

const systemFlag = /\s--system(?=\s|\\\n|$)/;

/** The start of a line that holds only a command, in a list or after a prompt. */
const lineStart = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(?:\$[ \t]+)?$/;

/** What joins a command to the one before it. */
const joined = /^(?:[ \t]|\\\n)*(?:&&?|\|\|?|;)(?:[ \t]|\\\n)*$/;

/** The kinds of unit besides services, whose names are only whole with it. */
const otherKind =
  /\.(?:socket|timer|target|path|mount|automount|slice|scope|swap|device)$/;

/** A word that can only be a unit, even in a sentence. */
const unitFile =
  /^(["']?)[\w@.:\\*-]+\.(?:service|socket|timer|target|path|mount|automount|slice|scope)\1$/;

const unitWord = /^(["']?)[\w@.:\\*-]+\1$/;

/**
 * Whether these words are a `systemctl` command on the unit `name` matches,
 * after any `other` units.
 */
const actsOn = (words: ReadonlyArray<string>, name: RegExp, other: RegExp) => {
  const program = words.indexOf("systemctl");
  let verb = false;

  if (program === -1) {
    return false;
  }

  for (let index = program + 1; index < words.length; index++) {
    const word = words[index] ?? "";

    if (/^-./.test(word)) {
      if (takesValue.test(word)) {
        index++;
      }
    } else if (!verb) {
      if (!verbs.has(word)) {
        return false;
      }

      verb = true;
    } else if (name.test(word)) {
      return true;
    } else if (!other.test(word)) {
      return false;
    }
  }

  return false;
};

/** A line that opens a fence, which can be in a list or quote. */
const fenceStart =
  /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+|>[ \t]*)*(`{3,}(?=[^`]*$)|~{3,})/;

const fenceEnd = /^[ \t]*(?:>[ \t]*)*(`{3,}|~{3,})[ \t]*$/;

/** A line that code spans before it can't reach into. */
const blockStart = /^[ \t]*(?:$|(?:[-*+]|\d+[.)]|#{1,6})[ \t])/;

interface Range {
  readonly start: number;
  readonly end: number;
}

/**
 * The code spans between `start` and `end`. A span closes only on a run of as
 * many backticks as opened it, and a run that none closes is only text.
 */
const codeSpans = (text: string, { start, end }: Range): Array<Range> => {
  const runs = [...text.slice(start, end).matchAll(/`+/g)].map(
    ({ 0: run, index }) => ({
      at: start + index,
      length: run.length,
    }),
  );

  const byLength = Map.groupBy(runs, ({ length }) => length);
  // How many of each length are passed, so the search never goes back.
  const passed = new Map<number, number>();
  const spans: Array<Range> = [];
  let from = start;

  for (const run of runs) {
    if (run.at < from) {
      continue;
    }

    let slashes = run.at;

    while (slashes > from && text[slashes - 1] === "\\") {
      slashes--;
    }

    // An escaped backtick doesn't open a span, but the ones after it can.
    const length = run.length - ((run.at - slashes) % 2);
    const closing = byLength.get(length) ?? [];
    let next = passed.get(length) ?? 0;

    while ((closing[next]?.at ?? Infinity) <= run.at) {
      next++;
    }

    passed.set(length, next);

    const close = closing[next];

    if (close !== undefined) {
      spans.push({ start: run.at, end: close.at });
      from = close.at + length;
    }
  }

  return spans;
};

/** Where `text` is code in Markdown, in fences and code spans, in order. */
const codeIn = (text: string): ReadonlyArray<Range> => {
  const code: Array<Range> = [];
  let fence: { readonly start: number; readonly marks: string } | undefined;
  let block = 0;
  let at = 0;

  for (const line of text.split("\n")) {
    const next = at + line.length + 1;

    if (fence !== undefined) {
      if (fenceEnd.exec(line)?.[1]?.startsWith(fence.marks)) {
        code.push({ start: fence.start, end: at });
        fence = undefined;
        block = next;
      }
    } else {
      const marks = fenceStart.exec(line)?.[1];

      if (marks !== undefined || blockStart.test(line)) {
        code.push(...codeSpans(text, { start: block, end: at }));
        block = at;
      }

      if (marks !== undefined) {
        fence = { start: at, marks };
      }
    }

    at = next;
  }

  if (fence !== undefined) {
    return [...code, { start: fence.start, end: text.length }];
  }

  return [...code, ...codeSpans(text, { start: block, end: text.length })];
};

/**
 * Point the commands in `text` that name a user unit at the user's manager
 * and journal. Models often write them as if for a system unit, which shows
 * nothing, and so does running them as root, so `sudo` goes too. Everything
 * else stays as it is.
 */
export const correctUserUnit = (
  text: string,
  { unit, scope }: Pick<Event.Event, "unit" | "scope">,
): string => {
  if (unit === undefined || scope !== "user") {
    return text;
  }

  const service = unit.replace(/\.service$/, "");

  // `app` is also `app.service`, but `app.timer` is never `app.timer.service`.
  const names = otherKind.test(service)
    ? RegExp.escape(unit)
    : String.raw`${RegExp.escape(service)}(?:\.service)?`;

  // The whole name, so `app` isn't found in `app-helper` or `app.timer`.
  const name = String.raw`(?<quote>["']?)${names}\k<quote>(?!\.?[\w@:\\*/-])`;

  const startsWithName = new RegExp(`^${name}`);
  const isName = new RegExp(`^${name}$`);

  const journalUnit = new RegExp(
    String.raw`\s(?:-[a-zA-Z]*u${gap}*|--(?:user-)?unit(?:${gap}+|=))${name}`,
  );

  const shortFlag = new RegExp(
    String.raw`(?<=\s)-([a-zA-Z]*)u(${gap}*)(?=${name})`,
    "g",
  );

  const longFlag = new RegExp(
    String.raw`(?<=\s)--unit(?=(?:${gap}+|=)${name})`,
    "g",
  );

  const code = codeIn(text);
  let range = 0;
  let previousEnd = 0;
  let isLine = true;

  return text.replace(commandPattern, (command, offset: number) => {
    const before = text.slice(previousEnd, offset);
    const newline = before.lastIndexOf("\n");

    isLine =
      newline === -1 && previousEnd > 0
        ? isLine && joined.test(before)
        : lineStart.test(before.slice(newline + 1));
    previousEnd = offset + command.length;

    while ((code[range]?.end ?? Infinity) <= offset) {
      range++;
    }

    const words = command.match(/(?:(?!\\\n)\S)+/g) ?? [];

    // A plain word before the unit is another service in code, or on a line
    // that ends with the unit, but in a sentence it's only a word.
    const isCode =
      (code[range]?.start ?? Infinity) <= offset ||
      (isLine &&
        isName.test(words.findLast((word) => !word.startsWith("-")) ?? ""));

    const acts = actsOn(words, startsWithName, isCode ? unitWord : unitFile);
    const scoped = userFlag.test(command);

    if (
      !(acts || journalUnit.test(command)) ||
      systemFlag.test(command) ||
      elsewhere.test(command)
    ) {
      return command;
    }

    const asUser = command.replace(/^sudo(?:[ \t]|\\\n)+/, "");

    if (scoped) {
      return asUser;
    }

    return (acts ? asUser.replace("systemctl", "systemctl --user") : asUser)
      .replace(
        shortFlag,
        (_, flags: string, space: string) =>
          `${flags === "" ? "" : `-${flags} `}--user-unit${space || " "}`,
      )
      .replace(longFlag, "--user-unit");
  });
};
