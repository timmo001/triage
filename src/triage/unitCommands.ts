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
  /(?:\bsudo(?:\s|\\\n)+)?\b(?:journalctl|systemctl)\b(?:\\\n|(?!\b(?:sudo(?:\s|\\\n)+)?(?:journalctl|systemctl)\b)[^\n`|;&])*/g;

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

const elsewhere = /\s(?:-[a-zA-Z]*[HM]|--(?:host|machine)(?=[\s=]))/;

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

  // The whole name, so `app` isn't found in `app-helper` or `app.timer`.
  const name = String.raw`(?<quote>["']?)${RegExp.escape(unit.replace(/\.service$/, ""))}(?:\.service)?\k<quote>(?!\.?[\w@:\\*-])`;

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

  let previous = 0;
  let ticks = 0;

  return text.replace(commandPattern, (command, offset: number) => {
    const before = text.slice(previous, offset);

    previous = offset;
    ticks += before.match(/`+/g)?.length ?? 0;

    const words = command.match(/(?:(?!\\\n)\S)+/g) ?? [];

    // A plain word before the unit is another service in code, or on a line
    // that ends with the unit, but in a sentence it's only a word.
    const isCode =
      ticks % 2 === 1 ||
      (/^[ \t]*(?:\$[ \t]+)?$/.test(
        before.slice(before.lastIndexOf("\n") + 1),
      ) &&
        isName.test(words.findLast((word) => !word.startsWith("-")) ?? ""));

    const acts = actsOn(words, startsWithName, isCode ? unitWord : unitFile);
    const scoped = /\s--user(?=\s|$)/.test(command);

    if (
      !(acts || journalUnit.test(command)) ||
      /\s--system(?=\s|$)/.test(command) ||
      (scoped && elsewhere.test(command))
    ) {
      return command;
    }

    const asUser = command.replace(/^sudo(?:\s|\\\n)+/, "");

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
