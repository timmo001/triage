import {
  mdiAlertCircleOutline,
  mdiBellOffOutline,
  mdiCallMerge,
  mdiCheckCircleOutline,
  mdiChevronDown,
  mdiChevronRight,
  mdiClose,
  mdiDeleteOutline,
  mdiFilterVariant,
  mdiFilterVariantRemove,
  mdiFormatListGroup,
  mdiListStatus,
  mdiMagnify,
  mdiRefresh,
  mdiRestore,
  mdiServer,
  mdiSortAscending,
  mdiSortDescending,
  mdiTagOutline,
  mdiThumbDownOutline,
  mdiThumbUpOutline,
} from "@mdi/js";
import { WindowVirtualizerController } from "@tanstack/lit-virtual";
import {
  columnGroupingFeature,
  columnVisibilityFeature,
  createColumnHelper,
  createExpandedRowModel,
  createGroupedRowModel,
  FlexRender,
  functionalUpdate,
  type Header,
  type Row,
  type RowSelectionState,
  rowExpandingFeature,
  rowSelectionFeature,
  rowSortingFeature,
  type SortingState,
  TableController,
  tableFeatures,
} from "@tanstack/lit-table";
import { Api, Issue } from "@timmo001/effect-triage";
import { Equal, Exit, Option, Predicate, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing, type TemplateResult } from "lit";
import { customElement, query, state } from "lit/decorators.js";
import { join } from "lit/directives/join.js";
import { ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import {
  ActionController,
  type Failure,
  failureOf,
} from "./ActionController.js";
import { AtomController, registry } from "./AtomController.js";
import { t } from "./i18n.js";
import { changes } from "./read-only.js";
import { shared } from "./styles.js";
import {
  type BulkAction,
  bulkAction,
  collapsedGroups,
  collection,
  defaultStates,
  hosts,
  issueCounts,
  issueHref,
  issueList,
  ListSettings,
  listSettings,
  mergeIssues,
  removeIssues,
  type RowHeights,
  rowHeights,
  searchIssues,
  tokenValues,
} from "./triage.js";
import {
  type Confirmation,
  stoppedBy,
  type TriageDelete,
} from "./triage-delete.js";
import "./triage-filter.js";
import "@timmo001/groundwork-ui/define/gw-divider.ts";
import "@timmo001/groundwork-ui/define/layout.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import "@timmo001/groundwork-ui/define/gw-sheet.ts";
import type { GwSheet } from "@timmo001/groundwork-ui/gw-sheet.ts";
import {
  ago,
  formatPercent,
  formatTime,
  icon,
  renderDefect,
  renderEmpty,
  renderError,
  renderLoadMoreFailed,
  requestValues,
  run,
  shown,
  shownPlain,
  stateBadge,
  type TokenValues,
} from "./ui.js";

const features = tableFeatures({
  rowSortingFeature,
  rowSelectionFeature,
  columnGroupingFeature,
  groupedRowModel: createGroupedRowModel(),
  rowExpandingFeature,
  expandedRowModel: createExpandedRowModel(),
  columnVisibilityFeature,
});

type IssueRow = Row<typeof features, Api.IssueSummary>;

const stateTitles: Record<Issue.State, string> = {
  regressed: t("state.regressed"),
  new: t("state.new"),
  ongoing: t("state.ongoing"),
  quiet: t("state.quiet"),
  resolved: t("state.resolved"),
  muted: t("state.muted"),
};

const kindTitles: Record<Issue.Kind, string> = {
  Crash: t("kinds.Crash"),
  UnitFailure: t("kinds.UnitFailure"),
  OutOfMemory: t("kinds.OutOfMemory"),
  LogError: t("kinds.LogError"),
};

const labelTitles: Record<Api.LabelFilter, string> = {
  worth: t("label.worth"),
  noise: t("label.noise"),
  none: t("label.none"),
};

const sortTitles: Record<Api.IssueSort, string> = {
  lastSeen: t("sort.lastSeen"),
  firstSeen: t("sort.firstSeen"),
  worth: t("sort.worth"),
  count: t("sort.count"),
  title: t("sort.title"),
};

const groupTitles: Record<Api.IssueGrouping, string> = {
  state: t("group.state"),
  kind: t("group.kind"),
  label: t("group.label"),
};

const dash = html`<span class="muted-text">-</span>`;

const column = createColumnHelper<typeof features, Api.IssueSummary>();

/** The issue list's columns, showing the values behind tokens in `values`. */
const columnsFor = (values: TokenValues) =>
  column.columns([
    column.display({ id: "select", enableSorting: false }),
    column.accessor("state", {
      header: t("column.state"),
      enableSorting: false,
      cell: ({ getValue }) => stateBadge(getValue()),
    }),
    column.accessor("title", {
      header: t("column.issue"),
      cell: ({ row: { original: issue } }) => html`
        <a href=${issueHref(issue.id)}>${shown(issue.title, values)}</a>
        <div class="secondary small muted-text">
          ${join(
            [
              stateBadge(issue.state),
              t("events", { count: issue.count }),
              ago(issue.lastSeen),
              ...(issue.worth === undefined
                ? []
                : [t("issues.worth", { percent: formatPercent(issue.worth) })]),
              ...(issue.label === undefined ? [] : [labelTitles[issue.label]]),
              issue.hosts.join(", "),
            ],
            " · ",
          )}
        </div>
      `,
    }),
    column.accessor("kind", { header: t("column.kind"), enableSorting: false }),
    column.accessor((issue) => issue.label ?? "none", {
      id: "label",
      header: t("column.label"),
      enableSorting: false,
      cell: ({ getValue }) =>
        getValue() === "none" ? dash : labelTitles[getValue()],
    }),
    column.accessor((issue) => issue.worth, {
      id: "worth",
      header: t("column.worth"),
      sortDescFirst: true,
      cell: ({ getValue }) => {
        const worth = getValue();

        return worth === undefined ? dash : formatPercent(worth);
      },
    }),
    column.accessor("count", {
      header: t("column.events"),
      sortDescFirst: true,
    }),
    column.accessor((issue) => issue.hosts.join(", "), {
      id: "hosts",
      header: t("column.hosts"),
      enableSorting: false,
    }),
    column.accessor("lastSeen", {
      header: t("column.lastSeen"),
      sortDescFirst: true,
      cell: ({ getValue }) =>
        html`<span title=${formatTime(getValue())}>${ago(getValue())}</span>`,
    }),
    column.accessor("firstSeen", {
      header: t("column.firstSeen"),
      sortDescFirst: true,
    }),
  ]);

/** Columns kept for sorting and grouping, but not shown. */
const columnVisibility = { kind: false, firstSeen: false };

/** The cell classes that align and size each column. */
const cellClasses = new Map([
  ["title", "title"],
  ["label", "small wide"],
  ["worth", "number"],
  ["count", "number"],
  ["hosts", "small wide"],
  ["lastSeen", "when"],
]);

/** How a sorted column reads to assistive tech, and the arrow it shows. */
const sortedAs = {
  asc: ["ascending", " ↑"],
  desc: ["descending", " ↓"],
} as const;

const actions: ReadonlyArray<
  readonly [title: string, icon: string, action: BulkAction, failed: string]
> = [
  [
    t("action.resolve"),
    mdiCheckCircleOutline,
    { status: "resolved" },
    t("failed.resolve"),
  ],
  [t("action.mute"), mdiBellOffOutline, { status: "muted" }, t("failed.mute")],
  [t("action.reopen"), mdiRestore, { status: "open" }, t("failed.reopen")],
  [t("label.worth"), mdiThumbUpOutline, { label: "worth" }, t("failed.label")],
  [
    t("label.noise"),
    mdiThumbDownOutline,
    { label: "noise" },
    t("failed.label"),
  ],
];

/** What to say of a bulk action some issues failed, and which went through. */
const partly = (
  what: string,
  done: number,
  results: ReadonlyArray<Exit.Exit<unknown, unknown>>,
): Failure | undefined => {
  const failed = results.filter(Exit.isFailure);
  const [first] = failed;
  const failure = first === undefined ? undefined : failureOf(what, first);

  return failure === undefined || done === 0
    ? failure
    : {
        what,
        why: `${t("failed.partial", {
          done,
          total: results.length,
          failed: failed.length,
        })} ${failure.why}`,
      };
};

/** Load the next page once the last drawn row is this close to the end. */
const loadAhead = 10;

/** Below this width the list shows one cell with a secondary line. */
const narrowWidth = 640;

type FilterName = "state" | "host" | "kind" | "label";

const filterNames: ReadonlyArray<FilterName> = [
  "state",
  "host",
  "kind",
  "label",
];

/** Matches where the filters open as a bottom sheet, one at a time. */
const sheetQuery = window.matchMedia("(max-width: 39.99rem)");

/** The columns a row shows, in order, after the selection checkbox. */
const shownColumns = columnsFor(new Map()).flatMap((definition) => {
  const id =
    definition.id ??
    ("accessorKey" in definition ? definition.accessorKey : undefined);

  return id === undefined || id === "select" || id in columnVisibility
    ? []
    : [id];
});

/** Placeholder widths for each column's text. */
const skeletonWidths = new Map([
  ["state", "4rem"],
  ["label", "3rem"],
  ["worth", "2rem"],
  ["count", "2rem"],
  ["hosts", "5rem"],
  ["lastSeen", "5rem"],
]);

/** Title widths for skeleton rows, so they don't look like a solid block. */
const skeletonTitleWidths = [72, 54, 86, 63, 47, 78, 59];

const skeletonRow = (index: number, height: number) => html`
  <div class="row" style="height: ${height}px">
    <span></span>
    ${shownColumns.map(
      (id) => html`
        <div class=${cellClasses.get(id) ?? ""} role="cell">
          <gw-skeleton-text
            style="--gw-skeleton-width: ${
              id === "title"
                ? `${skeletonTitleWidths[index % skeletonTitleWidths.length]}%`
                : (skeletonWidths.get(id) ?? "4rem")
            }"
          ></gw-skeleton-text>
          ${
            id === "title"
              ? html`<div class="secondary small">
                  <gw-skeleton-text
                    style="--gw-skeleton-width: 60%"
                  ></gw-skeleton-text>
                </div>`
              : nothing
          }
        </div>
      `,
    )}
  </div>
`;

const decodeSettings = Schema.decodeUnknownSync(ListSettings);

/**
 * The table state the saved settings control. Kept per settings object, so
 * the table sees the same state until the settings change.
 */
const tableState = new WeakMap<
  ListSettings,
  { readonly sorting: SortingState; readonly grouping: Array<string> }
>();

const tableStateOf = (settings: ListSettings) => {
  const known = tableState.get(settings);

  if (known !== undefined) {
    return known;
  }

  const derived = {
    sorting: [{ id: settings.sort, desc: settings.order === "desc" }],
    grouping: settings.group === undefined ? [] : [settings.group],
  };

  tableState.set(settings, derived);

  return derived;
};

const isKind = Schema.is(Issue.Kind);

const isLabelFilter = Schema.is(Api.LabelFilter);

const isState = Schema.is(Issue.State);

const groupTitle = (row: IssueRow) => {
  const value = String(row.groupingValue);

  if (row.groupingColumnId === "kind" && isKind(value)) {
    return kindTitles[value];
  }

  if (row.groupingColumnId === "label" && isLabelFilter(value)) {
    return labelTitles[value];
  }

  if (row.groupingColumnId === "state" && isState(value)) {
    return stateTitles[value];
  }

  return value;
};

const toOptions = (titles: Record<string, string>) =>
  Object.entries(titles).map(([value, title]) => ({ value, title }));

const kindOptions = toOptions(kindTitles);

const labelOptions = toOptions(labelTitles);

@customElement("triage-issues")
export class TriageIssues extends LitElement {
  static override styles = [
    shared,
    css`
      .toolbar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--triage-space-2);
        margin: var(--triage-space-3) 0;
      }

      label {
        display: inline-flex;
        align-items: center;
        gap: var(--triage-space-1-5);
        font-size: var(--triage-font-size-s);
      }

      .bar {
        position: sticky;
        top: 0;
        z-index: 2;
        margin-inline: calc(-1 * var(--triage-gutter, 0rem));
        padding: var(--triage-space-2) var(--triage-gutter, 0rem);
        background: var(--triage-bg);
        border-bottom: var(--triage-border-width) solid var(--triage-border);
        container: bar / inline-size;
      }

      .bar .toolbar {
        flex-wrap: nowrap;
        margin: 0;
        /* The kit's controls at 36px, the bar's height, before density */
        --gw-button-scale: 0.9;
        --gw-menu-button-scale: 0.9;
        --gw-field-scale: 0.9;
      }

      .search {
        min-width: 0;
      }

      .bar .toolbar > * {
        flex: none;
      }

      .bar .toolbar > .search {
        flex: 1 1 14rem;
      }

      @container bar (width < 46rem) {
        .bar .toolbar > .search {
          flex-basis: 6rem;
        }
      }

      /* A phone with large text, where the toolbar's two rows scroll away and
         leave the page to what's selected */
      @media (max-width: 15.99rem) {
        .bar {
          top: -5.25rem;
        }

        /* A long message scrolls, rather than covering the issues */
        .bar .failure {
          --gw-alert-max-block-size: 35vh;
        }
      }

      /* The filters and search take the first row, and the rest the next,
         without their chevrons */
      @container bar (width < 16rem) {
        .bar .toolbar {
          flex-wrap: wrap;
        }

        .bar .toolbar > .search {
          flex-basis: calc(100% - 4rem);
        }

        .bar gw-menu-button::part(chevron) {
          display: none;
        }
      }

      /* Filters that are on tint the button and count them in its corner */
      .filters {
        position: relative;
        display: inline-flex;
      }

      .filters > gw-button.active {
        --gw-button-tone: var(--gw-color-accent);
      }

      .filters > .count {
        position: absolute;
        top: calc(-1 * var(--triage-space-1-5));
        right: calc(-1 * var(--triage-space-1-5));
        min-width: 1rem;
        padding: 0 var(--triage-space-1);
        line-height: 1rem;
        color: var(--triage-bg);
        background: var(--triage-accent);
        pointer-events: none;
      }

      .bar .selection {
        margin: var(--triage-space-2) 0 0;
      }

      .list {
        margin-top: var(--triage-space-3);
      }

      /* The filters sit edge to edge in the sheet, each with its own
         dividers, and reach its padding with --triage-filter-inset */
      .options {
        --triage-filter-inset: var(--triage-space-4);
      }

      .options::part(body) {
        gap: 0;
        padding-block: 0;
      }

      .options .suggested {
        margin-inline: calc(-1 * var(--triage-filter-inset));
        padding: var(--triage-space-3) var(--triage-filter-inset);
        border-bottom: var(--triage-border-width) solid var(--triage-border);
      }

      .count {
        min-width: 1.5rem;
        padding: var(--triage-space-0-5) var(--triage-space-1-5);
        font-size: var(--triage-font-size-xs);
        font-variant-numeric: tabular-nums;
        text-align: center;
        border-radius: var(--triage-border-radius-pill);
        background: var(--triage-border);
      }

      .selection {
        padding: var(--triage-space-2) var(--triage-space-3);
        background: var(--triage-surface);
        border: var(--triage-border-width) solid var(--triage-accent);
        border-radius: var(--triage-border-radius-md);
      }
      .list {
        container-type: inline-size;
        background: var(--triage-surface);
        border: var(--triage-border-width) solid var(--triage-border);
        border-radius: var(--triage-border-radius-md);
      }

      .skeleton {
        box-sizing: border-box;
        overflow: hidden;
        animation: fade-in var(--triage-duration-normal) ease-in both;
      }

      .skeleton .row {
        box-sizing: border-box;
        overflow: hidden;
      }

      @keyframes fade-in {
        from {
          opacity: 0;
        }
      }

      @media (prefers-reduced-motion: reduce) {
        .skeleton {
          animation: none;
        }
      }

      .row {
        display: grid;
        grid-template-columns:
          1.5rem 7rem minmax(0, 1fr)
          6rem 4rem 4rem minmax(0, 8rem) 8rem;
        gap: var(--triage-space-3);
        align-items: center;
        padding: var(--triage-space-2) var(--triage-space-3);
        border-bottom: var(--triage-border-width) solid var(--triage-border);
      }

      .row > input[type="checkbox"],
      .group > input[type="checkbox"] {
        width: 1rem;
        height: 1rem;
        margin: 0;
        justify-self: center;
        accent-color: var(--triage-accent);
      }

      .group > input[type="checkbox"] {
        margin-inline: var(--triage-space-1);
      }

      @container (width < 60rem) {
        .row {
          grid-template-columns: 1.5rem 7rem minmax(0, 1fr) 4rem 4rem 8rem;
        }

        .wide {
          display: none;
        }
      }

      .secondary {
        display: none;
        margin-top: var(--triage-space-1);
      }

      @container (width < 40rem) {
        .row {
          grid-template-columns: 1.5rem minmax(0, 1fr);
        }

        .row > [role="cell"]:not(.title),
        .row > [role="columnheader"] {
          display: none;
        }

        .secondary {
          display: block;
        }
      }

      @media (min-width: 40rem) {
        .options triage-filter[expanded] {
          flex: 1 0 auto;
        }
      }

      @media (max-width: 39.99rem) {
        .list {
          margin-inline: calc(-1 * var(--triage-gutter, 0rem));
          border-inline: 0;
          border-radius: 0;
        }
      }

      .head {
        font-size: var(--triage-font-size-xs);
        font-weight: var(--triage-font-weight-semibold);
        color: var(--triage-muted);
      }

      .head button {
        padding: 0;
        border: 0;
        background: none;
        color: inherit;
        font-weight: inherit;
        text-align: inherit;
      }

      .group {
        display: flex;
        align-items: center;
        gap: var(--triage-space-3);
        padding: 0 0 0 var(--triage-space-3);
        font-size: var(--triage-font-size-m);
        font-weight: var(--triage-font-weight-semibold);
        background: var(--triage-bg);
        border-bottom: var(--triage-border-width) solid var(--triage-border);
      }

      .group-toggle {
        flex: 1;
        gap: var(--triage-space-2);
        padding: var(--triage-space-3) var(--triage-space-3)
          var(--triage-space-3) 0;
        font-weight: inherit;
        background: none;
        border: 0;
        border-radius: 0;
        text-align: start;
      }

      .group-toggle .icon {
        width: 1.35em;
        height: 1.35em;
        color: var(--triage-accent);
      }

      .group-toggle .muted-text {
        margin-inline-start: auto;
        font-size: var(--triage-font-size-s);
        font-weight: var(--triage-font-weight-normal);
      }

      .title a {
        color: inherit;
        text-decoration: none;
        overflow-wrap: anywhere;
      }

      .title a:hover {
        text-decoration: underline;
      }

      .number {
        text-align: right;
        font-variant-numeric: tabular-nums;
      }

      .small {
        font-size: var(--triage-font-size-s);
      }

      .head .small {
        font-size: inherit;
      }

      .when {
        white-space: nowrap;
      }
    `,
  ];

  @state() accessor rowSelection: RowSelectionState = {};

  /**
   * The filters showing their options, until one is toggled. The sheet
   * starts with only the first, the side panel with all of them.
   */
  @state() accessor openFilters: ReadonlyArray<FilterName> | undefined =
    undefined;

  #isOpen(name: FilterName) {
    return (
      this.openFilters ?? (sheetQuery.matches ? ["state"] : filterNames)
    ).includes(name);
  }

  #toggleFilter(name: FilterName, open: boolean) {
    if (sheetQuery.matches) {
      this.openFilters = open ? [name] : [];

      return;
    }

    this.openFilters = filterNames.filter((filter) =>
      filter === name ? open : this.#isOpen(filter),
    );
  }

  /** The skeleton filling the window while a fresh list loads. */
  @query(".list.skeleton") accessor skeleton: HTMLElement | null = null;

  /** The filters sheet, opened from the toolbar. */
  @query("#options") accessor options: GwSheet | null = null;

  /** The rows, whose offset tells the virtualiser where the list starts. */
  @query('[role="rowgroup"]') accessor rowGroup: HTMLElement | null = null;

  /** The selection action bar, shown while at least one loaded issue is ticked. */
  @query(".selection") accessor selectionBar: HTMLElement | null = null;

  /** The select-all checkbox in the table header, or a toolbar fallback. */
  @query('.head input[type="checkbox"]')
  accessor selectAllCheckbox: HTMLElement | null = null;

  @query(".bar gw-input, .bar gw-button")
  accessor toolbarFallback: HTMLElement | null = null;

  readonly #settings = new AtomController(this, () => listSettings);

  readonly #collapsed = new AtomController(this, () => collapsedGroups);

  readonly #issues = new AtomController(this, () => issueList);

  readonly #counts = new AtomController(this, () => issueCounts);

  readonly #hosts = new AtomController(this, () => hosts);

  readonly #collection = new AtomController(this, () => collection);

  readonly #tokenValues = new AtomController(this, () => tokenValues);

  @query("triage-delete") accessor confirm: TriageDelete | null = null;

  /** The columns, and the values behind tokens they were built with. */
  #columns:
    | {
        readonly values: TokenValues;
        readonly columns: ReturnType<typeof columnsFor>;
      }
    | undefined;

  readonly #action = new ActionController(this);

  readonly #rowHeights = new AtomController(this, () => rowHeights);

  readonly #table = new TableController<typeof features, Api.IssueSummary>(
    this,
  );

  readonly #virtualizer = new WindowVirtualizerController<HTMLDivElement>(
    this,
    { count: 0, estimateSize: () => 46, overscan: 10 },
  );

  /** The settings the shown rows were loaded for. */
  #shownSettings: ListSettings | undefined;

  #search: ReturnType<typeof setTimeout> | undefined;

  #layout(): keyof RowHeights {
    return this.getBoundingClientRect().width < narrowWidth ? "narrow" : "wide";
  }

  /**
   * Rows standing in for issues that are loading. Without a count there are
   * enough to fill the window, and `updated` sizes them to stop at its end.
   */
  #renderSkeleton(count?: number) {
    const height = this.#rowHeights.value[this.#layout()];

    return html`
      <div
        class=${count === undefined ? "list skeleton" : "skeleton"}
        role="progressbar"
        aria-label=${
          count === undefined ? t("issues.loading") : t("issues.loadingMore")
        }
      >
        ${Array.from(
          { length: count ?? Math.ceil(window.innerHeight / height) },
          (_, index) => skeletonRow(index, height),
        )}
      </div>
    `;
  }

  /**
   * Change the list settings, dropping any that are cleared. Values come
   * from the page's own controls, and are checked against the schema.
   */
  #update(change: {
    readonly [K in keyof ListSettings]?:
      string | boolean | ReadonlyArray<string> | undefined;
  }) {
    const next = decodeSettings(
      Object.fromEntries(
        Object.entries({ ...this.#settings.value, ...change }).filter(
          ([, value]) =>
            value === true ||
            (value !== undefined && value !== false && value.length > 0),
        ),
      ),
    );

    if (Equal.equals(next, this.#settings.value)) {
      return;
    }

    if (window.scrollY > 0) {
      window.scrollTo({ top: 0 });
    }

    registry.set(listSettings, next);
    this.#clearSelection();
  }

  /**
   * Change the states shown. Nothing ticked means every state, and the
   * defaults are kept as no setting, so they follow any change to them.
   */
  #updateStates(states: ReadonlyArray<string>) {
    if (states.length === 0) {
      this.#update({ state: Issue.State.literals });

      return;
    }

    this.#update({
      state:
        states.length === defaultStates.length &&
        defaultStates.every((state) => states.includes(state))
          ? undefined
          : states,
    });
  }

  #refresh() {
    this.#loadingMore = false;
    registry.refresh(issueList);
    registry.refresh(issueCounts);
    registry.refresh(searchIssues);
    registry.refresh(hosts);
    registry.refresh(collection);
  }

  /** Say when the server can't collect what it's meant to. */
  #renderNotice() {
    const homeAssistant = AsyncResult.getOrElse(
      this.#collection.value,
      () => undefined,
    )?.homeAssistant;

    return homeAssistant === "noJournal"
      ? html`<gw-alert class="message" tone="warning"
          >${t("issues.homeAssistantNotCollected")}</gw-alert
        >`
      : nothing;
  }

  #renderBar(selected: ReadonlyArray<string>) {
    const settings = this.#settings.value;

    const filtering = [
      settings.state,
      settings.host,
      settings.kind,
      settings.label,
      settings.suggested,
    ].filter((value) => value !== undefined).length;

    return html`
      <div class="toolbar">
        <span class="filters">
          <gw-button
            variant="neutral"
            appearance="outlined"
            labels="auto"
            icon=${mdiFilterVariant}
            label=${filtering === 0 ? t("filters") : `${t("filters")} (${filtering})`}
            class=${filtering === 0 ? "" : "active"}
            @click=${() => this.options?.toggle()}
            >${t("filters")}</gw-button
          >${
            filtering === 0
              ? nothing
              : html`<span class="count" aria-hidden="true">${filtering}</span>`
          }
        </span>
        <gw-input
          class="search"
          type="search"
          label-hidden
          label=${t("issues.search")}
          placeholder=${t("issues.search")}
          icon=${mdiMagnify}
          .value=${settings.search ?? ""}
          @input=${(event: Event) => {
            const input = event.target;

            if (!(input instanceof HTMLInputElement)) {
              return;
            }

            clearTimeout(this.#search);
            this.#search = setTimeout(
              () => this.#update({ search: input.value }),
              300,
            );
          }}
        ></gw-input>
        <gw-menu-button
          appearance="outlined"
          labels="auto"
          heading=${t("group.by")}
          icon=${mdiFormatListGroup}
          label=${
            settings.group === undefined
              ? t("group.button")
              : groupTitles[settings.group]
          }
          ?active=${settings.group !== undefined}
          .items=${[
            ["", t("group.nothing")] as const,
            ...Object.entries(groupTitles),
          ].map(([value, label]) => ({
            value,
            label,
            checked: value === (settings.group ?? ""),
          }))}
          @select=${(event: CustomEvent<{ readonly value: string }>) =>
            this.#update({ group: event.detail.value })}
        ></gw-menu-button>
        <gw-menu-button
          appearance="outlined"
          labels="auto"
          heading=${t("sort.by")}
          icon=${settings.order === "asc" ? mdiSortAscending : mdiSortDescending}
          label=${sortTitles[settings.sort]}
          .items=${[
            ...Object.entries(sortTitles).map(([sort, label]) => ({
              value: `sort:${sort}`,
              label,
              checked: sort === settings.sort,
            })),
            {
              value: "order:asc",
              label: t("sort.ascending"),
              checked: settings.order === "asc",
              separator: true,
            },
            {
              value: "order:desc",
              label: t("sort.descending"),
              checked: settings.order !== "asc",
            },
          ]}
          @select=${(event: CustomEvent<{ readonly value: string }>) => {
            const [key, value] = event.detail.value.split(":");

            this.#update(key === "order" ? { order: value } : { sort: value });
          }}
        ></gw-menu-button>
        <gw-button
          variant="neutral"
          appearance="outlined"
          labels="hide"
          icon=${mdiRefresh}
          ?loading=${this.#issues.value.waiting}
          @click=${() => this.#refresh()}
          >${t("refresh")}</gw-button
        >
      </div>
      ${this.#renderSelection(selected)} ${this.#action.render("selection")}
    `;
  }

  #renderOptions() {
    const settings = this.#settings.value;
    const counts = AsyncResult.getOrElse(this.#counts.value, () => undefined);
    const known = AsyncResult.getOrElse(this.#hosts.value, () => []);

    return html`
      <gw-sheet
        id="options"
        class="options"
        heading=${t("filters")}
        close-label=${t("close")}
      >
        <gw-button
          slot="actions"
          size="small"
          variant="neutral"
          appearance="plain"
          icon=${mdiFilterVariantRemove}
          ?disabled=${
            settings.state === undefined &&
            settings.host === undefined &&
            settings.kind === undefined &&
            settings.label === undefined &&
            settings.suggested === undefined
          }
          @click=${() =>
            this.#update({
              state: undefined,
              host: undefined,
              kind: undefined,
              label: undefined,
              suggested: undefined,
            })}
          >${t("filters.clear")}</gw-button
        >
        <gw-switch
          class="suggested"
          label=${t("mergeSuggestions.filter")}
          .checked=${settings.suggested === true}
          @change=${(event: Event) => {
            if (event.target instanceof HTMLInputElement) {
              this.#update({ suggested: event.target.checked });
            }
          }}
        ></gw-switch>
        <triage-filter
          label=${t("filter.state")}
          path=${mdiListStatus}
          .options=${Issue.State.literals.map((state) => ({
            value: state,
            title: stateTitles[state],
            count: counts?.states[state],
          }))}
          .expanded=${this.#isOpen("state")}
          style="--triage-filter-color: var(--triage-ongoing)"
          @filter-toggle=${(event: CustomEvent<boolean>) =>
            this.#toggleFilter("state", event.detail)}
          .value=${settings.state ?? defaultStates}
          .defaultValue=${defaultStates}
          @filter-change=${(event: CustomEvent<ReadonlyArray<string>>) =>
            this.#updateStates(event.detail)}
        ></triage-filter>
        <triage-filter
          label=${t("filter.host")}
          path=${mdiServer}
          ?loading=${AsyncResult.isInitial(this.#hosts.value)}
          .expanded=${this.#isOpen("host")}
          style="--triage-filter-color: var(--triage-new)"
          @filter-toggle=${(event: CustomEvent<boolean>) =>
            this.#toggleFilter("host", event.detail)}
          .options=${known.map((host) => ({
            value: host.host,
            title: host.host,
            count: host.issues,
          }))}
          .value=${settings.host ?? []}
          @filter-change=${(event: CustomEvent<ReadonlyArray<string>>) =>
            this.#update({ host: event.detail })}
        ></triage-filter>
        <triage-filter
          label=${t("filter.kind")}
          path=${mdiAlertCircleOutline}
          .options=${kindOptions}
          .expanded=${this.#isOpen("kind")}
          style="--triage-filter-color: var(--triage-regressed)"
          @filter-toggle=${(event: CustomEvent<boolean>) =>
            this.#toggleFilter("kind", event.detail)}
          .value=${settings.kind ?? []}
          @filter-change=${(event: CustomEvent<ReadonlyArray<string>>) =>
            this.#update({ kind: event.detail })}
        ></triage-filter>
        <triage-filter
          label=${t("filter.label")}
          path=${mdiTagOutline}
          .options=${labelOptions}
          .expanded=${this.#isOpen("label")}
          style="--triage-filter-color: var(--triage-resolved)"
          @filter-toggle=${(event: CustomEvent<boolean>) =>
            this.#toggleFilter("label", event.detail)}
          .value=${settings.label ?? []}
          @filter-change=${(event: CustomEvent<ReadonlyArray<string>>) =>
            this.#update({ label: event.detail })}
        ></triage-filter>
      </gw-sheet>
    `;
  }

  #renderSelection(ids: ReadonlyArray<string>) {
    if (ids.length === 0) {
      return nothing;
    }

    return html`
      <gw-row
        class="selection"
        scroll="narrow"
        role="group"
        aria-label=${t("selection.label")}
      >
        <span>${t("selection.count", { count: ids.length })}</span>
        ${actions.map(
          ([title, path, action, failed]) => html`
            <gw-button
              size="small"
              variant="neutral"
              appearance="outlined"
              labels="auto"
              icon=${path}
              ?loading=${this.#action.isPending(title)}
              ${changes(this.#action.isOff(title))}
              @click=${() => void this.#change(title, ids, action, failed)}
              >${title}</gw-button
            >
          `,
        )}
        ${
          ids.length < 2
            ? nothing
            : html`
                <gw-button
                  size="small"
                  variant="neutral"
                  appearance="outlined"
                  labels="auto"
                  icon=${mdiCallMerge}
                  ?loading=${this.#action.isPending("merge")}
                  ${changes(this.#action.isOff("merge"))}
                  @click=${() => void this.#mergeAll(ids)}
                  >${t("selection.merge")}</gw-button
                >
              `
        }
        <gw-divider orientation="vertical"></gw-divider>
        <gw-button
          size="small"
          variant="danger"
          appearance="outlined"
          labels="auto"
          icon=${mdiDeleteOutline}
          ${changes(this.#action.isOff("delete"))}
          @click=${(event: MouseEvent) => this.#askDelete(event, ids)}
          >${t("delete.action")}</gw-button
        >
        <gw-button
          size="small"
          variant="neutral"
          appearance="plain"
          labels="auto"
          icon=${mdiClose}
          @click=${() => this.#clearSelection({ focus: true })}
          >${t("selection.clear")}</gw-button
        >
      </gw-row>
    `;
  }

  #clearSelection(options?: { readonly focus?: boolean }) {
    this.rowSelection = {};
    this.#action.clear();

    if (options?.focus === true) {
      void this.#focusAfterSelectionCleared();
    }
  }

  /** Unticks the issues an action is done with. */
  #untick(done: ReadonlySet<string>) {
    this.rowSelection = Object.fromEntries(
      Object.entries(this.rowSelection).filter(([id]) => !done.has(id)),
    );
  }

  async #focusAfterSelectionCleared() {
    await this.updateComplete;

    if (this.selectionBar !== null) {
      return;
    }

    const target = this.selectAllCheckbox ?? this.toolbarFallback;

    if (target instanceof LitElement) {
      await target.updateComplete;
    }

    target?.focus();
  }

  /** Changes the ticked issues, leaving those that failed ticked. */
  async #change(
    title: string,
    ids: ReadonlyArray<string>,
    action: BulkAction,
    failed: string,
  ) {
    const ok = await this.#action.run("selection", title, async () => {
      registry.set(bulkAction, { ids, action });

      const exit = await run(bulkAction);

      if (Exit.isFailure(exit)) {
        return failureOf(failed, exit);
      }

      const done = ids.filter((_, index) => {
        const result = exit.value[index];

        return result !== undefined && Exit.isSuccess(result);
      });

      this.#untick(new Set(done));

      return partly(failed, done.length, exit.value);
    });

    if (ok) {
      void this.#focusAfterSelectionCleared();
    }

    return ok;
  }

  async #mergeAll(ids: ReadonlyArray<string>) {
    const ok = await this.#action.run("selection", "merge", async () => {
      registry.set(mergeIssues, {
        payload: { ids },
      });

      const exit = await run(mergeIssues);

      if (Exit.isSuccess(exit)) {
        this.#untick(new Set(ids));
      }

      return failureOf(t("failed.merge"), exit);
    });

    if (ok) {
      void this.#focusAfterSelectionCleared();
    }

    return ok;
  }

  #askDelete(event: MouseEvent, ids: ReadonlyArray<string>) {
    if (this.#action.busy) {
      return;
    }

    const loaded =
      AsyncResult.getOrElse(this.#issues.value, () => undefined)?.items ?? [];

    if (event.currentTarget instanceof Element) {
      void this.confirm?.ask(
        event.currentTarget,
        this.#deletion(loaded.filter((issue) => ids.includes(issue.id))),
      );
    }
  }

  /** Deletes the ticked issues, unticking each one that goes. */
  #deletion(issues: ReadonlyArray<Api.IssueSummary>): Confirmation {
    const total = issues.length;
    const [first] = issues;

    const confirmation: Confirmation = {
      text:
        total === 1 && first !== undefined
          ? [
              t("delete.selectedConfirm", {
                title: shownPlain(first.title, this.#tokenValues.value),
                events: t("events", { count: first.count }),
              }),
              t("delete.merged"),
              t("delete.again"),
            ]
          : [
              t("delete.issuesConfirm", { count: total }),
              t("delete.issuesMerged"),
              t("delete.issuesAgain"),
            ],
      run: async (progress) => {
        let done = 0;

        const report = () => {
          if (total > 1) {
            progress(
              t("delete.progress", {
                done: Math.min(done + 1, total),
                total,
              }),
            );
          }
        };

        report();
        registry.set(removeIssues, {
          ids: issues.map((issue) => issue.id),
          onDone: () => {
            done += 1;
            report();
          },
        });

        const exit = await run(removeIssues);

        if (Exit.isFailure(exit)) {
          return stoppedBy(exit.cause, confirmation);
        }

        const failed = issues.flatMap((issue, index) => {
          const result = exit.value[index];

          if (result === undefined || Exit.isSuccess(result)) {
            return [];
          }

          const stopped = stoppedBy(result.cause, confirmation);

          // Already deleted elsewhere, which is what was asked for
          return stopped.back === true ? [] : [{ issue, stopped }];
        });

        const deleted = new Set(issues.map((issue) => issue.id));

        for (const { issue } of failed) {
          deleted.delete(issue.id);
        }

        this.#untick(deleted);

        const [failure] = failed;

        if (failure === undefined) {
          void this.#focusAfterSelectionCleared();

          return undefined;
        }

        return failed.length === total
          ? failure.stopped
          : {
              message: t("delete.partial", {
                done: deleted.size,
                total,
                failed: failed.length,
              }),
              retry: this.#deletion(failed.map(({ issue }) => issue)),
            };
      },
    };

    return confirmation;
  }

  #renderHeader(header: Header<typeof features, Api.IssueSummary>) {
    const sorted = header.column.getIsSorted();

    const [ariaSort, arrow] =
      sorted === false ? (["none", ""] as const) : sortedAs[sorted];

    return html`
      <div
        class=${cellClasses.get(header.column.id) ?? ""}
        role="columnheader"
        aria-sort=${ariaSort}
      >
        ${
          header.column.getCanSort()
            ? html`<button @click=${header.column.getToggleSortingHandler()}>
                ${FlexRender({ header })}${arrow}
              </button>`
            : FlexRender({ header })
        }
      </div>
    `;
  }

  #renderCheckbox(row: IssueRow, label: string) {
    return html`
      <input
        type="checkbox"
        aria-label=${label}
        .checked=${row.getIsSelected()}
        .indeterminate=${row.getIsSomeSelected()}
        @click=${row.getToggleSelectedHandler()}
      />
    `;
  }

  #renderRow(row: IssueRow) {
    if (row.getIsGrouped()) {
      const expanded = row.getIsExpanded();

      return html`
        ${this.#renderCheckbox(
          row,
          t("selection.group", { group: groupTitle(row) }),
        )}
        <button
          class="group-toggle"
          aria-expanded=${expanded}
          @click=${() => {
            const collapsed = this.#collapsed.value.filter(
              (id) => id !== row.id,
            );

            registry.set(
              collapsedGroups,
              expanded ? [...collapsed, row.id] : collapsed,
            );
          }}
        >
          ${icon(expanded ? mdiChevronDown : mdiChevronRight)}
          <span class="group-name">${groupTitle(row)}</span>
          <span class="muted-text"
            >${t("group.loaded", { count: row.subRows.length })}</span
          >
        </button>
      `;
    }

    return repeat(
      row.getVisibleCells(),
      (cell) => cell.id,
      (cell) =>
        cell.column.id === "select"
          ? this.#renderCheckbox(
              row,
              t("selection.issue", { title: row.original.title }),
            )
          : html`<div
              class=${cellClasses.get(cell.column.id) ?? ""}
              role="cell"
            >
              ${FlexRender({ cell })}
            </div>`,
    );
  }

  /** `end` closes the table: skeletons while more load, or an error. */
  #renderList(
    issues: Array<Api.IssueSummary>,
    end: TemplateResult | typeof nothing,
  ) {
    const settings = this.#settings.value;
    const collapsed = this.#collapsed.value;

    const values = this.#tokenValues.value;

    // Rebuilt only when new values behind tokens arrive.
    if (this.#columns?.values !== values) {
      this.#columns = { values, columns: columnsFor(values) };
    }

    const table = this.#table.table({
      features,
      columns: this.#columns.columns,
      data: issues,
      getRowId: (issue) => issue.id,
      manualSorting: true,
      enableSortingRemoval: false,
      groupedColumnMode: false,
      state: {
        ...tableStateOf(settings),
        rowSelection: this.rowSelection,
        expanded:
          collapsed.length === 0
            ? true
            : Object.fromEntries(collapsed.map((id) => [id, false])),
        columnVisibility,
      },
      getIsRowExpanded: (row) => !collapsed.includes(row.id),
      onSortingChange: (updater) => {
        const [next] = functionalUpdate(
          updater,
          tableStateOf(settings).sorting,
        );

        this.#update({
          sort: next?.id,
          order: next?.desc === false ? "asc" : "desc",
        });
      },
      onRowSelectionChange: (updater) => {
        this.rowSelection = functionalUpdate(updater, this.rowSelection);

        if (Object.keys(this.rowSelection).length === 0) {
          this.#action.clear();
        }
      },
    });

    const rows = table.getRowModel().rows;
    const virtualizer = this.#virtualizer.getVirtualizer();
    const estimate = this.#rowHeights.value[this.#layout()];

    virtualizer.setOptions({
      ...virtualizer.options,
      count: rows.length,
      estimateSize: () => estimate,
      getItemKey: (index) => rows[index]?.id ?? index,
      scrollMargin: this.rowGroup?.offsetTop ?? 0,
    });

    const items = virtualizer.getVirtualItems();
    const offset = (items[0]?.start ?? 0) - virtualizer.options.scrollMargin;

    return html`
      <div class="list" role="table" aria-rowcount=${rows.length}>
        <div class="row head" role="row">
          <input
            type="checkbox"
            aria-label=${t("selection.all")}
            .checked=${table.getIsAllRowsSelected()}
            .indeterminate=${table.getIsSomeRowsSelected()}
            @click=${table.getToggleAllRowsSelectedHandler()}
          />
          <span class="secondary">${t("selection.allShort")}</span>
          ${repeat(
            table.getHeaderGroups()[0]?.headers.slice(1) ?? [],
            (header) => header.id,
            (header) => this.#renderHeader(header),
          )}
        </div>
        <div
          style="position: relative; height: ${virtualizer.getTotalSize()}px"
          role="rowgroup"
        >
          <div
            style="position: absolute; inset: 0 0 auto; transform: translateY(${offset}px)"
          >
            ${repeat(
              items,
              (item) => item.key,
              (item) => {
                const row = rows[item.index];

                return row === undefined
                  ? nothing
                  : html`
                      <div
                        data-index=${item.index}
                        ${ref((element) => {
                          if (element instanceof HTMLDivElement) {
                            virtualizer.measureElement(element);
                          }
                        })}
                        class=${row.getIsGrouped() ? "group" : "row"}
                        role="row"
                      >
                        ${this.#renderRow(row)}
                      </div>
                    `;
              },
            )}
          </div>
        </div>
        ${end}
      </div>
    `;
  }

  /** Whether the user scrolled to load a later page of issues. */
  #loadingMore = false;

  /**
   * Keeps the issues already loaded when a later page or refresh fails. Only a
   * failed "load more" shows "Couldn't load more issues."; a failed refresh
   * leaves what's already shown without claiming someone asked for more.
   */
  #renderFailure(failure: TemplateResult) {
    const result = this.#issues.value;

    if (!AsyncResult.isFailure(result)) {
      return failure;
    }

    return Option.match(result.previousSuccess, {
      onNone: () => failure,
      onSome: ({ value }) =>
        this.#renderList(
          value.items,
          this.#loadingMore
            ? renderLoadMoreFailed(t("issues.loadMoreFailed"), () => {
                this.#loadingMore = true;
                registry.set(issueList, undefined);
              })
            : nothing,
        ),
    });
  }

  override render() {
    const settings = this.#settings.value;
    const result = this.#issues.value;

    const loaded = AsyncResult.getOrElse(result, () => undefined)?.items ?? [];

    const selected = loaded
      .filter((issue) => this.rowSelection[issue.id] === true)
      .map((issue) => issue.id);

    if (!result.waiting) {
      this.#shownSettings = settings;
    }

    return html`
      <h1>${t("issues.title")}</h1>
      ${this.#renderNotice()} ${this.#renderOptions()}
      <div class="bar">${this.#renderBar(selected)}</div>
      ${
        result.waiting && settings !== this.#shownSettings
          ? this.#renderSkeleton()
          : AsyncResult.matchWithError(result, {
              onInitial: () => this.#renderSkeleton(),
              onError: (error) =>
                Predicate.isTagged(error, "NoSuchElementError")
                  ? renderEmpty(mdiCheckCircleOutline, t("issues.none"))
                  : this.#renderFailure(renderError(error)),
              onDefect: () => this.#renderFailure(renderDefect()),
              onSuccess: ({ value }) =>
                this.#renderList(
                  value.items,
                  value.done ? nothing : this.#renderSkeleton(3),
                ),
            })
      }
      <triage-delete></triage-delete>
    `;
  }

  override updated() {
    const result = this.#issues.value;
    const virtualizer = this.#virtualizer.getVirtualizer();
    const items = virtualizer.getVirtualItems();
    const last = items.at(-1);

    // Size a skeleton to fill the window from where it starts, leaving room
    // for whatever sits below it, so the page doesn't scroll.
    const skeleton = this.skeleton;

    if (skeleton !== null) {
      const rect = skeleton.getBoundingClientRect();

      const below =
        document.documentElement.scrollHeight - (rect.bottom + window.scrollY);

      const fit = Math.max(
        window.innerHeight - rect.top - below,
        this.#rowHeights.value[this.#layout()] * 3,
      );

      if (Math.abs(fit - rect.height) >= 1) {
        skeleton.style.height = `${fit}px`;
      }
    }

    if (!AsyncResult.isSuccess(result) || result.waiting) {
      return;
    }

    this.#loadingMore = false;

    requestValues(result.value.items.map((issue) => issue.title));

    // Fetch the next page as the last loaded rows scroll into view.
    if (
      !result.value.done &&
      last !== undefined &&
      last.index >= virtualizer.options.count - loadAhead
    ) {
      this.#loadingMore = true;
      registry.set(issueList, undefined);
    }

    // Remember how tall rows are, so the next skeleton matches them.
    if (items.length > 0) {
      const layout = this.#layout();
      const heights = this.#rowHeights.value;

      const measured = Math.round(
        items.reduce((total, item) => total + item.size, 0) / items.length,
      );

      if (Math.abs(measured - heights[layout]) >= 2) {
        registry.set(rowHeights, { ...heights, [layout]: measured });
      }
    }
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "triage-issues": TriageIssues;
  }
}
