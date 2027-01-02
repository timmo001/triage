/**
 * The demo's side of the docs home page's stage, when it's framed on one: it
 * says which issue was opened, and opens the one the page asks for.
 */
import { joinStage } from "@timmo001/groundwork-tokens/stage";
import { data } from "./data.js";

/** What the page sends and hears: the id of the issue to open. */
interface Change {
  readonly open: string;
}

/** The issue pressed first: the panel's crash, with a stack trace and a fix. */
const firstIssue = data.issues.find(({ key }) => key === "compositor-crash");

/** How often to look for what's being drawn, and how many times. */
const lookEvery = 50;
const looks = 200;

/** The room kept between the first issue and the frame's bottom edge. */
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

/** The issue last said to be open, so that each opening is said once. */
let said = openIssue();

/** What puts this frame on the stage, which the app's own links leave out. */
const { search } = location;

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

    return drawn(() => inIssue("h1", issue.id));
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

  showFirst();
  window.addEventListener("resize", showFirst);
  window.addEventListener("popstate", () => {
    // So that reloading the frame joins the stage again
    history.replaceState(history.state, "", `${search}${location.hash}`);

    const open = openIssue();

    if (open === said) return;

    said = open;

    const issue = data.issues.find(({ id }) => id === open);

    if (issue !== undefined) {
      stage.changed({ open: issue.id }, `Opened: ${issue.title}.`);
    }
  });
  stage.ready();
};
