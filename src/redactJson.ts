/**
 * Redacting JSON, and text with quoted keys like it, by what each key names.
 * A value goes by its key, and every other string is redacted on its own, so
 * JSON still parses afterwards.
 */
import type { Mark } from "./redact.js";

/** What a key says its value is. */
type Secrecy = "secret" | "serial" | "ssid";

const secretKey =
  /(?:password|passwd|secret|token|api_?key|(?:^|_)o?auth(?:orization)?)s?(?:_(?:access_)?(?:key|value|hash))?_*$/;

const serialKey = /(?:^|_)serials?(?:_?(?:number|num|no|nr))?_*$/;

const ssidKey = /(?:^|_)e?ssid/;

/** Anything a key must hold to be worth a closer look. */
const mayBeLabelled =
  /password|passwd|secret|token|api[^a-z]?key|auth|serial|ssid/i;

/** What a key's value is, such as a secret for `access_token` or `clientSecret`. */
const secrecyOf = (key: string): Secrecy | undefined => {
  if (!mayBeLabelled.test(key)) {
    return undefined;
  }

  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .toLowerCase();

  return secretKey.test(words)
    ? "secret"
    : serialKey.test(words)
      ? "serial"
      : ssidKey.test(words)
        ? "ssid"
        : undefined;
};

const hide = (secrecy: Secrecy, value: string, mark: Mark) =>
  value.trim() === ""
    ? value
    : secrecy === "secret"
      ? "<redacted>"
      : mark(secrecy, value);

/** A number of `tokens` is how many there are, but a `token` may be a PIN. */
const isCount = (key: string) => /(?:token|secret|password)s$/i.test(key);

/** A label at the end of a string, whose value is what comes next. */
const openLabel =
  /\b(?:(?<secret>Bearer\s+|(?:password|passwd|secret|token|api[_-]?key|auth(?:orization)?)\s*[=:]\s*)|(?<serial>serial(?:\s*number)?\s*[=:]\s*)|(?<ssid>ssid\s*[=:]?\s*))$/i;

/** The same, with the start of a value after it, in quotes that are still open or not. */
const openValue =
  /\b(?:Bearer\s+|(?:password|passwd|secret|token|api[_-]?key|auth(?:orization)?|serial(?:\s*number)?)\s*[=:]\s*|ssid\s*[=:]?\s*)(?:\S*|(["'])(?:(?!\1)[^\n])*)$/i;

/** How much of a text's end is searched for a label. */
const tail = 200;

const openAtEnd = (text: string, whole: boolean): Secrecy | undefined => {
  const match = openLabel.exec(text.slice(-tail));

  if (match === null || (whole && text.trimStart().length > match[0].length)) {
    return undefined;
  }

  return match.groups?.secret !== undefined
    ? "secret"
    : match.groups?.serial !== undefined
      ? "serial"
      : "ssid";
};

const jsonToken = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\],:]|[^\s{}[\],:"]+/g;

/** Redact valid JSON, leaving its layout as it was. */
const redactValid = (
  json: string,
  redact: (text: string) => string,
  mark: Mark,
): string => {
  interface Level {
    readonly array: boolean;
    /** What everything inside is, from the key it's under. */
    readonly secrecy: Secrecy | undefined;
  }

  const levels: Array<Level> = [];
  let level: Level = { array: true, secrecy: undefined };
  let key: string | undefined;
  // A label that ended the last value, as in ["password:", "..."]
  let open: Secrecy | undefined;
  let result = "";
  let copied = 0;

  for (const match of json.matchAll(jsonToken)) {
    const [token] = match;

    const inherited =
      (key === undefined ? undefined : secrecyOf(key)) ?? level.secrecy;

    switch (token) {
      case "{":
      case "[":
        levels.push(level);
        level = {
          array: token === "[",
          // A serial port's settings aren't a serial number
          secrecy:
            token === "{" && inherited === "serial" ? undefined : inherited,
        };
        key = undefined;
        continue;
      case "}":
      case "]":
        level = levels.pop() ?? level;
        key = undefined;
        open = undefined;
        continue;
      case ",":
        key = undefined;
        continue;
      case ":":
      case "true":
      case "false":
      case "null":
        continue;
    }

    const quoted = token.startsWith('"');

    const value = !quoted
      ? token
      : token.includes("\\")
        ? String(JSON.parse(token))
        : token.slice(1, -1);

    let shown: string;

    if (!level.array && key === undefined) {
      key = value;
      shown = redact(value);
    } else {
      const secrecy = inherited ?? open;

      shown =
        secrecy === undefined || (!quoted && key !== undefined && isCount(key))
          ? redact(value)
          : hide(secrecy, value, mark);

      open = quoted ? openAtEnd(value, !level.array) : undefined;
    }

    if (shown !== value) {
      result += json.slice(copied, match.index) + JSON.stringify(shown);
      copied = match.index + token.length;
    }
  }

  return result + json.slice(copied);
};

const isJson = (text: string) => {
  try {
    JSON.parse(text);

    return true;
  } catch {
    return false;
  }
};

/**
 * Redact text that is or holds a JSON object, or is a JSON array, or nothing
 * when it has none. `redact` is given each string and the text around it.
 */
export const redactJson = (
  text: string,
  redact: (text: string) => string,
  mark: Mark,
): string | undefined => {
  const start = /^\s*\[\s*["{[]/.test(text)
    ? text.indexOf("[")
    : text.indexOf("{");

  const end =
    start === -1 ? -1 : text.lastIndexOf(text[start] === "[" ? "]" : "}") + 1;

  if (end <= start) {
    return undefined;
  }

  const json = text.slice(start, end);

  if (!isJson(json)) {
    return undefined;
  }

  const before = text.slice(0, start);
  const after = text.slice(end);

  // The JSON is a secret itself, as in `token: {...}`, spaces and all
  if (openAtEnd(before, false) === "secret") {
    return redact(`${before}<redacted>${after}`);
  }

  // Or it's only part of a label's value
  if (
    openValue.test(before.slice(-tail)) ||
    (before.length > tail && !/\s/.test(before.slice(-tail)))
  ) {
    return undefined;
  }

  return redact(before) + redactValid(json, redact, mark) + redact(after);
};

/** A quoted key and its separator, at any depth of escaping. */
const quotedKey = /(?<!\\)(\\*)(["'])([^"'\\\n]{1,64})\1\2\s*(?::|=>?)\s*/g;

const openingQuote = /[bu]?(\\*)(["'])/iy;
const bareValue = /[^\s,;{}[\]()"'\\]+/y;

/**
 * Where a quoted value ends, given how many backslashes its quotes have: an
 * escaped quote inside it has more.
 */
const closingQuote = (
  text: string,
  from: number,
  quote: string,
  slashes: number,
) => {
  for (
    let at = text.indexOf(quote, from);
    at !== -1;
    at = text.indexOf(quote, at + 1)
  ) {
    let found = 0;

    while (at - found > from && text[at - found - 1] === "\\") {
      found++;
    }

    if (found < slashes || found % (2 * (slashes + 1)) === slashes) {
      return at - Math.min(found, slashes);
    }
  }

  return -1;
};

/** Where the bracket opened at `from` is closed, or the text's end. */
const closingBracket = (text: string, from: number) => {
  let depth = 0;

  for (let at = from; at < text.length; at++) {
    const character = text[at];

    if (character === "{" || character === "[") {
      depth++;
    } else if ((character === "}" || character === "]") && --depth === 0) {
      return at + 1;
    }
  }

  return text.length;
};

/**
 * Redact the values of quoted keys in text that isn't valid JSON, such as a
 * Python dictionary or JSON that was cut short.
 */
export const redactQuotedKeys = (text: string, mark: Mark): string => {
  if (!mayBeLabelled.test(text)) {
    return text;
  }

  let result = "";
  let copied = 0;

  const replace = (from: number, to: number, shown: string) => {
    result += text.slice(copied, from) + shown;
    copied = to;
    quotedKey.lastIndex = to;
  };

  quotedKey.lastIndex = 0;

  for (
    let match = quotedKey.exec(text);
    match !== null;
    match = quotedKey.exec(text)
  ) {
    const [found, slashes = "", quote = "", key = ""] = match;
    const secrecy = secrecyOf(key);

    if (secrecy === undefined) {
      continue;
    }

    const from = match.index + found.length;

    openingQuote.lastIndex = from;

    const opening = openingQuote.exec(text);

    if (opening !== null) {
      const start = from + opening[0].length;
      const depth = opening[1]?.length ?? 0;
      const closing = closingQuote(text, start, opening[2] ?? "", depth);
      const end = closing === -1 ? text.length : closing;

      // Past the closing quote too, so it isn't read as opening a key
      const after =
        closing === -1 ? end : text.indexOf(opening[2] ?? "", end) + 1;

      replace(
        start,
        after,
        hide(secrecy, text.slice(start, end), mark) + text.slice(end, after),
      );
      continue;
    }

    const bracket = text[from];

    if (bracket === "[" || (bracket === "{" && secrecy !== "serial")) {
      const end = closingBracket(text, from);

      if (/^.\s*.?$/s.test(text.slice(from, end))) {
        continue;
      }

      replace(
        from,
        end,
        `${slashes}${quote}${hide(secrecy, text.slice(from, end), mark)}${slashes}${quote}`,
      );
      continue;
    }

    bareValue.lastIndex = from;

    const bare = bareValue.exec(text)?.[0];

    if (
      bare !== undefined &&
      !/^(?:null|none|nil|undefined|true|false)$/i.test(bare) &&
      !(isCount(key) && /^\d+$/.test(bare))
    ) {
      replace(
        from,
        from + bare.length,
        `${slashes}${quote}${hide(secrecy, bare, mark)}${slashes}${quote}`,
      );
    }
  }

  return result + text.slice(copied);
};
