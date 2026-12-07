/**
 * The command menu's index: every page, issue and host as an option, plus a
 * few safe actions, each weighted by its kind, the page you're on and whether
 * it needs you. Groundwork's ranking does the rest, as
 * https://groundwork.timmo.dev/components/overlays/#ranking sets out, with a
 * chip for each group to narrow it. Pure, so it builds without a page;
 * `triage-search` feeds it the atoms and the translated words.
 */
import {
  mdiAlertCircleOutline,
  mdiArchiveArrowDownOutline,
  mdiBugOutline,
  mdiCogOutline,
  mdiFilterVariant,
  mdiFilterVariantRemove,
  mdiLightningBolt,
  mdiMemory,
  mdiPalette,
  mdiServer,
  mdiStarFourPointsOutline,
  mdiTextBoxOutline,
} from "@mdi/js";
import type { Api, Issue } from "@timmo001/effect-triage";
import type { CommandChip } from "@timmo001/groundwork-ui/gw-command-menu.ts";
import type { OptionItem } from "@timmo001/groundwork-ui/gw-option-list.ts";
import { Match, Predicate } from "effect";
import type { Route } from "./triage.js";

/** The modes the theme can be in, as the theme picker offers them. */
export const modes = ["auto", "light", "dark", "darker"] as const;

export type Mode = (typeof modes)[number];

/** The words the index shows, in the UI's language. */
export interface SearchWords {
  readonly pages: string;
  readonly issues: string;
  readonly hosts: string;
  readonly actions: string;
  readonly backups: string;
  readonly link: string;
  readonly openIssue: string;
  readonly showPressing: string;
  readonly showWorth: string;
  readonly showAll: string;
  readonly showHost: (host: string) => string;
  readonly events: (count: number) => string;
  readonly needYou: (count: number) => string;
  readonly theme: (name: string) => string;
  readonly mode: (mode: Mode) => string;
  readonly state: (state: Issue.State) => string;
  readonly kind: (kind: Issue.Kind) => string;
  readonly worth: string;
}

/** What the index is built from, as far as each has loaded. */
export interface SearchData {
  readonly issues: ReadonlyArray<Api.IssueSummary>;
  readonly hosts: ReadonlyArray<Api.HostSummary>;
  readonly themes: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
  }>;
}

/** The kinds of thing it finds, each a group, in the order they show. */
type Kind = "pages" | "issues" | "hosts" | "actions";

const groupOrder: ReadonlyArray<Kind> = ["pages", "issues", "hosts", "actions"];

const kindIcon: Record<Kind, string> = {
  pages: mdiAlertCircleOutline,
  issues: mdiBugOutline,
  hosts: mdiServer,
  actions: mdiLightningBolt,
};

/**
 * How much each kind counts: pages are looked for most, then issues, then
 * hosts, with actions last so they don't crowd out places.
 */
const kindWeight: Record<Kind, number> = {
  pages: 1.3,
  issues: 1.1,
  hosts: 1,
  actions: 0.8,
};

/** What the page you're on is about: the issue it shows, or its hosts. */
const aboutWeight = 1.6;

/** The kind a list page shows. */
const listWeight = 1.3;

/** New and regressed issues, and ones labelled worth fixing. */
const needsYouWeight = 1.2;

/** Resolved and muted issues, rarely what's looked for. */
const settledWeight = 0.7;

/** Whether an issue needs someone: it's new or regressed. */
export const needsYou = (issue: Pick<Api.IssueSummary, "state">) =>
  issue.state === "new" || issue.state === "regressed";

/** The menu's chips, one for each group in the order they show. */
export const searchChips = (words: SearchWords): ReadonlyArray<CommandChip> =>
  groupOrder.map((kind) => ({
    value: kind,
    label: words[kind],
    icon: kindIcon[kind],
  }));

/** The value of the option for the page `route` shows, which the menu marks. */
export const currentValue = (route: Route) =>
  Match.value(route).pipe(
    Match.tagsExhaustive({
      Issues: () => "go:issues",
      Issue: ({ id }) => `go:issue:${id}`,
      Backups: () => "go:backups",
    }),
  );

/** The page the button shows for `route`: an issue belongs to Issues. */
export const currentPage = (route: Route, words: SearchWords) =>
  Predicate.isTagged(route, "Backups")
    ? { label: words.backups, icon: mdiArchiveArrowDownOutline }
    : { label: words.issues, icon: mdiAlertCircleOutline };

const issueIcon: Record<Issue.Kind, string> = {
  Crash: mdiBugOutline,
  UnitFailure: mdiCogOutline,
  OutOfMemory: mdiMemory,
  LogError: mdiTextBoxOutline,
};

/** What each kind of issue is, in the words someone would search with. */
const kindAbout: Record<Issue.Kind, string> = {
  Crash: "crash, segfault, core dump, program died, coredump",
  UnitFailure: "systemd unit or service failed, didn't start, timer failed",
  OutOfMemory: "out of memory, OOM killed, ran out of RAM",
  LogError: "error in the log, journal error, logged failure",
};

const stateAbout: Record<Issue.State, string> = {
  regressed: "came back after being resolved, needs me again",
  new: "first seen lately, needs me",
  ongoing: "still happening",
  quiet: "hasn't happened for a while",
  resolved: "fixed, done, closed",
  muted: "silenced noise, ignored",
};

/** An option as the index builds it, with its kind to order it by. */
interface Entry {
  readonly kind: Kind;
  readonly option: OptionItem;
}

/**
 * The menu's options for the page `route` shows: every group in a fixed
 * order, Pages first, with what the page is about first in each group, as
 * the list shows before anything is typed.
 */
export const searchOptions = (
  data: SearchData,
  route: Route,
  words: SearchWords,
): ReadonlyArray<OptionItem> => {
  const entry = (
    kind: Kind,
    option: Omit<OptionItem, "group" | "weight">,
    weight: number,
  ): Entry => ({ kind, option: { ...option, group: words[kind], weight } });

  const shown = Predicate.isTagged(route, "Issue")
    ? data.issues.find((issue) => issue.id === route.id)
    : undefined;

  const onBackups = Predicate.isTagged(route, "Backups");
  const onIssues = Predicate.isTagged(route, "Issues");
  const shownHosts = new Set(shown?.hosts ?? []);
  const pressing = data.issues.filter(needsYou).length;

  const entries: Entry[] = [
    entry(
      "pages",
      {
        value: "go:issues",
        label: words.issues,
        icon: mdiAlertCircleOutline,
        ...(pressing > 0 && { description: words.needYou(pressing) }),
        keywords: [
          "list of problems, crashes and errors from every machine",
          "home, start, overview, what needs fixing, filters",
        ],
      },
      kindWeight.pages * (onBackups ? 1 : listWeight),
    ),
    entry(
      "pages",
      {
        value: "go:backups",
        label: words.backups,
        icon: mdiArchiveArrowDownOutline,
        keywords: [
          "back up or restore the server's database, download a backup",
          "settings, admin, export, import",
        ],
      },
      kindWeight.pages * (onBackups ? listWeight : 1),
    ),

    ...data.issues.map((issue) => {
      const settled = issue.state === "resolved" || issue.state === "muted";

      const weight =
        kindWeight.issues *
        (issue.id === shown?.id ? aboutWeight : onIssues ? listWeight : 1) *
        (needsYou(issue) || issue.label === "worth" ? needsYouWeight : 1) *
        (settled ? settledWeight : 1);

      return entry(
        "issues",
        {
          value: `go:issue:${issue.id}`,
          label: issue.title,
          icon: issueIcon[issue.kind],
          description: [
            words.state(issue.state),
            words.kind(issue.kind),
            ...(issue.label === "worth" ? [words.worth] : []),
            ...issue.hosts,
          ].join(" · "),
          keywords: [
            issue.id,
            kindAbout[issue.kind],
            stateAbout[issue.state],
            ...(issue.label === "worth" ? ["worth fixing, important"] : []),
            ...issue.hosts,
          ],
        },
        weight,
      );
    }),

    ...data.hosts.map((host) =>
      entry(
        "hosts",
        {
          value: `host:${host.host}`,
          label: host.host,
          icon: mdiServer,
          description: `${words.showHost(host.host)} · ${words.events(host.events)}`,
          keywords: [
            "machine, computer, server, device that sends events",
            "issues that happened on it",
          ],
        },
        kindWeight.hosts * (shownHosts.has(host.host) ? aboutWeight : 1),
      ),
    ),

    entry(
      "actions",
      {
        value: "act:pressing",
        label: words.showPressing,
        icon: mdiStarFourPointsOutline,
        keywords: ["filter to what needs me, triage new issues, regressions"],
      },
      kindWeight.actions * needsYouWeight,
    ),
    entry(
      "actions",
      {
        value: "act:worth",
        label: words.showWorth,
        icon: mdiFilterVariant,
        keywords: ["filter by label, important issues to fix"],
      },
      kindWeight.actions,
    ),
    entry(
      "actions",
      {
        value: "act:all",
        label: words.showAll,
        icon: mdiFilterVariantRemove,
        keywords: ["clear filters, reset the list, show everything"],
      },
      kindWeight.actions,
    ),
    ...data.themes.map((theme) =>
      entry(
        "actions",
        {
          value: `act:theme:${theme.id}`,
          label: words.theme(theme.name),
          icon: mdiPalette,
          keywords: ["change theme, colours, colors, look, appearance"],
        },
        kindWeight.actions,
      ),
    ),
    ...modes.map((mode) =>
      entry(
        "actions",
        {
          value: `act:mode:${mode}`,
          label: words.mode(mode),
          icon: mdiPalette,
          keywords: ["light or dark mode, appearance, look"],
        },
        kindWeight.actions,
      ),
    ),
  ];

  const rank = new Map(groupOrder.map((kind, index) => [kind, index]));

  return entries
    .map((built, index) => ({ ...built, index }))
    .toSorted(
      (a, b) =>
        (rank.get(a.kind) ?? 0) - (rank.get(b.kind) ?? 0) ||
        (b.option.weight ?? 1) - (a.option.weight ?? 1) ||
        a.index - b.index,
    )
    .map(({ option }) => option);
};

/** An issue's ID, 16 hex digits, on its own or at the end of a link's path. */
const issueLink = /^(?:\S*\/issues\/)?([0-9a-f]{16})(?:[/?#]\S*)?$/i;

/**
 * For a pasted issue ID or link to one, the issue pinned above everything,
 * with its title when it's loaded. Anything else gives none.
 */
export const linkOptions = (
  query: string,
  issues: ReadonlyArray<Pick<Api.IssueSummary, "id" | "title">>,
  words: SearchWords,
): ReadonlyArray<OptionItem> => {
  const id = issueLink.exec(query.trim())?.[1]?.toLowerCase();

  if (id === undefined) {
    return [];
  }

  const known = issues.find((issue) => issue.id.toLowerCase() === id);

  return [
    {
      value: `go:issue:${known?.id ?? id}`,
      label: words.openIssue,
      icon: mdiAlertCircleOutline,
      description: known?.title ?? id,
      group: words.link,
      pinned: true,
    },
  ];
};
