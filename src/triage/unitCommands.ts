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
  /(?:\bsudo\s+)?\b(?:journalctl|systemctl)\b(?:\\\n|(?!\b(?:sudo\s+)?(?:journalctl|systemctl)\b)[^\n`|;&])*/g;

const verbs =
  "status|start|stop|restart|try-restart|reload|reload-or-restart|enable|disable|reenable|mask|unmask|edit|revert|cat|show|kill|clean|reset-failed|is-active|is-enabled|is-failed|list-dependencies";

/** Options around `systemctl`'s verb, such as `--no-pager` or `-n 50`. */
const options = String.raw`(?:\s+-\S+(?:\s+\d+)?)*`;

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

  const systemctl = new RegExp(
    String.raw`systemctl(?=${options}\s+(?:${verbs})${options}\s+${name})`,
  );

  const shortFlag = new RegExp(
    String.raw`(?<=\s)-([a-zA-Z]*)u\s*(?=${name})`,
    "g",
  );

  const longFlag = new RegExp(
    String.raw`(?<=\s)--unit(?=(?:\s+|=)${name})`,
    "g",
  );

  return text.replace(commandPattern, (command) => {
    const scoped = /\s--(?:user|system)(?=\s|$)/.test(command)
      ? command
      : command
          .replace(systemctl, "systemctl --user")
          .replace(shortFlag, (_, flags: string) =>
            flags === "" ? "--user-unit " : `-${flags} --user-unit `,
          )
          .replace(longFlag, "--user-unit");

    return scoped === command ? command : scoped.replace(/^sudo\s+/, "");
  });
};
