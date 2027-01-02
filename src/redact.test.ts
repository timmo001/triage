import { describe, expect, test } from "bun:test";
import { Fingerprint } from "@timmo001/effect-triage";
import { makeRedact, type Redaction, tokenize } from "./redact.js";

const names = { users: ["alex"], hosts: ["laptop"] };
const plain = makeRedact(names);

const tokens = makeRedact(
  names,
  tokenize(new Uint8Array(32).fill(7), () => {}),
);

/** Redacts with both marks, which must only differ in their tokens' hashes. */
const redact = (text: string) => {
  const result = plain(text);

  expect(tokens(text).replace(/:[0-9a-f]{12}>/g, ">")).toBe(
    result.replace(/:[0-9a-f]{12}>/g, ">"),
  );

  return result;
};

describe("redact", () => {
  test.each([
    ["password=hunter2 token: abc", "password=<redacted> token: <redacted>"],
    ["Authorization: Bearer abc.def", "Authorization: <redacted> <redacted>"],
    ["mail alex.smith+x@example.co.uk now", "mail <email> now"],
    ["sent to sam@example.com.", "sent to <email>."],
    ["getty@tty1.service failed", "getty@tty1.service failed"],
    ["app-example@autostart.service", "app-example@autostart.service"],
    [
      "app-org.example.App@autostart.service: Failed",
      "app-org.example.App@autostart.service: Failed",
    ],
    [
      "sshd@3-10.0.0.1:22-10.0.0.2:51234.service",
      "sshd@3-<ip>:22-<ip>:51234.service",
    ],
    [
      "systemd-fsck@dev-disk-by\\x2duuid-1234.service",
      "systemd-fsck@dev-disk-by\\x2duuid-1234.service",
    ],
    ["drop-in foo@bar.service.d", "drop-in foo@bar.service.d"],
    ["notify sam@example.com: done", "notify <email>: done"],
    ["open /home/alex/.config/app.json", "open ~/.config/app.json"],
    ["fs 1f0e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b", "fs <uuid>"],
    ["machine 0123456789abcdef0123456789abcdef", "machine <id>"],
    ["dev 80:C3:BA:7B:93:4E and 80_C3_BA_7B_93_4E", "dev <mac> and <mac>"],
    ["from 192.168.1.20:8080", "from <ip>:8080"],
    [
      "host='203-0-113-7.0123456789abcdef.plex.direct', port=8443",
      "host='<ip>.0123456789abcdef.plex.direct', port=8443",
    ],
    ["via ip-10-0-0-5.ec2.internal", "via ip-<ip>.ec2.internal"],
    [
      "on 2026-10-10 at 300-1-2-3.example.com, usb 1-6:1.0",
      "on 2026-10-10 at 300-1-2-3.example.com, usb 1-6:1.0",
    ],
    [
      "card 0-1-2-3.service and getty@1-2-3-4.service failed in 1-2-3-4.5",
      "card 0-1-2-3.service and getty@1-2-3-4.service failed in 1-2-3-4.5",
    ],
    ["via fe80::1c2b:3d4e:5f60:7a8b%wlan0 up", "via <ip> up"],
    ["to 2001:db8:85a3:0:0:8a2e:370:7334 ok", "to <ip> ok"],
    [
      "from fd00:1:2:3:4:5:6:7: Unexpected error",
      "from <ip>: Unexpected error",
    ],
    ["from fd6a::1: closed", "from <ip>: closed"],
    [
      "Timeout fetching list Ab3dEf6hIj9kLm2n data",
      "Timeout fetching list <id> data",
    ],
    ["usb SerialNumber: ABC123XYZ", "usb SerialNumber: <serial>"],
    ["joined SSID 'Home Network' ok", "joined SSID <ssid> ok"],
    [
      "ssid_name=Home ssid_hidden=1 ssid_count: 3",
      "ssid_name=<ssid> ssid_hidden=1 ssid_count: 3",
    ],
    ["user alex on laptop.local", "user <user> on <host>.local"],
    ["home-alex.mount failed", "home-<user>.mount failed"],
    [
      "from https://someone:abc123@example.com/someone/repo.git",
      "from https://<redacted>@example.com/someone/repo.git",
    ],
    [
      "mqtt://broker-user@broker:1883 down",
      "mqtt://<redacted>@broker:1883 down",
    ],
    [
      "see https://example.com/@someone and ws://supervisor/core",
      "see https://example.com/@someone and ws://supervisor/core",
    ],
    ["id 123e4567-e89b-42d3-a456-426614174000abc gone", "id <uuid> gone"],
    [`got +${"aB3-".repeat(9)}xyz back`, "got +<redacted> back"],
    [`got +${"aB3-".repeat(9)}xy= back`, "got +<redacted> back"],
    [`got ++${"aB3-".repeat(9)}xy back`, "got +<redacted> back"],
    [
      `${"-".repeat(40)} +${"-".repeat(39)}`,
      `${"-".repeat(40)} +${"-".repeat(39)}`,
    ],
    [
      "access_token=abc GITHUB_TOKEN=def clientSecret: ghi",
      "access_token=<redacted> GITHUB_TOKEN=<redacted> clientSecret: <redacted>",
    ],
    ['password="my pass word" sent', "password=<redacted> sent"],
    ["a@b.example.+c@d.example", "<email><email>"],
    [
      "curl -H 'Authorization: Basic abc' -H \"Authorization: Token abc\" x",
      "curl -H 'Authorization: <redacted> <redacted>' -H \"Authorization: <redacted> <redacted>\" x",
    ],
    [
      'Authorization: Digest username="sam", realm="a b", response="6629" sent',
      "Authorization: <redacted> <redacted> sent",
    ],
    [
      "authorization: required by policy, authorization: token expired",
      "authorization: <redacted> by policy, authorization: <redacted> expired",
    ],
    [
      "private_key=a privateKey: b passphrase: c client_key=d pwd=e DB_PWD=f",
      "private_key=<redacted> privateKey: <redacted> passphrase: <redacted> client_key=<redacted> pwd=<redacted> DB_PWD=<redacted>",
    ],
    [
      'PWD=/srv/app ; pwd: ~/app pwd="/srv/my app" pwd=C:\\app',
      'PWD=/srv/app ; pwd: ~/app pwd="/srv/my app" pwd=C:\\app',
    ],
    [
      "private_key: -----BEGIN KEY-----\nMIIB/abc\n-----END KEY----- read",
      "private_key: <redacted> read",
    ],
    [
      "invalid_token: access_token=abc invalidToken:refreshToken=def",
      "invalid_token: access_token=<redacted> invalidToken:refreshToken=<redacted>",
    ],
    [
      'password="<ip> a" msg="hello" user="world" host="db"',
      'password="<ip> <redacted>" msg="hello" user="world" host="db"',
    ],
    ['ssid "<ip> a" x "b" y "c"', 'ssid "<ip> <ssid>" x "b" y "c"'],
    ['password="<redacted> hunter2" ok', 'password="<redacted>" ok'],
    [
      "password=<redacted>hunter2 serial: <serial:277dbbce2770>REALSN123 ssid: <ssid:d5ad97f2a8e5>RealWifi",
      "password=<redacted> serial: <serial:277dbbce2770><serial> ssid: <ssid:d5ad97f2a8e5><ssid>",
    ],
    [
      'private_key: "-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,1234567890ABCDEF1234567890ABCDEF\n\nMIIBVAIBADAN\n-----END RSA PRIVATE KEY-----" ok',
      "private_key: <redacted> ok",
    ],
    [
      'private_key: "-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nMIIBVAIBADAN',
      "private_key: <redacted>",
    ],
    [
      "https://router.local/set?ssid=MyHomeNet&serial=SN12345",
      "https://router.local/set?ssid=<ssid>&serial=<serial>",
    ],
    [
      "https://router.local/set?serial=SN12345&ssid=MyHomeNet",
      "https://router.local/set?serial=<serial>&ssid=<ssid>",
    ],
    [
      `sudo cmd --password secretpass --token=tok123 --api-key 'my key' --secret "s 2" --password --other`,
      "sudo cmd --password <redacted> --token=<redacted> --api-key <redacted> --secret <redacted> --password --other",
    ],
    [
      "['curl', '--password', 'secretpass', '--token', 'tok123', '--no-auth', 'ok']",
      "['curl', '--password', '<redacted>', '--token', '<redacted>', '--no-auth', 'ok']",
    ],
    [
      'wlan0 ESSID:"HomeNet" wifi_ssid=MyWifi',
      "wlan0 ESSID:<ssid> wifi_ssid=<ssid>",
    ],
    [
      "PGPASSWORD=secretpass AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY client-key-data: shortval",
      "PGPASSWORD=<redacted> AWS_SECRET_ACCESS_KEY=<redacted> client-key-data: <redacted>",
    ],
    [
      "Cookie: session=abc123; theme=dark\nSet-Cookie: auth_session=secretval123; HttpOnly",
      "Cookie: <redacted>\nSet-Cookie: <redacted>",
    ],
    [
      "postgres://admin:p@ssword@db:5432/mydb",
      "postgres://<redacted>@db:5432/mydb",
    ],
    [
      "auth:\n  password: secret\n  api_key: key12345",
      "auth:\n  password: <redacted>\n  api_key: <redacted>",
    ],
    [
      "tls:\n  private_key: |\n    -----BEGIN PRIVATE KEY-----\n    MIIB/abc\n    -----END PRIVATE KEY-----\n  cert: ok",
      "tls:\n  private_key: <redacted>\n  cert: ok",
    ],
  ])("%s", (input, output) => {
    expect(redact(input)).toBe(output);
  });

  test.each([
    ['{"password":"hunter2","b":2}', '{"password":"<redacted>","b":2}'],
    ['{"serial":"AB12CD34EF","b":2}', '{"serial":"<serial>","b":2}'],
    ['{"ssid":"My Wifi","b":2}', '{"ssid":"<ssid>","b":2}'],
    [
      '{"access_token":"a","client_secret":"b","refreshToken":"c","serialNumber":"d"}',
      '{"access_token":"<redacted>","client_secret":"<redacted>","refreshToken":"<redacted>","serialNumber":"<serial>"}',
    ],
    [
      '{"password" : "a \\"b\\" c", "token": 1234, "secret": null, "tokens": 12}',
      '{"password" : "<redacted>", "token": "<redacted>", "secret": null, "tokens": 12}',
    ],
    [
      '{"auth":{"user":"sam","keys":["a b"]},"b":2}',
      '{"auth":{"user":"sam","keys":["<redacted>"]},"b":2}',
    ],
    [
      '{"msg":"sent Bearer abc.def","Authorization":"Basic abc","b":2}',
      '{"msg":"sent Bearer <redacted>","Authorization":"<redacted>","b":2}',
    ],
    [
      '{"url":"https://a.example","to":"sam@example.com","log":"up\\n10.0.0.1"}',
      '{"url":"https://a.example","to":"<email>","log":"up\\n<ip>"}',
    ],
    [
      '{"body":"{\\"password\\":\\"x y\\",\\"b\\":2}"}',
      '{"body":"{\\"password\\":\\"<redacted>\\",\\"b\\":2}"}',
    ],
    ['sent {"token":"a b"} to alex', 'sent {"token":"<redacted>"} to <user>'],
    ['["password:","hunter2"]', '["password:","<redacted>"]'],
    ['password="a {"b": 1}" sent', "password=<redacted> sent"],
    ['access_token=["a b", "c"] sent', "access_token=<redacted> sent"],
    ['args: ["password:", "hunter2"]', 'args: ["password:", "<redacted>"]'],
    [
      '["--password","a","--token","b","--no-auth","c"]',
      '["--password","<redacted>","--token","<redacted>","--no-auth","c"]',
    ],
    [
      '{"essid":"My Wifi","wifi_ssid":"My Wifi","ssid_hidden":true,"ssid_count":3}',
      '{"essid":"<ssid>","wifi_ssid":"<ssid>","ssid_hidden":true,"ssid_count":3}',
    ],
    [
      '{"auth":{"provider":"github","pass":"a","token":"b"},"oauth":["c"],"token":{"d":"e"}}',
      '{"auth":{"provider":"github","pass":"<redacted>","token":"<redacted>"},"oauth":["<redacted>"],"token":{"d":"<redacted>"}}',
    ],
    [
      '{"password":{"auth":{"a":"b"},"serial":{"c":"d"}},"serial":{"baud":9600}}',
      '{"password":{"auth":{"a":"<redacted>"},"serial":{"c":"<redacted>"}},"serial":{"baud":9600}}',
    ],
    [
      '{"private_key":"a","privateKey":"b","passphrase":"c","client_key":"d","pwd":"e"}',
      '{"private_key":"<redacted>","privateKey":"<redacted>","passphrase":"<redacted>","client_key":"<redacted>","pwd":"<redacted>"}',
    ],
    [
      '[{"name":"password","value":"a"},{"value":"b","key":"api_token"}]',
      '[{"name":"password","value":"<redacted>"},{"value":"<redacted>","key":"api_token"}]',
    ],
    [
      '{"auth":{"user":"sam","provider":"gh","type":"oauth","scope":"read","code":"c1","pin":"4829","otp":"123456","totp":"654321","session":"s1","cookie":"a=1","cookies":"b=2","jwt":"a.b.c","signature":"sig","digest":"d1","refresh":"r1","access":"a1"}}',
      '{"auth":{"user":"sam","provider":"gh","type":"oauth","scope":"read","code":"<redacted>","pin":"<redacted>","otp":"<redacted>","totp":"<redacted>","session":"<redacted>","cookie":"<redacted>","cookies":"<redacted>","jwt":"<redacted>","signature":"<redacted>","digest":"<redacted>","refresh":"<redacted>","access":"<redacted>"}}',
    ],
    [
      '{"client-key-data":"short","Cookie":"sid=abc","Set-Cookie":"sid=xyz; HttpOnly","cookies":3}',
      '{"client-key-data":"<redacted>","Cookie":"<redacted>","Set-Cookie":"<redacted>","cookies":3}',
    ],
  ])("keeps JSON parseable: %s", (input, output) => {
    expect(redact(input)).toBe(output);
  });

  test.each([
    [
      "{'password': \"it's a b\", 'serial': 'AB12', 'b': None}",
      "{'password': \"<redacted>\", 'serial': '<serial>', 'b': None}",
    ],
    ["{'token': ['a b', 'c'], 'b': 1}", "{'token': '<redacted>', 'b': 1}"],
    ['{"b":2,"password":"hunter2 and', '{"b":2,"password":"<redacted>'],
    [
      'body {\\"password\\":\\"x\\\\\\"y z\\",\\"b\\":2}',
      'body {\\"password\\":\\"<redacted>\\",\\"b\\":2}',
    ],
    [
      "{'serial': 'AB12', 'ssid': 'My Wifi', 'b': None}",
      "{'serial': '<serial>', 'ssid': '<ssid>', 'b': None}",
    ],
    [
      '{"serial":"AB12","ssid":"My Wifi","b":2',
      '{"serial":"<serial>","ssid":"<ssid>","b":2',
    ],
    [
      "{'token': ['a}b', 'c'], 'secret': ['a[b'], 'password': ('d', 'e'), 'b': 1}",
      "{'token': '<redacted>', 'secret': '<redacted>', 'password': '<redacted>', 'b': 1}",
    ],
    ["{'token': ['a', 'b': 1", "{'token': '<redacted>'"],
    ['{"password":[a', '{"password":"<redacted>"'],
    [
      "{'auth': {'provider': 'github', 'pass': 'a'}, 'b': 1}",
      "{'auth': {'provider': 'github', 'pass': '<redacted>'}, 'b': 1}",
    ],
    [
      "{'auth': {'user': 'sam', 'provider': 'gh', 'type': 'oauth', 'scope': 'read', 'code': 'c1', 'pin': '4829', 'otp': '123456', 'session': 's1', 'cookie': 'a=1', 'jwt': 'a.b.c', 'signature': 'sig', 'digest': 'd1', 'refresh': 'r1', 'access': 'a1'}}",
      "{'auth': {'user': 'sam', 'provider': 'gh', 'type': 'oauth', 'scope': 'read', 'code': '<redacted>', 'pin': '<redacted>', 'otp': '<redacted>', 'session': '<redacted>', 'cookie': '<redacted>', 'jwt': '<redacted>', 'signature': '<redacted>', 'digest': '<redacted>', 'refresh': '<redacted>', 'access': '<redacted>'}}",
    ],
    [
      "{'value': 'mysecret', 'name': 'password'}",
      "{'value': '<redacted>', 'name': 'password'}",
    ],
    [
      "{'name': 'password', 'type': 'string', 'value': 'mysecret'}",
      "{'name': 'password', 'type': 'string', 'value': '<redacted>'}",
    ],
    [
      '{"value": "mysecret", "name": "password"',
      '{"value": "<redacted>", "name": "password"',
    ],
    [
      "{'password': '''my secret''', 'token': r'other secret', 'b': 1}",
      "{'password': '''<redacted>''', 'token': r'<redacted>', 'b': 1}",
    ],
  ])("redacts quoted keys outside valid JSON: %s", (input, output) => {
    expect(redact(input)).toBe(output);
  });

  test.each([
    '{"field":"ssid","msg":"failed to connect to router"}',
    '{"msg":"password:","other":"timed out","code":500}',
    '["failed to read ssid","connection timed out"]',
    '["ssid","connection timed out"]',
    "{'field': 'ssid', 'msg': 'timed out', 'b': None}",
    '{"field":"ssid","msg":"timed out","b":2',
    '{"pwd":"/srv/app","name":"colour","value":"red"}',
  ])("leaves what only follows a label alone: %s", (text) => {
    expect(redact(text)).toBe(text);
  });

  test("redacts one long word", () => {
    const word = "a".repeat(200_000);

    expect(plain(`${word} `)).toBe("<id> ");
  });

  test("leaves errors about tokens readable", () => {
    const text =
      "token expired, invalid_token: The token expired, InvalidToken: Bad signature";

    expect(redact(text)).toBe(text);
  });

  test("leaves times, versions and C++ scopes alone", () => {
    const text = "at 12:30:45 in std::vector::at, version 6.17.1";

    expect(redact(text)).toBe(text);
  });

  test("leaves class names, models and paths alone", () => {
    const text =
      "HTTPSConnectionPool raised ReadFailedAPIError for OLED55G45LW at /usr/lib/python3.14/site-packages";

    expect(redact(text)).toBe(text);
  });
});

describe("tokenize", () => {
  const key = new Uint8Array(32).fill(7);

  const tokened = () => {
    const kept: Array<Redaction> = [];
    const mark = tokenize(key, (redaction) => kept.push(redaction));

    return {
      kept,
      redact: makeRedact({ users: ["alex"], hosts: ["laptop"] }, mark),
    };
  };

  test("gives the same value the same token, and keeps what it stands for", () => {
    const { kept, redact } = tokened();
    const first = redact("from 192.168.1.20 and 192.168.1.21, user Alex");
    const tokens = first.match(/<[a-z]+:[0-9a-f]{12}>/g) ?? [];

    expect(tokens).toHaveLength(3);
    expect(new Set(tokens).size).toBe(3);
    expect(redact("again from 192.168.1.20 as alex")).toBe(
      `again from ${tokens[0]} as ${tokens[2]}`,
    );
    expect(kept.map(({ kind, value }) => [kind, value])).toContainEqual([
      "ip",
      "192.168.1.20",
    ]);
  });

  test("makes tokens only from this key", () => {
    const other = makeRedact(
      {},
      tokenize(new Uint8Array(32).fill(8), () => {}),
    );

    expect(tokened().redact("from 192.168.1.20")).not.toBe(
      other("from 192.168.1.20"),
    );
  });

  test("never keeps secrets, IDs or home directories", () => {
    const { kept, redact } = tokened();

    expect(
      redact(
        "password=hunter2 for 1f0e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b in /home/sam",
      ),
    ).toBe("password=<redacted> for <uuid> in ~");
    expect(kept).toEqual([]);
  });

  test("leaves tokens from elsewhere as they are, and never keeps them", () => {
    const { kept, redact } = tokened();

    const text =
      "serial: <serial:277dbbce2770>, ssid '<ssid:d5ad97f2a8e5>' password=<user:277dbbce2770>";

    expect(redact(text)).toBe(text);
    expect(kept).toEqual([]);
    expect(redact('serial: 10.0.0.1, ssid "My Wifi"')).toMatch(
      /^serial: <serial:\w+> ssid <ssid:\w+>$/,
    );
    expect(kept.map(({ value }) => value)).toEqual(["10.0.0.1", "My Wifi"]);
  });

  test("keeps only bare values without quotes, brackets or punctuation", () => {
    const { kept, redact } = tokened();

    redact('{"ssid": "\\"My Wifi\\""}');
    redact(
      "serial: (SN12345) serial: [SN67890] serial: SN11111. serial: SN99999:",
    );
    redact("https://router.local/set?ssid=MyHomeNet&serial=SN55555");
    redact('ssid "<ip> a" x "b" y "c"');
    redact('ssid:"');

    expect(kept.map(({ kind, value }) => `${kind}:${value}`)).toEqual([
      "ssid:My Wifi",
      "serial:SN12345",
      "serial:SN67890",
      "serial:SN11111",
      "serial:SN99999",
      "serial:SN55555",
      "ssid:MyHomeNet",
      "ssid:a",
    ]);
  });

  test("groups like plain placeholders", () => {
    const message = "Connect to 192.168.1.20 for laptop failed after 30s";

    expect(Fingerprint.template(tokened().redact(message))).toBe(
      Fingerprint.template(makeRedact({ hosts: ["laptop"] })(message)),
    );
  });
});
