/**
 * The demo's side of the docs home page's stage, when it's framed on one: it
 * says which issue was opened, and opens the one the page asks for.
 */
import {
  hostModeParam,
  hostThemeParam,
} from "@timmo001/groundwork-tokens/choices";
import { joinStage } from "@timmo001/groundwork-tokens/stage";
import type { PageThemeState } from "@timmo001/groundwork-tokens/page";
import { data, type DemoIssue } from "./data.js";

/**
 * What the page sends and hears: the id of the issue to open, and where to go
 * in it. Nothing checks it on the way, so `show` may be anything.
 */
interface Change {
  readonly open: string;
  readonly show?: unknown;
}

/** The issue pressed first: the panel's crash, with a stack trace and a fix. */
const firstIssue = data.issues.find(({ key }) => key === "compositor-crash");

/** How often to look for what's being drawn, and how many times. */
const lookEvery = 50;
const looks = 200;

/** The room kept between what's brought into view and the frame's edge. */
const margin = 16;

const app = () => document.querySelector("triage-app")?.shadowRoot;

const firstLink = () =>
  app()
    ?.querySelector("triage-issues")
    ?.shadowRoot?.querySelector(`a[href="#/issues/${firstIssue?.id ?? ""}"]`);

/** The part of the open issue `selector` matches, once it's the one in `id`. */
const inIssue = (selector: string, id = openIssue()) => {
  const issue = app()?.querySelector("triage-issue");

  return issue?.issueId === id
    ? issue?.shadowRoot?.querySelector(selector)
    : undefined;
};

const openIssue = () => /^#\/issues\/([^/]+)$/.exec(location.hash)?.[1];

/** What `find` finds once it's drawn, or `undefined` if it never is. */
const drawn = async <A>(find: () => A | null | undefined) => {
  for (let look = 0; look < looks; look++) {
    const found = find();

    if (found) return found;

    await new Promise((done) => setTimeout(done, lookEvery));
  }

  return undefined;
};

/** What opening `issue` says, with what there is to see further down it. */
const sentence = ({ title, suggestions, events }: DemoIssue) => {
  const below = [
    ...(suggestions.length > 0 ? ["suggested fix"] : []),
    ...(events.some((event) => "frames" in event && event.frames.length > 0)
      ? ["stack trace"]
      : []),
  ];

  return below.length > 0
    ? `Opened: ${title}. Scroll down for its ${below.join(" and ")}.`
    : `Opened: ${title}.`;
};

/**
 * Brings the suggested fix in the issue `id` into view, under its heading, once
 * it's drawn. Only this frame moves, never the page around it.
 */
const showFix = async (id: string) => {
  const fix = await drawn(() => inIssue(".suggestions > li", id));
  const heading = fix?.parentElement?.previousElementSibling;

  if (heading) {
    window.scrollTo(0, scrollY + heading.getBoundingClientRect().top - margin);
  }

  return fix;
};

/** The issue last said to be open, so that each opening is said once. */
let said = openIssue();

/** What puts this frame on the stage, which the app's own links leave out. */
const { search } = location;

/**
 * Keeps the address on the stage, in the theme and mode shown now, so that
 * reloading the frame or opening the full demo brings back neither an old look
 * nor a demo off the stage.
 */
const keepAddress = ({ theme, mode, scheme }: PageThemeState) => {
  const params = new URLSearchParams(search);

  params.set(hostThemeParam, theme);
  params.set(hostModeParam, mode === "auto" ? scheme : mode);
  history.replaceState(history.state, "", `?${params}${location.hash}`);
};

/** The stage this is framed on, or `undefined` off one. */
export const stage = joinStage<Change>({
  apply: async (change) => {
    const issue = data.issues.find(({ id }) => id === change?.open);

    if (issue === undefined) return undefined;

    // Loaded late, as it needs the translations
    const { issueHref, navigate } = await import("../triage.js");

    // The page asked for it, so it isn't told
    said = issue.id;
    navigate(issueHref(issue.id));

    return change.show === "fix" && issue.suggestions.length > 0
      ? showFix(issue.id)
      : drawn(() => inIssue("h1", issue.id));
  },
  // With an issue open, the way back to the list
  first: () => firstLink() ?? inIssue("a.back"),
});

/** Where `showFirst` left the list, to tell when the visitor scrolled it. */
let left = 0;

/**
 * Scrolls the list just far enough for the first issue to show, until the
 * visitor scrolls it. Only this frame moves, never the page around it.
 */
const showFirst = () => {
  const link = firstLink()?.getBoundingClientRect();

  if (link === undefined || Math.abs(scrollY - left) > 1) return;

  // In a frame too short for both, its top edge wins
  const past = Math.min(link.top, link.bottom + margin - innerHeight);

  window.scrollTo(0, scrollY + past);
  left = scrollY;
};

/** Tells the stage the demo is drawn, and from then on what's opened in it. */
export const showOnStage = async () => {
  if (
    stage === undefined ||
    !(await drawn(() => firstLink() ?? inIssue("h1")))
  ) {
    return;
  }

  // Loaded late, as it reads the theme the page starts in
  const { page } = await import("../theme/picker.js");

  showFirst();
  page.subscribe(keepAddress);
  window.addEventListener("resize", showFirst);
  window.addEventListener("popstate", () => {
    keepAddress(page.state());

    const open = openIssue();

    if (open === said) return;

    said = open;

    const issue = data.issues.find(({ id }) => id === open);

    if (issue !== undefined) {
      stage.changed({ open: issue.id }, sentence(issue));
    }
  });
  stage.ready();
};
