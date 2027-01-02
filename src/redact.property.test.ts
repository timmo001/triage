import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  makeRedact,
  redactGeneric,
  type Redaction,
  tokenize,
} from "./redact.js";

const names = { users: ["alex"], hosts: ["laptop"] };
const kept: Array<Redaction> = [];

/** Redaction with placeholders, and with the tokens a machine's collector uses. */
const redacts = [
  makeRedact(names),
  makeRedact(
    names,
    tokenize(new Uint8Array(32).fill(7), (redaction) => kept.push(redaction)),
  ),
];

const isNotBare = ({ kind, value }: Redaction) =>
  value === "" ||
  /<[a-z]+(:|>)/.test(value) ||
  /^[\s"'([{]/.test(value) ||
  (kind === "ip" ? /[\s"')\]}.,;]$/ : /[\s"')\]}.,;:]$/).test(value);

type Strings = ReturnType<typeof gen.string>;

/** Text of these characters. */
const text = (characters: string, minLength: number, maxLength: number) =>
  gen
    .array(gen.constantFrom(...characters.split("")), { minLength, maxLength })
    .map((drawn) => drawn.join(""));

const joined = (...parts: ReadonlyArray<Strings>): Strings =>
  gen.tuple(...parts).map((drawn) => drawn.join(""));

const repeated = (part: Strings, count: number, separator: string) =>
  gen
    .array(part, { minLength: count, maxLength: count })
    .map((parts) => parts.join(separator));

const lower = "abcdefghijklmnopqrstuvwxyz";
const digits = "0123456789";
const hex = "0123456789abcdef";
const mixed = `${lower}${lower.toUpperCase()}${digits}`;

const word = gen.oneOf(
  gen.constantFrom(
    "failed",
    "connect",
    "for",
    "from",
    "retry 3",
    "app.service:",
    "exit-code",
    "/usr/bin/app",
    "[12]",
    "a=b",
    "{}",
    "1.5.0",
    "10:42:07",
  ),
  text(`${lower}${digits}.-_/`, 1, 8),
);

const words = gen.array(word, { maxLength: 4 }).map((drawn) => drawn.join(" "));

/** What comes right before and after a secret in a log line. */
const before = gen.constantFrom(" ", "\n", "\t", " (", " [", ' "', " '", ", ");

const after = gen.oneOf(
  gen.constant(""),
  joined(
    gen.constantFrom(" ", "\n", ") ", "] ", '" ', "' ", ", ", ": "),
    words,
  ),
);

/** A secret, and how it's written in a line. */
interface Planted {
  readonly secrets: ReadonlyArray<string>;
  readonly written: string;
}

const bare = (secret: Strings) =>
  secret.map((value): Planted => ({ secrets: [value], written: value }));

const labelled = (
  label: Strings,
  separator: Strings,
  secret: Strings,
  quote: Strings = gen.constant(""),
) =>
  gen
    .tuple(label, separator, secret, quote)
    .map(([name, between, value, around]): Planted => ({
      secrets: [value],
      written: `${name}${between}${around}${value}${around}`,
    }));

const octet = gen.int({ min: 0, max: 255 }).map(String);

const hexOf = (minLength: number, maxLength = minLength) =>
  text(hex, minLength, maxLength);

const equals = gen.constantFrom("=", ": ", " = ", ":");
const password = text(`${mixed}!#$%&*+,-.;<>?^_|~`, 6, 20);

/** An address with its one run of zero groups left out, wherever that is. */
const shortIpv6 = gen
  .tuple(
    gen.array(hexOf(1, 4), { minLength: 1, maxLength: 6 }),
    gen.int({ min: 0, max: 6 }),
  )
  .map(([groups, split]) => {
    const at = Math.min(split, groups.length);

    return `${groups.slice(0, at).join(":")}::${groups.slice(at).join(":")}`;
  });

const kinds = {
  "credentials in a URL": gen
    .tuple(
      gen.constantFrom("https", "ssh", "git+https", "postgres"),
      text(mixed, 6, 12),
      text(`${mixed}!$%&*+,-.:;=_~`, 6, 20),
    )
    .map(([scheme, user, secret]) => ({
      secrets: [user, secret],
      written: `${scheme}://${user}:${secret}@example.com/repo`,
    })),
  "bearer tokens": labelled(
    gen.constantFrom("Bearer", "bearer", "Authorization: Bearer"),
    gen.constantFrom(" ", "  "),
    text(`${mixed}-._~+/=`, 6, 50),
  ),
  "passwords, tokens and API keys": labelled(
    gen.constantFrom(
      "password",
      "PASSWORD",
      "passwd",
      "secret",
      "token",
      "api_key",
      "api-key",
      "apikey",
      "auth",
      "Authorization",
      "private_key",
      "privateKey",
      "passphrase",
      "client_key",
    ),
    equals,
    password,
  ),
  "credentials after a scheme": labelled(
    gen.constantFrom(
      "Authorization: ",
      "authorization=",
      "Proxy-Authorization: ",
    ),
    gen.constantFrom("Basic ", "Digest ", "Token ", "ApiKey "),
    text(`${mixed}-._~+/`, 8, 40),
  ),
  "email addresses": bare(
    joined(
      text(`${mixed}_`, 1, 10),
      gen.constantFrom("", ".x", "+tag", "-y"),
      gen.constant("@"),
      text(lower, 1, 8),
      gen.constantFrom(".com", ".co.uk", ".my-host.org"),
    ),
  ),
  "home directories": text(`${mixed}._-`, 4, 12).map((name) => ({
    secrets: [`/home/${name}`],
    written: `/home/${name}/.config/app.json`,
  })),
  UUIDs: bare(
    joined(
      hexOf(8),
      gen.constant("-"),
      repeated(hexOf(4), 3, "-"),
      gen.constant("-"),
      hexOf(12),
    ),
  ),
  "MAC addresses": bare(
    gen.oneOf(
      repeated(hexOf(2), 6, ":"),
      repeated(hexOf(2), 6, "-"),
      repeated(hexOf(2), 6, "_"),
    ),
  ),
  "IPv4 addresses": bare(repeated(octet, 4, ".")),
  "IPv4 addresses with a port": repeated(octet, 4, ".").map((address) => ({
    secrets: [address],
    written: `${address}:8080`,
  })),
  "IPv4 addresses written with dashes": gen
    .tuple(
      gen.constantFrom("", "ip-"),
      repeated(octet, 4, "-"),
      gen.oneOf(
        gen.constantFrom(".ec2.internal", ".compute.example.com"),
        hexOf(32).map((id) => `.${id}.plex.direct`),
      ),
    )
    .map(([prefix, address, domain]) => ({
      secrets: [address],
      written: `${prefix}${address}${domain}`,
    })),
  "IPv6 addresses": bare(
    joined(
      gen.oneOf(repeated(hexOf(1, 4), 8, ":"), shortIpv6),
      gen.constantFrom("", "%eth0"),
    ),
  ),
  "long IDs": bare(hexOf(32, 64)),
  // Starting with + or - makes it a divider or a diff as much as a token
  "long tokens": bare(joined(text(mixed, 1, 1), text(`${mixed}+_-`, 39, 80))),
  "account IDs": bare(
    joined(
      gen.constantFrom("aB3", "Zz9", "7xQ"),
      text(mixed, 13, 30),
      gen.constantFrom("", "=", "=="),
    ),
  ),
  "serial numbers": labelled(
    gen.constantFrom(
      "serial",
      "Serial Number",
      "SerialNumber",
      "serial number",
    ),
    equals,
    text(`${mixed}-`, 6, 16),
  ),
  "Wi-Fi network names": labelled(
    gen.constantFrom("SSID", "ssid"),
    gen.constantFrom(" ", "=", ": "),
    text(mixed, 6, 16),
  ),
  "quoted Wi-Fi network names": labelled(
    gen.constantFrom("SSID", "ssid"),
    gen.constantFrom(" ", "=", ": "),
    gen.tuple(text(mixed, 3, 8), text(mixed, 3, 8)).map((of) => of.join(" ")),
    gen.constantFrom("'", '"'),
  ),
  "user names": bare(gen.constantFrom("alex", "Alex", "ALEX")),
  "host names": bare(gen.constantFrom("laptop", "Laptop")),
};

describe("redact", () => {
  for (const [kind, planted] of Object.entries(kinds)) {
    propTest(
      `never lets ${kind} through`,
      property(
        words,
        before,
        planted,
        after,
        (start, opening, { secrets, written }, end, cx) => {
          const around = `${start}${opening}${end}`.toLowerCase();

          // Nothing planted, just the same text by chance
          cx.assume(
            !secrets.some((secret) => around.includes(secret.toLowerCase())),
          );

          for (const redact of redacts) {
            const result = redact(`${start}${opening}${written}${end}`);

            for (const secret of secrets) {
              expect(result.toLowerCase()).not.toContain(secret.toLowerCase());
            }
          }
        },
      ),
    );
  }

  const sensitiveKey = gen.constantFrom(
    "password",
    "access_token",
    "clientSecret",
    "X-Api-Key",
    "Authorization",
    "serialNumber",
    "ssid",
    "private_key",
    "pwd",
  );

  propTest(
    "redacts JSON's values and leaves it parseable",
    property(
      words,
      before,
      // Those whose values have run on past a string's end, or started after
      // one's escape
      gen.oneOf(
        kinds["credentials in a URL"],
        kinds["bearer tokens"],
        kinds["passwords, tokens and API keys"],
        kinds["email addresses"],
        kinds["home directories"],
        kinds.UUIDs,
        kinds["IPv4 addresses"],
        kinds["long tokens"],
        kinds["serial numbers"],
        kinds["quoted Wi-Fi network names"],
      ),
      after,
      sensitiveKey,
      joined(text(`${mixed}"'\\{}[],: `, 0, 12), text(mixed, 8, 12)),
      gen.constantFrom(undefined, 2),
      gen.constantFrom(false, true),
      (start, opening, planted, end, key, value, indent, nested, cx) => {
        const around = `${start}${opening}${end}${key}`.toLowerCase();
        const secrets = [...planted.secrets, value];

        cx.assume(
          !secrets.some((secret) => around.includes(secret.toLowerCase())),
        );

        const log = {
          level: "error",
          said: `${start}${opening}${planted.written}${end}`,
          [key]: value,
          last: 2,
        };

        const line = JSON.stringify(
          nested ? { body: JSON.stringify(log), last: 2 } : log,
          null,
          indent,
        );

        for (const redact of redacts) {
          const result = JSON.parse(redact(line));
          const inner = nested ? JSON.parse(result.body) : result;

          expect(Object.keys(inner)).toEqual(Object.keys(log));
          expect([result.last, inner.last, inner.level]).toEqual([
            2,
            2,
            "error",
          ]);

          for (const secret of secrets) {
            expect(`${inner.said}\n${inner[key]}`.toLowerCase()).not.toContain(
              secret.toLowerCase(),
            );
          }
        }
      },
    ),
  );

  const existingMark = gen.constantFrom(
    "<ip>",
    "<ip:71d0a3c2e94b>",
    "<user:277dbbce2770>",
    "<serial:277dbbce2770>",
    "<ssid:d5ad97f2a8e5>",
    "<redacted>",
  );

  const markedValue = gen
    .tuple(
      gen.constantFrom("password", "token", "serial", "ssid", "SSID"),
      gen.constantFrom("=", ": ", " "),
      gen.constantFrom("", '"', "'"),
      existingMark,
      gen.constantFrom(" ", ""),
      text(mixed, 4, 10),
      gen.constantFrom(true, false),
    )
    .map(([label, sep, quote, mark, gap, extra, markFirst]): Planted => {
      const sepFor =
        label.toLowerCase() === "ssid" ? sep : sep === " " ? "=" : sep;

      const inner = markFirst
        ? `${mark}${gap}${extra}`
        : `${extra}${gap}${mark}`;

      return {
        secrets: [extra],
        written: `${label}${sepFor}${quote}${inner}${quote}`,
      };
    });

  propTest(
    "hides text around existing marks inside and outside quotes without eating the line",
    property(
      gen.constantFrom("password", "token", "serial", "ssid", "SSID"),
      gen.constantFrom("=", ": ", " "),
      gen.constantFrom("", '"', "'"),
      existingMark,
      gen.constantFrom(" ", ""),
      text(mixed, 6, 12),
      gen.constantFrom(true, false),
      (label, sep, quote, mark, gap, secret, markFirst) => {
        const sepFor =
          label.toLowerCase() === "ssid" ? sep : sep === " " ? "=" : sep;

        const inner = markFirst
          ? `${mark}${gap}${secret}`
          : `${secret}${gap}${mark}`;

        // Unquoted space-separated text stops at the space, so test gap="" when unquoted
        const value =
          quote === "" ? `${mark}${secret}` : `${quote}${inner}${quote}`;

        const line = `${label}${sepFor}${value} msg="hello" host="db"`;

        kept.length = 0;

        for (const redact of redacts) {
          const result = redact(line);

          expect(result).toContain(mark);
          expect(result.toLowerCase()).not.toContain(secret.toLowerCase());
          expect(result).toContain('msg="hello" host="db"');
          expect(redact(result)).toBe(result);
        }

        expect(kept.filter(isNotBare)).toEqual([]);
      },
    ),
  );

  propTest(
    "changes nothing when it redacts its own output, and keeps only bare values",
    property(
      words,
      before,
      gen.oneOf([...Object.values(kinds), markedValue]),
      after,
      gen.oneOf([...Object.values(kinds), markedValue]),
      sensitiveKey,
      gen.constantFrom("text", "JSON", "cut-short JSON", "a Python dictionary"),
      (start, opening, first, end, second, key, written) => {
        const said = `${start}${opening}${first.written}${end} ${second.written} msg="hello" host="db"`;
        const json = JSON.stringify({ said, [key]: second.written, last: 2 });

        const line = {
          text: said,
          JSON: json,
          "cut-short JSON": json.slice(0, -1),
          "a Python dictionary": `{'${key}': '${second.written}', 'said': '${said}'}`,
        }[written];

        kept.length = 0;

        for (const redact of redacts) {
          const once = redact(line);

          expect(redact(once)).toBe(once);
          // As the server does to a note with a machine's tokens in it
          expect(redactGeneric(once)).toBe(once);
        }

        expect(kept.filter(isNotBare)).toEqual([]);
      },
    ),
  );

  const unitType = gen.constantFrom(
    "service",
    "socket",
    "timer",
    "target",
    "mount",
    "automount",
    "scope",
    "slice",
    "path",
    "swap",
    "device",
  );

  // Without an "a", so never the user or host names that are redacted
  const name = gen
    .array(text(lower.replace("a", ""), 1, 6), { minLength: 1, maxLength: 3 })
    .map((parts) => parts.join("-"));

  propTest(
    "keeps unit names readable",
    property(
      words,
      gen.oneOf(
        name,
        // An instance that reads like the rest of an email address
        joined(
          name,
          gen.constant("@"),
          name,
          gen.constantFrom("", ".x", "\\x2d"),
        ),
        // One that reads like an address written with dashes
        joined(
          gen.constantFrom("", "usb@", "backup-"),
          repeated(octet, 4, "-"),
        ),
      ),
      unitType,
      gen.constantFrom("", ": Failed", " failed", ".d", ".d/override.conf"),
      (start, unit, type, end) => {
        for (const redact of redacts) {
          expect(redact(`${start} ${unit}.${type}${end}`)).toContain(
            `${unit}.${type}${end}`,
          );
        }
      },
    ),
  );
});
