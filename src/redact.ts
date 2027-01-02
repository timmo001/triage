import { createHmac } from "node:crypto";
import { Config, Context, Effect, FileSystem, Layer, Schema } from "effect";
import {
  aboutNetwork,
  folder,
  type Labels,
  redactJson,
  redactQuotedKeys,
  type Secrecy,
  wrong,
} from "./redactJson.js";

/**
 * The kinds of personal detail redaction replaces with a token, which this
 * machine can show again. Secrets, long IDs and home directories are never
 * kept, and stay plain placeholders.
 */
export const Kind = Schema.Literals([
  "email",
  "ip",
  "mac",
  "serial",
  "ssid",
  "user",
  "host",
  "device",
  "entity",
  "area",
  "floor",
  "home",
]);

export type Kind = typeof Kind.Type;

export const isKind = Schema.is(Kind);

/** A redacted value and the token that replaced it. */
export interface Redaction {
  readonly token: string;
  readonly kind: Kind;
  readonly value: string;
}

/**
 * What replaces a redacted value: a token such as `<ip:71d0a3c2e94b>` when this
 * machine keeps the values behind its tokens, or a plain placeholder such as
 * `<ip>` otherwise.
 */
export type Mark = (
  kind: Kind,
  value: string,
  /**
   * What to show for it, when that's only part of `value`, such as an entity
   * ID's object ID, which follows its domain where the token goes.
   */
  shown?: string,
) => string;

/** A plain placeholder, such as `<ip>`, which keeps nothing. */
export const placeholder: Mark = (kind) => `<${kind}>`;

/**
 * How long a token's hash is, in hex digits: 48 bits, so a server holding many
 * hosts' values won't see two different values share a token.
 */
const tokenLength = 12;

/**
 * How many tokens are kept to hand, so the hostname, program names and
 * addresses that come up in entry after entry aren't hashed again each time.
 */
const tokenCacheSize = 4096;

/**
 * Mark values with tokens made from `key`, so the same value always gets the
 * same token on this machine but can't be worked out from it elsewhere, and
 * pass each one to `remember`. Values are compared ignoring case.
 */
export const tokenize = (
  key: Uint8Array,
  remember: (redaction: Redaction) => void,
): Mark => {
  const tokens = new Map<string, string>();

  return (kind, value, shown = value) => {
    const input = `${kind}\0${value.toLowerCase()}`;
    let token = tokens.get(input);

    if (token === undefined) {
      const hash = createHmac("sha256", key)
        .update(input)
        .digest("hex")
        .slice(0, tokenLength);

      token = `<${kind}:${hash}>`;

      if (tokens.size >= tokenCacheSize) {
        tokens.clear();
      }

      tokens.set(input, token);
    }

    remember({ token, kind, value: shown });

    return token;
  };
};

type Rule = (text: string, mark: Mark) => string;

/**
 * Mark IPv4 addresses written with dashes in a host name, as Plex's
 * a-b-c-d.<id>.plex.direct or a cloud host's ip-a-b-c-d.internal, but not a
 * unit's instance or anything else followed by a unit type.
 */
export const redactDashedIps = (text: string, mark: Mark = placeholder) =>
  text.replace(
    /(?<![\w.@-])(ip-)?(\d{1,3}(?:-\d{1,3}){3})(?!\.(?:service|socket|timer|target|mount|automount|scope|slice|path|swap|device)\b)(?=\.[a-z0-9-]*[a-z])/gi,
    (match, prefix: string | undefined, address: string) =>
      address.split("-").every((octet) => Number(octet) <= 255)
        ? `${prefix ?? ""}${mark("ip", address)}`
        : match,
  );

/**
 * What earlier redaction left, whether a token or a placeholder, but not XML's
 * <ssid>...</ssid>.
 */
const marks = String.raw`<(?:(?:${Kind.literals.join("|")})(?::[0-9a-f]{${tokenLength}})?|redacted|uuid|id)>(?<!<ssid>(?=[^<]*</ssid))`;

const markOrText = new RegExp(`(${marks})`);

/** Strip surrounding quotes, brackets and trailing punctuation from a kept value. */
const bareValue = (value: string) =>
  value.replace(/^[\s"'([{]+|[\s"')\]}.,;:]+$/g, "");

/** Leading and trailing delimiter punctuation that stays readable around a mark. */
const delimiterEdges = /^([\s"'([{]*)(.*?)([\s"')\]}.,;:]*)$/s;

/** Matching outer quotes around a value, with optional trailing non-space text. */
const quotedOuter = /^(["'])(.*)\1(\S*)$/s;

const hidePart = (secrecy: Secrecy, part: string, mark: Mark): string => {
  const [, lead = "", core = "", trail = ""] = delimiterEdges.exec(part) ?? [];

  if (core === "") {
    return part;
  }

  return secrecy === "secret"
    ? `${lead}<redacted>${trail}`
    : `${lead}${mark(secrecy, core)}${trail}`;
};

const hideWithMarks = (secrecy: Secrecy, text: string, mark: Mark): string =>
  text
    .split(markOrText)
    .map((part, index) =>
      index % 2 === 1 ? part : hidePart(secrecy, part, mark),
    )
    .join("")
    .replace(/<redacted>(?:\s*<redacted>)+/g, "<redacted>");

/**
 * Cover a secret, or mark a serial number or network name. Marks already in it
 * stay as they are, and only what's around them is hidden.
 */
const hide = (secrecy: Secrecy, value: string, mark: Mark): string => {
  if (value.trim() === "") {
    return value;
  }

  if (!markOrText.test(value)) {
    if (secrecy === "secret") {
      return "<redacted>";
    }

    const core = bareValue(value);

    return core === "" ? value : mark(secrecy, core);
  }

  const quoted = quotedOuter.exec(value);

  if (quoted !== null) {
    const [, quote = "", inner = "", tail = ""] = quoted;

    return `${quote}${hideWithMarks(secrecy, inner, mark)}${quote}${tail === "" ? "" : hideWithMarks(secrecy, tail, mark)}`;
  }

  return hideWithMarks(secrecy, value, mark);
};

const fixed =
  (pattern: RegExp, replacement: string): Rule =>
  (text) =>
    text.replace(pattern, replacement);

const marked =
  (pattern: RegExp, kind: Kind): Rule =>
  (text, mark) =>
    text.replace(pattern, (value) => mark(kind, value));

/** Match `pattern` anywhere but inside a mark, which matches on its own. */
const outsideMarks = (pattern: RegExp) =>
  new RegExp(`${marks}|(?:${pattern.source})`, pattern.flags);

/** A label, its separator and then the value, as in `serial: ABC123`. */
const labelled = (pattern: RegExp, secrecy: Secrecy): Rule => {
  const outside = outsideMarks(pattern);

  return (text, mark) =>
    text.replace(
      outside,
      (match, label: string | undefined, separator: string) => {
        if (label === undefined) {
          return match;
        }

        const start = label.length + separator.length;

        return match.slice(0, start) + hide(secrecy, match.slice(start), mark);
      },
    );
};

/**
 * A labelled secret's value: a whole PEM key (encrypted or cut short), a YAML
 * block scalar, quoted (spaces and all), or up to a space.
 */
const secretValue = String.raw`(?:(?:["']?|[|>][+-]?\d*[ \t]*\n[ \t]*)-----BEGIN [^\n-]+-----[\s\S]*?(?:-----END [^\n-]+-----["']?|$)|[|>][+-]?\d*[ \t]*(?:\n(?:[ \t]+[^\n]*|[ \t]*(?=\n[ \t]+\S)))+|(["'])(?:\\.|(?!\3)[^\\\n])*\3\S*|\S+)`;

const secretSuffix = String.raw`(?:[_-]?(?:access[_-])?(?:key|value|hash))?`;

const secretName = String.raw`(?:password|passwd|passphrase|secret|token|(?:api|private|client)[_-]?key(?:[_-]?data)?)${secretSuffix}|pwd(?![ \t]*[=:][ \t]*${folder})`;

/** Command-line secret flag, such as `--password` or `--api-key`, excluding `wrong`. */
const cliFlag = String.raw`--?(?!(?:${wrong})[-_])(?:[a-z0-9]+[-_])?(?:password|passwd|passphrase|secret|token|(?:api|private|client)[_-]?key(?:[_-]?data)?)${secretSuffix}`;

/** An Authorization header's schemes that are followed by credentials. */
const scheme =
  "Basic|Digest|Token|Negotiate|NTLM|Hawk|OAuth|Api-?Key|DPoP|HOBA|JWT|Bot|PrivateToken|Signature|SharedKey(?:Lite)?|SCRAM-SHA-\\d+|AWS4-HMAC-SHA256";

/** A secret's name where a longer one in camel case ends. */
const camelName = String.raw`(?:Password|Passwd|Passphrase|Secret|Token|(?:Api|Private|Client)[_-]?[Kk]ey(?:[_-]?[Dd]ata)?)(?:(?:Access)?(?:Key|Value|Hash))?|Pwd(?![ \t]*[=:][ \t]*${folder})`;

/** Credentials: a list such as `username="x", realm="y"`, or a word. */
const parameter = String.raw`[\w-]+[ \t]*=[ \t]*(?:\\*"[^"\n]*"|[^\s,"']*)`;
const credentials = String.raw`${parameter}(?:[ \t]*,[ \t]*${parameter})*|[^\s"',]+`;

const schemeAndCredentials = new RegExp(
  String.raw`\b(auth(?:orization)?[ \t]*[=:][ \t]*(${scheme})[ \t]+)(${credentials})`,
  "gi",
);

const cliListArg = new RegExp(
  String.raw`((['"])(${cliFlag})\2[ \t]*,[ \t]*(['"]))(?!--?[\w-])((?:\\.|(?!\4)[^\\\n])*)(\4)`,
  "gi",
);

/** Those with a label, which say what the text after it is. */
const labels: ReadonlyArray<Rule> = [
  // Before the rest, which would take a quoted value's closing quote.
  (text, mark) =>
    redactQuotedKeys(text, (secrecy, value) => hide(secrecy, value, mark)),
  // Credentials in a URL, as in a private Git repository's address, even when
  // the password itself contains `@`.
  (text, mark) =>
    text.replace(
      /(?<=\b[a-z][a-z0-9+.-]*:\/\/)([^\s/]+)@/gi,
      (_, user: string) => `${hide("secret", user, mark)}@`,
    ),
  // HTTP Cookie and Set-Cookie headers.
  (text, mark) =>
    text.replace(
      /(^|[\s(])(?:(["'])((?:set-)?cookie[ \t]*:[ \t]*)((?:\\.|(?!\2)[^\\\n])*)(\2)|((?:set-)?cookie[ \t]*:[ \t]*)([^\n]+))/gim,
      (
        _,
        lead: string,
        quote: string | undefined,
        quotedHeader: string | undefined,
        quotedValue: string | undefined,
        close: string | undefined,
        header: string | undefined,
        value: string | undefined,
      ) =>
        quote !== undefined
          ? `${lead}${quote}${quotedHeader}${hide("secret", quotedValue ?? "", mark)}${close}`
          : `${lead}${header}${hide("secret", value ?? "", mark)}`,
    ),
  // Command-line flag in a quoted list, as in `['--password', 'x']`.
  (text, mark) =>
    text.replace(
      cliListArg,
      (
        _,
        before: string,
        _q1: string,
        _flag: string,
        _q2: string,
        value: string,
        close: string,
      ) => `${before}${hide("secret", value, mark)}${close}`,
    ),
  (text, mark) =>
    text.replace(
      /\bBearer\s+(\S+)/gi,
      (_, value: string) => `Bearer ${hide("secret", value, mark)}`,
    ),
  // "Authorization: Basic ...", whose scheme the next rule covers. In lower
  // case it may be a sentence, as in "authorization: token expired".
  (text, mark) =>
    text.replace(
      schemeAndCredentials,
      (match, start: string, name: string, value: string) =>
        /^[a-z]/.test(name) && /^[a-z]+[^\w=]*$/.test(value)
          ? match
          : start + hide("secret", value, mark),
    ),
  labelled(
    new RegExp(
      String.raw`\b(${secretName}|auth(?:orization)?)([ \t]*[=:][ \t]*)${secretValue}`,
      "gi",
    ),
    "secret",
  ),
  // Command-line flag followed by a space and its value, not `=`/`:` or the next flag.
  labelled(
    new RegExp(
      String.raw`(?<=^|[\s"'(\[])(${cliFlag})([ \t]+)(?![=:](?:\s|$)|--?[\w-])${secretValue}`,
      "gi",
    ),
    "secret",
  ),
  // A label that ends a longer name, such as access_token= or AWS_SECRET_ACCESS_KEY=.
  labelled(
    new RegExp(
      String.raw`(?<=_)(?<!(?<![a-z])(?:${wrong})_)(${secretName})([ \t]*[=:][ \t]*)${secretValue}`,
      "gi",
    ),
    "secret",
  ),
  // Uppercase environment names without an underscore, such as PGPASSWORD=.
  labelled(
    new RegExp(
      String.raw`(?<=\b(?!(?:${wrong})_?)[A-Z]{2,20})((?:PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN)(?:_(?:ACCESS_)?(?:KEY|VALUE|HASH))?)([ \t]*=[ \t]*)${secretValue}`,
      "g",
    ),
    "secret",
  ),
  // Or clientSecret:, but not an error's class, such as InvalidToken:.
  labelled(
    new RegExp(
      String.raw`(${camelName})(?<=\b(?!(?:${wrong})[A-Z])[a-z]\w{0,64}(?:${camelName}))([ \t]*[=:][ \t]*)${secretValue}`,
      "g",
    ),
    "secret",
  ),
  // Before addresses and the like, so the whole value is what's marked.
  labelled(
    new RegExp(
      String.raw`\b(serial(?:[ \t_-]*number)?)([ \t]*[=:][ \t]*)(?:(['"])(?:\\.|(?!\3)[^\\\n])*\3|["']?[^\s&"']+)`,
      "gi",
    ),
    "serial",
  ),
  // Not when a quote closes right after it, as a quoted key or value does.
  labelled(
    new RegExp(
      String.raw`\b(e?ssid\b|(?:[a-z0-9]+_)?e?ssid(?!\w*(?:${aboutNetwork})\b)\w*(?=[ \t]*[=:]))(?!\\*["'](?:[^\w\u0080-\uffff]|$))([ \t]*[=:]?[ \t]*)(?:(['"])(?:\\.|(?!\3)[^\\\n])*\3|["']?[^\s&"']+)`,
      "gi",
    ),
    "ssid",
  ),
];

/** Quick check for whether any labelled rule could match `text`. */
const hasLabel =
  /passw|passphrase|pwd|secret|token|(?:api|private|client)[^a-z]?key|auth|serial|ssid|bearer|cookie|:\/\//i;

const applyLabels: Rule = (text, mark) =>
  hasLabel.test(text)
    ? labels.reduce((result, rule) => rule(result, mark), text)
    : text;

const rules: ReadonlyArray<Rule> = [
  applyLabels,
  // An email address, but not a templated unit's name, such as
  // getty@tty1.service or sshd@3-10.0.0.1:22-10.0.0.2:51234.service, whose
  // instance can hold dots, colons and escapes before its unit type. It starts
  // where a word does, or right after another address.
  (text, mark) =>
    text.includes("@")
      ? text.replace(
          /(?:(?<![\w.+-])|(?<=@[\w.-]{1,255})(?=[.+]))[\w.+-]+@(?![\w.:\\@-]{0,255}\.(?:service|socket|timer|target|mount|automount|scope|slice|path|swap|device)(?![\w-]))[\w-]+(?:\.[\w-]+)*\.[\w-]+(?![\w-]|\.[\w-])/g,
          (value) => mark("email", value),
        )
      : text,
  (text) =>
    text.includes("/home/") ? text.replace(/\/home\/[^/\s]+/g, "~") : text,
  // Whatever it runs into, which may be more of an ID.
  fixed(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[0-9a-z]*/gi,
    "<uuid>",
  ),
  marked(/\b[0-9a-f]{2}([:_-])[0-9a-f]{2}(?:\1[0-9a-f]{2}){4}\b/gi, "mac"),
  marked(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "ip"),
  (text, mark) => redactDashedIps(text, mark),
  // An IPv6 address may be followed by a colon, as in "from <address>: ...",
  // just not by another group.
  marked(
    /(?<![\w:])(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}(?:%\w+)?(?!\w|:[0-9a-f:])/gi,
    "ip",
  ),
  (text, mark) =>
    text.includes("::")
      ? text.replace(
          /(?<![\w:])(?=[0-9a-f:]*[0-9a-f])(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?(?:%\w+)?(?!\w|:[0-9a-f:])/gi,
          (value) => mark("ip", value),
        )
      : text,
  fixed(/\b[0-9a-f]{32,}\b/gi, "<id>"),
  fixed(/\b[A-Za-z0-9+_-]{40,}={0,2}/g, "<redacted>"),
  // One of 40 or so that starts with +, where \b doesn't.
  (text) =>
    text.includes("+")
      ? text.replace(
          /(?<![\w+-])\+(?=[+-]?\w)(?:[\w+-]{39,}={0,2}|(?:[\w+-]{38}=|[\w+-]{37}==)(?![\w+=-]))/g,
          "+<redacted>",
        )
      : text,
  // Account and list IDs, such as a Google Tasks list's: 16 or more letters
  // and digits mixing upper and lower case and digits, which words don't.
  fixed(
    /\b(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{16,}={0,2}(?![\w+/-])/g,
    "<id>",
  ),
];

/**
 * A short word or number, as most of JSON's keys and values are, which only
 * the rules for names could match.
 */
const plainWord = /^[a-z0-9]{1,15}$/i;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const nameRule = (
  names: ReadonlyArray<string>,
  kind: Kind,
): ReadonlyArray<Rule> => {
  const wanted = names.filter((name) => name.length > 0);

  const pattern = outsideMarks(
    new RegExp(`\\b(?:${wanted.map(escape).join("|")})\\b`, "gi"),
  );

  return wanted.length === 0
    ? []
    : [
        (text, mark) =>
          text.replace(pattern, (value) =>
            value.startsWith("<") ? value : mark(kind, value),
          ),
      ];
};

/**
 * How text before JSON labels it, going by whether the rules take its opening
 * bracket as part of a value, which may be in quotes that are still open.
 */
const labelsOf: Labels = (before, bracket) => {
  if (before.trim() === "") {
    return undefined;
  }

  for (const next of [bracket, `${bracket}"`, `${bracket}'`]) {
    const shown = applyLabels(before + next, placeholder);

    if (!shown.endsWith(next)) {
      return /<redacted>[\\"']*$/.test(shown) ? "secret" : "other";
    }
  }

  return undefined;
};

/** Names that identify this machine or its people, replaced wherever they appear. */
export interface Identities {
  readonly users?: ReadonlyArray<string>;
  readonly hosts?: ReadonlyArray<string>;
}

/**
 * Remove secrets and personal details from text before it is stored or sent
 * anywhere: credentials, emails, home directories, UUIDs, account IDs and
 * other long IDs, MAC and IP addresses, serial numbers, Wi-Fi network names,
 * long token-like strings, and the given user and host names. Personal
 * details are marked with `mark`, plain placeholders unless given. Valid JSON
 * is redacted a string at a time, so it stays valid.
 */
export const makeRedact = (
  identities: Identities = {},
  mark: Mark = placeholder,
) => {
  const names = [
    ...nameRule(identities.users ?? [], "user"),
    ...nameRule(identities.hosts ?? [], "host"),
  ];

  const all = [...rules, ...names];

  const redact = (text: string): string =>
    redactJson(
      text,
      redact,
      (secrecy, value) => hide(secrecy, value, mark),
      labelsOf,
    ) ??
    (plainWord.test(text) ? names : all).reduce(
      (result, rule) => rule(result, mark),
      text,
    );

  return redact;
};

export type Redact = ReturnType<typeof makeRedact>;

/**
 * Redacts text with the rules alone, without any machine's names or tokens,
 * for text that reaches the server from elsewhere, such as notes.
 */
export const redactGeneric: Redact = makeRedact();

/** The first and last UIDs systemd gives regular users. */
const userIds = { min: 1000, max: 60_000 } as const;

/** Parse regular users' names from the lines of `/etc/passwd`. */
export const regularUsers = (passwd: string): ReadonlyArray<string> =>
  passwd.split("\n").flatMap((line) => {
    const [name = "", , uid = ""] = line.split(":");
    const id = Number(uid);

    return name !== "" && id >= userIds.min && id <= userIds.max ? [name] : [];
  });

/**
 * Where this machine keeps the key redaction tokens are made with and the
 * values behind them. Neither ever leaves it.
 */
export class RedactionVault extends Context.Service<
  RedactionVault,
  {
    readonly key: Effect.Effect<Uint8Array, { readonly message: string }>;
    remember(
      redactions: ReadonlyArray<Redaction>,
    ): Effect.Effect<void, { readonly message: string }>;
  }
>()("triage/RedactionVault") {}

/** How often newly seen tokens' values are written to the vault. */
const rememberEvery = "5 seconds";

/**
 * This machine's hostname and regular user names, plus any other names in
 * `$TRIAGE_REDACT_NAMES` (comma-separated).
 */
const identities = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  const read = (file: string) =>
    fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));

  const passwd = yield* read("/etc/passwd");
  const hostname = (yield* read("/proc/sys/kernel/hostname")).trim();

  const names = yield* Config.String("TRIAGE_REDACT_NAMES").pipe(
    Config.withDefault(""),
  );

  return {
    hostname,
    users: [
      ...regularUsers(passwd),
      ...names.split(",").map((name) => name.trim()),
    ],
  };
});

/**
 * Redacts text with this machine's hostname and regular user names added to
 * the rules, plus any other names in `$TRIAGE_REDACT_NAMES` (comma-separated),
 * such as a GitHub account. Everything triage stores or sends anywhere goes
 * through it. Personal details become tokens, whose values go to the vault.
 */
export class Redactor extends Context.Service<
  Redactor,
  {
    readonly redact: Redact;
    /**
     * Redacts like `redact`, and another machine's hostname too, for a
     * journal from a machine other than this one, such as a Home Assistant
     * app's host.
     */
    readonly withHost: (hostname: string) => Redact;
    /** Marks a personal detail found by other rules, such as Home Assistant's names. */
    readonly mark: Mark;
  }
>()("triage/Redactor") {
  /**
   * Plain placeholders, keeping nothing, for text whose tokens nothing could
   * show, such as notes an admin sends to another machine's server.
   */
  static readonly layerPlain = Layer.effect(
    Redactor,
    Effect.gen(function* () {
      const { users, hostname } = yield* identities;

      return Redactor.of({
        redact: makeRedact({ users, hosts: [hostname] }),
        withHost: (other) => makeRedact({ users, hosts: [hostname, other] }),
        mark: placeholder,
      });
    }),
  );

  static readonly layer = Layer.effect(
    Redactor,
    Effect.gen(function* () {
      const vault = yield* RedactionVault;
      const { users, hostname } = yield* identities;

      // Values seen since they were last written, and every token written.
      const pending = new Map<string, Redaction>();
      const remembered = new Set<string>();

      const flush = Effect.suspend(() => {
        const batch = [...pending.values()];

        pending.clear();

        return vault.remember(batch).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              for (const { token } of batch) {
                remembered.add(token);
              }
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning(
              `Couldn't keep the values behind redaction tokens: ${error.message}`,
            ),
          ),
        );
      });

      const mark = yield* vault.key.pipe(
        Effect.map((key) =>
          tokenize(key, (redaction) => {
            if (!remembered.has(redaction.token)) {
              pending.set(redaction.token, redaction);
            }
          }),
        ),
        Effect.catch((error) =>
          Effect.logWarning(
            `Redacting with plain placeholders, as the redaction key couldn't be read: ${error.message}`,
          ).pipe(Effect.as(placeholder)),
        ),
      );

      yield* flush.pipe(
        Effect.delay(rememberEvery),
        Effect.forever,
        Effect.forkScoped,
      );

      yield* Effect.addFinalizer(() => flush);

      return Redactor.of({
        redact: makeRedact({ users, hosts: [hostname] }, mark),
        withHost: (other) =>
          makeRedact({ users, hosts: [hostname, other] }, mark),
        mark,
      });
    }),
  );
}
