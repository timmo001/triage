/**
 * Redacting JSON, and text with quoted keys like it, by what each key names.
 * A value goes by its key, and every other string is redacted on its own, so
 * JSON still parses afterwards.
 */
/** What a key says its value is. */
export type Secrecy = "secret" | "serial" | "ssid";

/** Covers a secret, or marks a serial number or network name. */
export type Hide = (secrecy: Secrecy, value: string) => string;

/** An `auth` object isn't a secret itself, but a string or list is. */
type Named = Secrecy | "auth";

const secretKey =
  /(?:(?:password|passwd|passphrase|secret|token|(?:api|private|client)_?key(?:_?data)?|(?:^|_)pwd|(?:^|_)o?authorization|(?:^|_)(?:set_)?cookie)s?(?:_(?:access_)?(?:key|value|hash))?|(?:^|_)o?auths?_(?:access_)?(?:key|value|hash))_*$/;

const authKey = /(?:^|_)o?auths?_*$/;

/** A secret's shorter names, which only say so inside an `auth` object. */
const secretInAuth =
  /^(?:pass|keys?|credentials?|bearer|basic|code|pin|t?otp|session|cookies?|jwt|signature|digest|refresh|access)$/i;

const serialKey = /(?:^|_)serials?(?:_?(?:number|num|no|nr))?_*$/;

/** How names end that are only about a network, as in `ssid_hidden`. */
export const aboutNetwork =
  "hidden|visible|visibility|broadcast|enabled|count|total|index|length|len|status|state";

const ssidKey = new RegExp(
  String.raw`(?:^|_)e?ssid(?!\w*(?:${aboutNetwork})_*$)`,
);

/** Anything a key must hold to be worth a closer look. */
const mayBeLabelled =
  /passw|passphrase|pwd|secret|token|(?:api|private|client)[^a-z]?key|auth|serial|ssid|cookie/i;

/** Names that are about an error, not what a token is, as in `invalid_token`. */
export const wrong = "invalid|bad|missing|expired|unexpected|unknown|wrong|no";

const wrongKey = new RegExp(`^_*(?:${wrong})_`);

const wordsOf = (key: string) =>
  key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .toLowerCase();

/** What a key's value is, such as a secret for `access_token` or `clientSecret`. */
const secrecyOf = (key: string): Named | undefined => {
  if (key.includes("<") || !mayBeLabelled.test(key)) {
    return undefined;
  }

  const words = wordsOf(key);

  return secretKey.test(words)
    ? "secret"
    : authKey.test(words)
      ? "auth"
      : serialKey.test(words)
        ? "serial"
        : ssidKey.test(words)
          ? "ssid"
          : undefined;
};

/** A number of `tokens` is how many there are, but a `token` may be a PIN. */
const isCount = (key: string) =>
  /(?:token|secret|password|cookie)s$/i.test(key);

/** What a folder starts with, as `pwd` is the working directory too. */
export const folder = String.raw`(?:\\*["'])?(?:[/~]|[a-z]:(?:[\\/]|$))`;

const startsFolder = new RegExp(`^${folder}`, "i");

const isFolder = (key: string, value: string) =>
  /pwd$/i.test(key) && startsFolder.test(value);

/**
 * The label a list's item is for the next one, when it's nothing else, as in
 * ["password:", "..."] or ["--token", "..."].
 */
const labelOf = (item: string): string | undefined => {
  const match =
    /^\s*(?:--?([\w-]+)|([\w-]+(?:\s+number)?)\s*[=:]|(Bearer)\s)\s*$/i.exec(
      item,
    );

  const label = match?.[1] ?? match?.[2] ?? (match?.[3] && "token");

  return label === undefined || wrongKey.test(wordsOf(label))
    ? undefined
    : label;
};

const jsonToken = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\],:]|[^\s{}[\],:"]+/g;

/** A JSON string token's text. */
const textOf = (token: string) =>
  token.includes("\\") ? String(JSON.parse(token)) : token.slice(1, -1);

/**
 * What objects such as {"name": "password", "value": "..."} call their value,
 * by the index of their opening bracket in `tokens`.
 */
const namedValues = (tokens: ReadonlyArray<string>) => {
  const named = new Map<number, string>();
  const open: Array<number> = [];

  for (const [index, token] of tokens.entries()) {
    if (token === "{" || token === "[") {
      open.push(index);
    } else if (token === "}" || token === "]") {
      open.pop();
    } else if (
      (token === '"name"' || token === '"key"') &&
      tokens[index + 1] === ":"
    ) {
      const value = tokens[index + 2] ?? "";
      const name = value.startsWith('"') ? textOf(value) : "";

      if (secrecyOf(name) !== undefined) {
        named.set(open.at(-1) ?? 0, name);
      }
    }
  }

  return named;
};

/**
 * What everything inside an object is, from its own key and what it's in. An
 * `auth` object holds settings too, and a serial port's aren't a serial number.
 */
const settingsIn = (
  own: Named | undefined,
  secrecy: Named | undefined,
  outer: Named | undefined,
) => {
  const inside = own === "auth" || own === "serial" ? (outer ?? own) : secrecy;

  return inside === "serial" ? undefined : inside;
};

/** Redact valid JSON, leaving its layout as it was. */
const redactValid = (
  json: string,
  redact: (text: string) => string,
  hide: Hide,
): string => {
  interface Level {
    readonly list: boolean;
    /** What everything inside is, from the key it's under. */
    readonly within: Named | undefined;
    /** What its `value` is called, when another key says. */
    readonly valueName: string | undefined;
  }

  const matches = [...json.matchAll(jsonToken)];
  const named = namedValues(matches.map(([token]) => token));
  const levels: Array<Level> = [];
  let level: Level = { list: true, within: undefined, valueName: undefined };
  // What the next value is called: its key, or the item before it in a list
  let label: string | undefined;
  let result = "";
  let copied = 0;

  for (const [index, match] of matches.entries()) {
    const [token] = match;

    if (token === ":" || token === ",") {
      continue;
    }

    if (token === "}" || token === "]") {
      level = levels.pop() ?? level;
      label = undefined;
      continue;
    }

    const own = label === undefined ? undefined : secrecyOf(label);

    const secrecy =
      own ??
      (level.within === "auth" && secretInAuth.test(label ?? "")
        ? "secret"
        : level.within);

    if (token === "{" || token === "[") {
      const list = token === "[";

      levels.push(level);
      level = {
        list,
        within: list
          ? own === "auth"
            ? "secret"
            : secrecy
          : settingsIn(own, secrecy, level.within),
        valueName: named.get(index),
      };
      label = undefined;
      continue;
    }

    if (/^[tfn]/.test(token)) {
      label = undefined;
      continue;
    }

    const quoted = token.startsWith('"');
    const value = quoted ? textOf(token) : token;

    let shown: string;

    if (!level.list && label === undefined) {
      label = (value === "value" ? level.valueName : undefined) ?? value;
      shown = redact(value);
    } else {
      const hidden = own === "auth" ? "secret" : secrecy;

      shown =
        hidden === undefined ||
        hidden === "auth" ||
        (label !== undefined &&
          (quoted ? isFolder(label, value) : isCount(label)))
          ? redact(value)
          : hide(hidden, value);

      label = quoted && level.list ? labelOf(value) : undefined;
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

/** How text before JSON labels it: as a secret or part of one, or as something else. */
export type Labels = (
  before: string,
  bracket: string,
) => "secret" | "other" | undefined;

/**
 * Redact text that is or holds a JSON object or array, or nothing when it has
 * none. `redact` is given each string and the text around it.
 */
export const redactJson = (
  text: string,
  redact: (text: string) => string,
  hide: Hide,
  labels: Labels,
): string | undefined => {
  const object = text.indexOf("{");
  const list = text.search(/\[\s*["{[]/);

  const starts =
    list !== -1 && (object === -1 || list < object) ? [list, object] : [object];

  for (const start of starts) {
    const bracket = text.charAt(start);
    const end = text.lastIndexOf(bracket === "[" ? "]" : "}") + 1;

    if (start === -1 || end <= start) {
      continue;
    }

    const json = text.slice(start, end);

    if (!isJson(json)) {
      continue;
    }

    const before = text.slice(0, start);
    const after = text.slice(end);
    const labelled = labels(before, bracket);

    if (labelled === "other") {
      return undefined;
    }

    // All of it is hidden, spaces too, so any word will do in its place
    return labelled === "secret"
      ? redact(`${before}x${after}`)
      : redact(before) + redactValid(json, redact, hide) + redact(after);
  }

  return undefined;
};

/** A quoted key and its separator, at any depth of escaping. */
const quotedKey = /(?<!\\)(\\*)(["'])([^"'\\\n<>]{1,64})\1\2\s*(?::|=>?)\s*/g;

const openingQuote = /(?:[rbfu]{1,2})?(\\*)(?:("""|''')|(["']))/iy;
const shortString = /\\*["']([^"'\\\n]{1,64})\\*["']/y;
const bareValue = /[^\s,;{}[\]()"'\\]+/y;

const nameKeyAhead =
  /(?<!\\)(\\*)(["'])(?:name|key)\1\2\s*(?::|=>?)\s*\\*["']([^"'\\\n]{1,64})\\*["']/;

/** Enough of a value to see whether it's a folder. */
const folderLength = 8;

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

/**
 * Where the bracket opened at `from` is closed, or the text's end. Those in
 * quotes don't count. Pass `initialDepth = 1` when already inside the bracket.
 */
const closingBracket = (text: string, from: number, initialDepth = 0) => {
  let depth = initialDepth;
  let slashes = 0;

  for (let at = from; at < text.length; at++) {
    const character = text.charAt(at);

    if (character === "\\") {
      slashes++;
      continue;
    }

    if (character === '"' || character === "'") {
      const triple =
        slashes === 0 && text.startsWith(character.repeat(3), at)
          ? character.repeat(3)
          : character;

      const closing = closingQuote(text, at + triple.length, triple, slashes);

      if (closing === -1) {
        return text.length;
      }

      at = text.indexOf(triple, closing) + triple.length - 1;
    } else if ("{[(".includes(character)) {
      depth++;
    } else if ("}])".includes(character) && --depth === 0) {
      return at + 1;
    }

    slashes = 0;
  }

  return text.length;
};

/**
 * Redact the values of quoted keys in text that isn't valid JSON, such as a
 * Python dictionary or JSON that was cut short.
 */
export const redactQuotedKeys = (text: string, hide: Hide): string => {
  if (!mayBeLabelled.test(text)) {
    return text;
  }

  let result = "";
  let copied = 0;
  // Where the last `auth` object ends
  let authEnd = 0;
  // What `value` is called in the current `{...}`, and where that object ends
  let named: string | undefined;
  let namedEnd = 0;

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
    const from = match.index + found.length;

    if (match.index >= namedEnd) {
      named = undefined;
    }

    if (key === "value" && named === undefined) {
      namedEnd = closingBracket(text, from, 1);
      named = nameKeyAhead.exec(text.slice(from, namedEnd))?.[3] ?? "";
    }

    const label = (key === "value" && named ? named : undefined) ?? key;

    const secrecy =
      match.index < authEnd && secretInAuth.test(label)
        ? "secret"
        : secrecyOf(label);

    if (key === "name" || key === "key") {
      shortString.lastIndex = from;

      const candidate = shortString.exec(text)?.[1];

      if (candidate !== undefined && secrecyOf(candidate) !== undefined) {
        named = candidate;
        namedEnd = closingBracket(text, from, 1);
      }
    }

    if (
      secrecy === undefined ||
      isFolder(label, text.slice(from, from + folderLength))
    ) {
      continue;
    }

    const bracket = text.charAt(from);

    if (bracket === "{" && (secrecy === "serial" || secrecy === "auth")) {
      if (secrecy === "auth" && from >= authEnd) {
        authEnd = closingBracket(text, from);
      }

      continue;
    }

    const kind = secrecy === "auth" ? "secret" : secrecy;

    openingQuote.lastIndex = from;

    const opening = openingQuote.exec(text);

    if (opening !== null) {
      const start = from + opening[0].length;
      const depth = opening[1]?.length ?? 0;
      const openQuote = opening[2] ?? opening[3] ?? "";
      const closing = closingQuote(text, start, openQuote, depth);
      const end = closing === -1 ? text.length : closing;

      // Past the closing quote too, so it isn't read as opening a key
      const after =
        closing === -1 ? end : text.indexOf(openQuote, end) + openQuote.length;

      replace(
        start,
        after,
        hide(kind, text.slice(start, end)) + text.slice(end, after),
      );
      continue;
    }

    // Brackets and bare values are left unquoted when already redacted
    const quoted = (value: string) => {
      const shown = hide(kind, value);

      if (shown !== value) {
        replace(
          from,
          from + value.length,
          `${slashes}${quote}${shown}${slashes}${quote}`,
        );
      }
    };

    if ("{[(".includes(bracket) && bracket !== "") {
      const value = text.slice(from, closingBracket(text, from));

      if (!/^.\s*(?:null|none)?\s*[}\])]?$/is.test(value)) {
        quoted(value);
      }

      continue;
    }

    bareValue.lastIndex = from;

    const bare = bareValue.exec(text)?.[0];

    if (
      bare !== undefined &&
      !/^(?:null|none|nil|undefined|true|false)$/i.test(bare) &&
      !(isCount(label) && /^\d+$/.test(bare))
    ) {
      quoted(bare);
    }
  }

  return result + text.slice(copied);
};
