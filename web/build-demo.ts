/**
 * Builds the read-only demo into the docs site's `public/embeds/demo/`, to be
 * served at `/embeds/demo/`: the web UI again from `demo.html`, with
 * `src/env.ts` swapped for the demo's and the made-up data put into
 * `src/demo/data.ts`. The events are made here, from the made-up journal
 * entries in `src/demo/fixtures.ts`, by the code a host runs on its real
 * journal.
 */
import path from "node:path";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Api, Event, Fingerprint, Issue } from "@timmo001/effect-triage";
import { themeBootScript } from "@timmo001/groundwork-tokens/choices";
import {
  ConfigProvider,
  Console,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schema,
} from "effect";
import { toEvent } from "../src/journal/toEvent.ts";
import { type Redact, RedactionVault, Redactor } from "../src/redact.ts";
import { stageBootScript } from "./src/demo/boot.ts";
import { type DemoData, marker } from "./src/demo/data.ts";
import {
  backups,
  type FixtureEntry,
  fixtures,
  users,
} from "./src/demo/fixtures.ts";
import { demoThemeOptions } from "./src/demo/theme.ts";

const root = import.meta.dir;

const minute = 60_000;

/**
 * The real redactor, told of a made-up machine rather than this one, with a
 * made-up key so its tokens are the same on every build.
 */
const redactor = Redactor.layer.pipe(
  Layer.provide([
    Layer.succeed(RedactionVault, {
      key: Effect.succeed(new TextEncoder().encode(marker)),
      remember: () => Effect.void,
    }),
    FileSystem.layerNoop({
      readFileString: (file) =>
        Effect.succeed(
          file === "/etc/passwd"
            ? users.map((user) => `${user}:x:1000:`).join("\n")
            : "",
        ),
    }),
    ConfigProvider.layer(ConfigProvider.fromUnknown({})),
  ]),
);

const encodeEvent = Schema.encodeSync(Event.Event);

const eventOf = (
  redact: Redact,
  entry: FixtureEntry,
  host: string,
  ago: number,
  cursor: string,
) =>
  Option.getOrThrowWith(
    toEvent(
      {
        ...entry,
        __CURSOR: cursor,
        // journald's microseconds, counted back from zero
        __REALTIME_TIMESTAMP: -ago * minute * 1000,
        _BOOT_ID: `${host}-boot`,
      },
      redact,
      { host },
    ),
    () => new Error(`${cursor} isn't an event`),
  );

const issuesFrom = (redact: Redact): DemoData["issues"] =>
  fixtures.map((fixture) => {
    const events = [fixture, ...(fixture.merged ?? [])]
      .flatMap((source, index) =>
        source.happened.map(([host, ago], occurrence) =>
          eventOf(
            redact,
            source.entry,
            host,
            ago,
            `${fixture.key}-${index}-${occurrence}`,
          ),
        ),
      )
      .toSorted((a, b) => b.timestamp - a.timestamp);

    const own = events.find(
      (event) => event.id === Fingerprint.issueId(`${fixture.key}-0-0`),
    );

    if (own === undefined) {
      throw new Error(`${fixture.key} never happened`);
    }

    const issue = Issue.fromEvent(own);
    const ago = (minutes: number) => -minutes * minute;

    return {
      id: issue.id,
      key: fixture.key,
      ...(fixture.sameAs !== undefined && { sameAs: fixture.sameAs }),
      fingerprint: issue.fingerprint,
      kind: issue.kind,
      title: issue.title,
      ...(fixture.status !== undefined && { status: fixture.status }),
      ...(fixture.regressed !== undefined && {
        regressedAt: ago(fixture.regressed),
      }),
      ...(fixture.label !== undefined && { label: fixture.label }),
      events: events.map((event) => encodeEvent(event)),
      expired: (fixture.expired ?? []).map(([host, count, first, last]) => ({
        host,
        count,
        firstSeen: ago(first),
        lastSeen: ago(last),
      })),
      merged: [
        ...new Set(events.map((event) => Fingerprint.fingerprint(event))),
      ].filter((fingerprint) => fingerprint !== issue.fingerprint),
      decisions: (fixture.decisions ?? []).map(
        ({ ago: minutes, ...decision }) => ({
          ...decision,
          decidedAt: ago(minutes),
        }),
      ),
      suggestions: (fixture.suggestions ?? []).map(
        ({ ago: minutes, ...suggestion }) => ({
          ...suggestion,
          suggestedAt: ago(minutes),
        }),
      ),
      notes: (fixture.notes ?? []).map(({ ago: minutes, ...note }, index) => ({
        ...note,
        id: index + 1,
        text: redact(note.text),
        createdAt: ago(minutes),
      })),
      warnings: (fixture.warnings ?? []).map(
        ({ message, first, last, ...warning }) => ({
          ...warning,
          template: Fingerprint.template(redact(message)),
          example: redact(message),
          firstSeen: ago(first),
          lastSeen: ago(last),
        }),
      ),
    };
  });

export const demoData = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  const english = yield* fs.readFileString(
    path.join(root, "translations", "en.jsonc"),
  );

  const { redact } = yield* Effect.provide(
    Effect.gen(function* () {
      return yield* Redactor;
    }),
    redactor,
  );

  const translations = yield* Schema.decodeUnknownEffect(Api.Translations)({
    language: "en",
    messages: Bun.JSONC.parse(english),
  });

  return {
    marker,
    issues: issuesFrom(redact),
    backups: backups.map(({ name, bytes, ago }) => ({
      name,
      bytes,
      at: -ago * minute,
    })),
    translations,
  } satisfies DemoData;
});

export const buildDemo = Effect.fn("buildDemo")(function* (outDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const data = yield* demoData;

  yield* fs.remove(outDir, { recursive: true, force: true });

  const result = yield* Effect.promise(() =>
    Bun.build({
      entrypoints: [path.join(root, "demo.html")],
      outdir: outDir,
      minify: true,
      conditions: ["bun"],
      plugins: [
        {
          name: "triage-demo",
          setup(build) {
            build.onResolve({ filter: /(^|\/)env\.js$/ }, (args) =>
              args.importer.startsWith(path.join(root, "src", "demo"))
                ? undefined
                : { path: path.join(root, "src", "demo", "env.ts") },
            );
            build.onLoad({ filter: /[/\\]src[/\\]demo[/\\]data\.ts$/ }, () => ({
              contents: `export const marker = ${JSON.stringify(marker)};
export const data = ${JSON.stringify(data)};`,
              loader: "js",
            }));
          },
        },
      ],
    }),
  );

  if (!result.success) {
    return yield* Effect.die(
      new AggregateError(result.logs, "The demo didn't build"),
    );
  }

  const page = yield* fs.readFileString(path.join(outDir, "demo.html"));

  // Before the first paint, so neither the docs' theme nor leaving out the
  // banner flashes in late
  yield* fs.writeFileString(
    path.join(outDir, "index.html"),
    page.replace(
      "</head>",
      () => `<script>${stageBootScript}${themeBootScript(demoThemeOptions)}</script></head>`,
    ),
  );
  yield* fs.remove(path.join(outDir, "demo.html"));
});

if (import.meta.main) {
  const outDir = path.join(root, "..", "docs", "public", "embeds", "demo");

  buildDemo(outDir).pipe(
    Effect.andThen(
      Console.log(
        `Built the demo into ${path.relative(process.cwd(), outDir)}/`,
      ),
    ),
    Effect.provide(BunServices.layer),
    BunRuntime.runMain,
  );
}
