/**
 * `triage-search`: the command menu and the header's button that opens it.
 * The button shows the page you're on, with a chip when issues need you, and
 * opens groundwork's command menu, as Ctrl+K or Cmd+K does. The menu finds
 * every page, issue and host, as `search.ts` lists and weights them, with a
 * chip for each group to narrow it, remembers what's picked, and offers the
 * issue a pasted ID or link points at.
 */
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing } from "lit";
import { customElement } from "lit/decorators.js";
import { AtomController, registry } from "./AtomController.js";
import { t } from "./i18n.js";
import { searchHistoryKey } from "./env.js";
import {
  currentPage,
  currentValue,
  linkOptions,
  modes,
  needsYou,
  searchChips,
  searchOptions,
  type SearchWords,
} from "./search.js";
import { themeChoices } from "./theme/options.js";
import { page } from "./theme/picker.js";
import {
  backupsHref,
  homeHref,
  hosts,
  issueHref,
  listSettings,
  navigate,
  route,
  searchIssues,
} from "./triage.js";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-command-button.ts";
import "@timmo001/groundwork-ui/define/gw-command-menu.ts";

const decodeDetail = Schema.decodeUnknownOption(
  Schema.Struct({
    value: Schema.optional(Schema.String),
    query: Schema.optional(Schema.String),
  }),
);

/** A field of a menu event's `detail`, or empty. */
const detail = (event: Event, field: "value" | "query") =>
  Option.match(
    decodeDetail(event instanceof CustomEvent ? event.detail : null),
    { onNone: () => "", onSome: (found) => found[field] ?? "" },
  );

/** The pages a `go:` option names, other than an issue's. */
const pageHrefs = new Map([
  ["issues", homeHref],
  ["backups", backupsHref],
]);

const words = (): SearchWords => ({
  pages: t("search.pages"),
  issues: t("issues.title"),
  hosts: t("column.hosts"),
  actions: t("search.actions"),
  backups: t("backups.title"),
  link: t("search.link"),
  openIssue: t("search.openIssue"),
  showPressing: t("search.showPressing"),
  showWorth: t("search.showWorth"),
  showAll: t("search.showAll"),
  showHost: (host) => t("search.showHost", { host }),
  events: (count) => t("events", { count }),
  needYou: (count) => t("search.needYou", { count }),
  theme: (name) => t("search.theme", { name }),
  mode: (mode) => t("search.mode", { mode: t(`search.mode.${mode}`) }),
  state: (state) => t(`state.${state}`),
  kind: (kind) => t(`kind.${kind}`),
  worth: t("label.worth"),
});

/** Change the issue list's filters, keeping its sort, and show it. */
const showIssues = (filters: {
  readonly state?: ReadonlyArray<"new" | "regressed">;
  readonly host?: ReadonlyArray<string>;
  readonly label?: ReadonlyArray<"worth">;
}) => {
  const { sort, order, group } = registry.get(listSettings);

  registry.set(listSettings, {
    sort,
    order,
    ...(group !== undefined && { group }),
    ...filters,
  });
  navigate(homeHref);
};

@customElement("triage-search")
export class TriageSearch extends LitElement {
  static override styles = css`
    :host {
      display: inline-flex;
      max-width: 100%;
    }

    /* Where even a row of its own is too narrow, the name and the count wrap
       rather than being cut */
    gw-command-button::part(content) {
      flex-wrap: wrap;
      padding-block: var(--triage-space-1);
    }

    gw-command-button::part(label) {
      overflow: visible;
      white-space: normal;
    }

    /* Too narrow for a keyboard's hint, mouse or not: gw-app-bar keeps .nav
       at flex: none and wraps onto two rows rather than squeezing the button */
    @media (max-width: 39.99rem) {
      gw-command-button::part(key) {
        display: none;
      }
    }

    /* The longest name and a count of thousands share the smallest phone's row
       with the logo, the theme's button and More, or larger text's own row */
    @media (max-width: 21.99rem) {
      gw-command-button::part(chevron) {
        display: none;
      }
    }
  `;

  readonly #route = new AtomController(this, () => route);

  readonly #issues = new AtomController(this, () => searchIssues);

  readonly #hosts = new AtomController(this, () => hosts);

  readonly #words = words();

  /** A pasted issue ID or link the menu pins the issue for, or empty. */
  #link = "";

  #issueList() {
    return AsyncResult.getOrElse(this.#issues.value, () => []);
  }

  readonly #onSearch = (event: Event) => {
    const query = detail(event, "query");

    const link =
      linkOptions(query, this.#issueList(), this.#words).length > 0
        ? query
        : "";

    // Plain typing leaves the options be; only a link coming or going changes them
    if (link !== this.#link) {
      this.#link = link;
      this.requestUpdate();
    }
  };

  readonly #onPick = (event: Event) => {
    const [kind = "", ...rest] = detail(event, "value").split(":");
    const target = rest.join(":");

    this.#link = "";

    switch (kind) {
      case "go": {
        const [where = "", ...id] = target.split(":");

        navigate(
          where === "issue"
            ? issueHref(id.join(":"))
            : (pageHrefs.get(where) ?? homeHref),
        );
        break;
      }

      case "host":
        showIssues({ host: [target] });
        break;
      case "act":
        this.#act(target);
        break;
    }
  };

  #act(target: string) {
    const [action = "", ...args] = target.split(":");
    const argument = args.join(":");

    switch (action) {
      case "pressing":
        showIssues({ state: ["new", "regressed"] });
        break;
      case "worth":
        showIssues({ label: ["worth"] });
        break;
      case "all":
        showIssues({});
        break;
      case "theme":
        page.setTheme(argument);
        break;
      case "mode": {
        const mode = modes.find((known) => known === argument);

        if (mode !== undefined) {
          page.setMode(mode);
        }

        break;
      }
    }
  }

  override render() {
    const current = this.#route.value;
    const here = currentPage(current, this.#words);
    const issues = this.#issueList();
    const pressing = issues.filter(needsYou).length;

    const data = {
      issues,
      hosts: AsyncResult.getOrElse(this.#hosts.value, () => []),
      themes: themeChoices,
    };

    return html`<gw-command-button
        menu="search"
        label=${here.label}
        icon=${here.icon}
        >${
          pressing > 0
            ? html`<gw-chip
                size="xs"
                tone="danger"
                title=${this.#words.needYou(pressing)}
                >${pressing}</gw-chip
              >`
            : nothing
        }</gw-command-button
      >
      <gw-command-menu
        id="search"
        history-key=${searchHistoryKey}
        label=${t("search.label")}
        placeholder=${t("search.placeholder")}
        no-match-label=${t("search.noMatch")}
        chips-label=${t("search.chips")}
        value=${currentValue(current)}
        .options=${[
          ...linkOptions(this.#link, issues, this.#words),
          ...searchOptions(data, current, this.#words),
        ]}
        .chips=${searchChips(this.#words)}
        @search=${this.#onSearch}
        @pick=${this.#onPick}
      ></gw-command-menu>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "triage-search": TriageSearch;
  }
}
