/**
 * Clicks through the built demo in a headless Chrome, failing on a page error,
 * a request that leaves the demo's files or a control that changes data being
 * on. Build the demo first; `mise run demo:test` does both.
 */
import path from "node:path";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Data, Effect, FileSystem, Schedule, Schema } from "effect";

const demo = path.join(
  import.meta.dir,
  "..",
  "docs",
  "public",
  "embeds",
  "demo",
);

const homePage = path.join(
  import.meta.dir,
  "..",
  "docs",
  "src",
  "content",
  "docs",
  "index.mdx",
);

const base = "/embeds/demo/";

class ClickThroughError extends Data.TaggedError("ClickThroughError")<{
  readonly message: string;
}> {}

const contentTypes = new Map([
  [".css", "text/css"],
  [".html", "text/html"],
  [".js", "text/javascript"],
  [".svg", "image/svg+xml"],
]);

/** A page with the demo on a stage, as the docs home page has it. */
const host = "host";

// The issues' times count from the stage's start, and old ones aren't listed
const start = Date.now();

const hostPage = `<!doctype html><link rel="icon" href="data:,"><script>
  const heard = [];
  addEventListener("message", ({ data }) => heard.push(data));
  const apply = (change) => frames[0].postMessage(
    { type: "gw-stage-apply", start: ${start}, at: ${start}, change, replay: false },
    location.origin,
  );
</script><iframe src="${base}?gw-stage=demo&gw-stage-start=${start}" width="800" height="600"></iframe>`;

/** What Chrome reports, as far as the checks read it. */
const RequestSent = Schema.Struct({
  data: Schema.Struct({ request: Schema.Struct({ url: Schema.String }) }),
});

const LogEntry = Schema.Struct({
  data: Schema.Struct({
    entry: Schema.Struct({ level: Schema.String, text: Schema.String }),
  }),
});

const Thrown = Schema.Struct({ data: Schema.Unknown });

/** The demo's files, as the docs site serves them, and nothing else. */
const server = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  const files = new Map(
    yield* Effect.forEach(yield* fs.readDirectory(demo), (name) =>
      Effect.map(
        fs.readFile(path.join(demo, name)),
        (bytes) =>
          [
            name,
            new Blob([Uint8Array.from(bytes)], {
              type: contentTypes.get(path.extname(name)) ?? "",
            }),
          ] as const,
      ),
    ),
  );

  return yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request) => {
          const { pathname } = new URL(request.url);

          if (pathname === `${base}${host}`) {
            return new Response(hostPage, {
              headers: { "content-type": "text/html" },
            });
          }

          const file = pathname.startsWith(base)
            ? files.get(pathname.slice(base.length) || "index.html")
            : undefined;

          return file === undefined
            ? new Response(null, { status: 404 })
            : new Response(file);
        },
      }),
    ),
    (running) => Effect.promise(() => running.stop(true)),
  );
});

/** Every element matching `selector`, through every shadow root. */
const all = `const all = (selector, root = document) => [
  ...root.querySelectorAll(selector),
  ...[...root.querySelectorAll("*")].flatMap((element) =>
    element.shadowRoot ? all(selector, element.shadowRoot) : []),
];`;

const clickThrough = Effect.gen(function* () {
  const running = yield* server;
  const fs = yield* FileSystem.FileSystem;
  const home = new URL(base, running.url).href;
  const problems: Array<string> = [];

  const view = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new Bun.WebView({
          backend: {
            type: "chrome",
            // A CI runner has no sandbox to give Chrome
            argv: process.env["CI"] === undefined ? [] : ["--no-sandbox"],
          },
          width: 1280,
          height: 900,
          console: (type, ...args) => {
            if (type === "error") {
              problems.push(`console: ${args.join(" ")}`);
            }
          },
        }),
    ),
    (opened) => Effect.sync(() => opened.close()),
  );

  const evaluate = (script: string) =>
    Effect.promise(() =>
      view.evaluate(`(() => { ${all} return ${script}; })()`),
    );

  const until = (what: string, script: string) =>
    evaluate(script).pipe(
      Effect.repeat({
        until: (found) => Boolean(found),
        schedule: Schedule.spaced("100 millis"),
      }),
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () =>
          Effect.fail(
            new ClickThroughError({ message: `Never showed: ${what}` }),
          ),
      }),
    );

  const click = (what: string, selector: string) =>
    until(what, `all(${JSON.stringify(selector)}).length > 0`).pipe(
      Effect.andThen(evaluate(`all(${JSON.stringify(selector)})[0].click()`)),
    );

  const listed = until(
    "the issue list",
    `all('.row > input[type="checkbox"]').length`,
  );

  const heading = `all("h1")[0]?.textContent`;

  const issueShown = until(
    "an issue and its events",
    `${heading} && all(".event-message").length`,
  );

  // The page is on about:blank until it has somewhere to be
  yield* Effect.promise(() => view.navigate("about:blank"));

  for (const domain of ["Network", "Runtime", "Log"]) {
    yield* Effect.promise(() => view.cdp(`${domain}.enable`));
  }

  let requests = 0;

  view.addEventListener("Network.requestWillBeSent", (event) => {
    const { url } = Schema.decodeUnknownSync(RequestSent)(event).data.request;

    requests += 1;

    if (!url.startsWith("data:") && !url.startsWith(home)) {
      problems.push(`left the demo: ${url}`);
    } else if (url.startsWith(`${home}api/`)) {
      problems.push(`got past the fake server: ${url}`);
    }
  });
  view.addEventListener("Runtime.exceptionThrown", (event) => {
    const { data } = Schema.decodeUnknownSync(Thrown)(event);

    problems.push(`page error: ${JSON.stringify(data)}`);
  });
  view.addEventListener("Log.entryAdded", (event) => {
    const { entry } = Schema.decodeUnknownSync(LogEntry)(event).data;

    if (entry.level === "error") {
      problems.push(`log: ${entry.text}`);
    }
  });

  yield* Effect.promise(() => view.navigate(home));
  yield* listed;

  // Selecting brings up the bulk actions, all of which change data
  yield* click("a row's checkbox", '.row > input[type="checkbox"]');
  yield* until("the bulk actions", `all(".selection [data-read-only]").length`);

  yield* click("an issue", 'a[href^="#/issues/"]');
  yield* issueShown;

  const title = yield* evaluate(heading);

  // Pressing one does nothing but say why
  yield* click("Delete issue", "gw-button[data-read-only][variant=danger]");

  // Focus lands on the button inside, so that's what has to say it's off
  const unsaid = yield* evaluate(
    `all("gw-button[data-read-only]").filter((element) =>
      element.shadowRoot.querySelector("button")?.getAttribute("aria-disabled") !== "true").length`,
  );

  if (unsaid !== 0) {
    problems.push(
      `${String(unsaid)} turned-off buttons didn't say so to a screen reader`,
    );
  }

  const open = yield* evaluate(
    `all("[popover]:popover-open:not(gw-toaster)").length`,
  );

  if (open !== 0) {
    problems.push("a delete asked to be confirmed");
  }

  // Through the page: the view's own goBack waits for a load, which going
  // between `#` addresses never does
  yield* evaluate("history.back()");
  yield* listed;
  yield* evaluate("history.forward()");
  yield* issueShown;
  yield* Effect.promise(() => view.reload());
  yield* issueShown;

  if ((yield* evaluate(heading)) !== title) {
    problems.push("refreshing an issue showed something else");
  }

  yield* click("the backups link", 'a[href="#/backups"]');
  yield* until("the backups", `all("td.row-actions").length`);

  const on = yield* evaluate(
    `all("td.row-actions gw-button:not([data-read-only])").length`,
  );

  if (on !== 0) {
    problems.push("a backup's button was on");
  }

  yield* click("the way home", "a.back");
  yield* listed;

  // On a stage, where the page around it hears and opens issues
  yield* Effect.promise(() => view.navigate(`${home}${host}`));
  yield* until(
    "the demo ready on a stage",
    `heard.some(({ type }) => type === "gw-stage-ready")`,
  );

  const opened = `frames[0].location.hash.split("/").at(-1)`;
  const shown = `all("h1", frames[0].document).length && ${opened}`;
  const told = `heard.filter(({ type }) => type === "gw-stage-change").map(({ change }) => change.open).join()`;
  const links = `all('a[href^="#/issues/"]', frames[0].document)`;

  const [first, second] = yield* evaluate(
    `[...new Set(${links}.map(({ hash }) => hash.split("/").at(-1)))]`,
  ).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.String))),
  );

  yield* evaluate(`${links}[0].click()`);
  yield* until("the page told what was opened", `${told} === "${first}"`);
  yield* evaluate(`apply({ open: "${second}" })`);
  yield* until("the issue the page asked for", `${shown} === "${second}"`);
  yield* evaluate(`apply({ open: "no-such-issue" })`);
  yield* Effect.sleep("200 millis");

  if ((yield* evaluate(opened)) !== second) {
    problems.push("an unknown issue wasn't ignored on a stage");
  }

  if ((yield* evaluate(told)) !== first) {
    problems.push("the page was told of an issue it asked for itself");
  }

  // The home page's own jumps, which would do nothing if their issues went
  const jumps = [
    ...(yield* fs.readFileString(homePage)).matchAll(/change: (\{[^}]*\})/g),
  ].map(([, change = ""]) => change);

  if (jumps.length === 0) {
    problems.push("no jumps were found on the docs home page");
  }

  for (const jump of jumps) {
    yield* evaluate(`apply(${jump})`);
    yield* until(
      `what ${jump} jumps to`,
      `${shown} === (${jump}).open && ((${jump}).show !== "fix" ||
        all(".suggestions > li", frames[0].document).some((fix) => {
          const { top } = fix.getBoundingClientRect();
          return top > 0 && top < frames[0].innerHeight;
        }))`,
    );
  }

  if (requests === 0) {
    problems.push("no requests were seen, so none were checked");
  }

  if (problems.length > 0) {
    return yield* new ClickThroughError({ message: problems.join("\n") });
  }

  yield* Console.log("Clicked through the demo");
});

clickThrough.pipe(
  Effect.scoped,
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
);
