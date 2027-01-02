import { Api, Event, type Issue, type Severity } from "@timmo001/effect-triage";
import {
  mdiAlertCircleOutline,
  mdiAlertDecagramOutline,
  mdiAlertOctagonOutline,
  mdiAlertOutline,
  mdiApplicationOutline,
  mdiBellOffOutline,
  mdiBellOutline,
  mdiBugOutline,
  mdiCallSplit,
  mdiCheckCircleOutline,
  mdiChevronLeft,
  mdiChevronRight,
  mdiChip,
  mdiClockOutline,
  mdiCogOutline,
  mdiContentCopy,
  mdiDeleteOutline,
  mdiExitToApp,
  mdiFileCogOutline,
  mdiHistory,
  mdiInformationOutline,
  mdiLayersTripleOutline,
  mdiLightningBolt,
  mdiLinux,
  mdiNotebookOutline,
  mdiNoteTextOutline,
  mdiPackageVariantClosed,
  mdiPower,
  mdiPuzzleOutline,
  mdiRestore,
  mdiServer,
  mdiSkullOutline,
  mdiThumbDownOutline,
  mdiThumbUpOutline,
} from "@mdi/js";
import { WindowVirtualizerController } from "@tanstack/lit-virtual";
import DOMPurify from "dompurify";
import { Exit, Option, Predicate } from "effect";
import { AsyncResult } from "effect/reactivity";
import {
  css,
  html,
  LitElement,
  nothing,
  type PropertyValues,
  type TemplateResult,
} from "lit";
import { customElement, property, query, state } from "lit/decorators.js";
import { ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { marked } from "marked";
import { toast } from "@timmo001/groundwork-ui/gw-toast.ts";
import { ActionController, failureOf } from "./ActionController.js";
import { AtomController, registry } from "./AtomController.js";
import { parts, t } from "./i18n.js";
import { shared } from "./styles.js";
import {
  type Confirmation,
  stoppedBy,
  type TriageDelete,
} from "./triage-delete.js";
import { changes } from "./read-only.js";
import "./triage-merge-suggestions.js";
import "@timmo001/groundwork-ui/define/gw-divider.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import "@timmo001/groundwork-ui/define/layout.ts";
import {
  addNote,
  homeHref,
  issue,
  issueEvents,
  issueHref,
  navigate,
  refreshIssueEventsIfReachable,
  removeEvents,
  removeIssues,
  setLabel,
  setStatus,
  tokenValues,
  uncertainOutcome,
  unmergeIssue,
} from "./triage.js";
import {
  ago,
  badge,
  dragScroll,
  formatPercent,
  formatTime,
  icon,
  renderDefect,
  renderEmpty,
  renderError,
  renderLoadMoreFailed,
  requestValues,
  run,
  severityLabel,
  shown,
  shownPlain,
  stateBadge,
  type TokenValues,
} from "./ui.js";

const resolve = [
  t("action.resolve"),
  "resolved",
  mdiCheckCircleOutline,
  t("failed.resolve"),
] as const;

const mute = [
  t("action.mute"),
  "muted",
  mdiBellOffOutline,
  t("failed.mute"),
] as const;

const actions: Record<
  Issue.State,
  ReadonlyArray<
    readonly [label: string, status: Issue.Status, icon: string, failed: string]
  >
> = {
  new: [resolve, mute],
  ongoing: [resolve, mute],
  quiet: [resolve, mute],
  regressed: [resolve, mute],
  resolved: [[t("action.reopen"), "open", mdiRestore, t("failed.reopen")]],
  muted: [[t("action.unmute"), "open", mdiBellOutline, t("failed.unmute")]],
};

const labels: ReadonlyArray<
  readonly [text: string, label: Api.Label, icon: string]
> = [
  [t("label.worth"), "worth", mdiThumbUpOutline],
  [t("label.noise"), "noise", mdiThumbDownOutline],
];

const kinds: Record<Issue.Kind, string> = {
  Crash: t("kind.Crash"),
  UnitFailure: t("kind.UnitFailure"),
  OutOfMemory: t("kind.OutOfMemory"),
  LogError: t("kind.LogError"),
};

/** What each rule that brings a fingerprint into an issue is shown as. */
const rules: Record<Api.JoinRule, string> = {
  burst: t("fingerprints.rule.burst"),
  cause: t("fingerprints.rule.cause"),
  systemd: t("fingerprints.rule.systemd"),
};

/** The causes decision models pick from, as `Triager` asks for them. */
const causes = [
  "application",
  "configuration",
  "hardware",
  "user",
  "transient",
  "other",
] as const;

const isCause = (cause: string): cause is (typeof causes)[number] =>
  causes.some((known) => known === cause);

const causeTitle = (cause: string) =>
  isCause(cause) ? t(`cause.${cause}`) : cause;

/** The text for `count` events, such as "3 events". */
const eventCount = (count: number) => t("events", { count });

/** The warning that merged issues go too, for an issue that has any. */
const merged = (review: Api.IssueReview) =>
  review.fingerprints.length > 1 ? [t("delete.merged")] : [];

/** The warning that suggested fixes can go with the events they quote. */
const quoted = (review: Api.IssueReview) =>
  review.suggestions.length > 0 ? [t("delete.suggestions")] : [];

/** What to paste into an agent so it reads the issue through triage's MCP server. */
const agentMessage = (issue: Issue.Issue) =>
  `Triage issue ${issue.id}, ${issue.title}: ${location.href}\n\nRead it, its notes and all its events with the triage MCP server's get_issue and get_issue_events tools, and see how similar issues were fixed with find_similar_issues. Once it's fixed on every host it happened on, resolve it with set_issue_status, with a note on what fixed it.`;

@customElement("triage-issue")
export class TriageIssue extends LitElement {
  static override styles = [
    shared,
    css`
      :host {
        container-type: inline-size;
      }

      .back {
        display: inline-flex;
        align-items: center;
        gap: var(--triage-space-1);
        margin-top: var(--triage-space-4);
        margin-inline-start: calc(-1 * var(--triage-space-1));
        text-decoration: none;
      }

      .back:hover span {
        text-decoration: underline;
      }

      h1 {
        overflow-wrap: anywhere;
      }

      dl {
        display: grid;
        grid-template-columns: max-content minmax(0, 1fr);
        gap: var(--triage-space-1-5) var(--triage-space-6);
        margin: 0 0 var(--triage-space-4);
      }

      dt {
        color: var(--triage-muted);
      }

      dd {
        min-width: 0;
        margin: 0;
        overflow-wrap: anywhere;
      }

      @media (max-width: 19.99rem) {
        dl {
          grid-template-columns: minmax(0, 1fr);
          gap: var(--triage-space-1);
        }

        dd {
          margin-bottom: var(--triage-space-1-5);
        }
      }

      @container (width < 17rem) {
        dl {
          grid-template-columns: minmax(0, 1fr);
          gap: var(--triage-space-1);
        }

        dd {
          margin-bottom: var(--triage-space-1-5);
        }
      }

      .hosts {
        list-style: none;
        margin: 0;
        padding: 0;
        display: grid;
        /* Room for each delete button's hit area, clear of the next */
        gap: max(var(--triage-space-1), calc(var(--gw-target-min) - 2rem));
      }

      .hosts li {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--triage-space-1) var(--triage-space-2);
      }

      .hosts li > span {
        min-width: 0;
        overflow-wrap: anywhere;
      }

      .hosts .muted-text {
        margin-left: var(--triage-space-2);
        font-size: var(--triage-font-size-s);
      }

      .fingerprints,
      .warnings,
      .nearby {
        list-style: none;
        margin: 0 0 var(--triage-space-8);
        padding: 0;
        display: grid;
        gap: var(--triage-space-2);
      }

      .fingerprints li,
      .warnings li,
      .nearby li {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--triage-space-2);
      }

      .fingerprints code,
      .warnings code {
        overflow-wrap: anywhere;
      }

      .actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--triage-space-2);
        margin-bottom: var(--triage-space-8);
      }

      .status {
        margin-bottom: var(--triage-space-3);
      }

      .status + .failure {
        margin-block: 0 var(--triage-space-3);
      }

      /* Under the labels, in the gap they leave before the next section */
      .actions + .failure {
        margin-block: calc(-1 * var(--triage-space-6)) var(--triage-space-8);
      }

      .fingerprints .failure {
        flex-basis: 100%;
      }

      /* Delete wraps onto its own line, where the divider would dangle */
      @media (max-width: 29.99rem) {
        .status gw-divider {
          display: none;
        }
      }

      .note-input {
        display: block;
        box-sizing: border-box;
        width: 100%;
        max-width: 48rem;
        min-height: 4.5rem;
        margin-bottom: var(--triage-space-2);
        padding: var(--triage-space-2) var(--triage-space-3);
        font: inherit;
        border: var(--triage-border-width) solid var(--triage-border);
        border-radius: var(--triage-border-radius-sm);
        background: var(--triage-surface);
        color: var(--triage-text);
        resize: vertical;
      }

      .notes {
        margin-bottom: var(--triage-space-8);
      }

      .cards {
        list-style: none;
        margin: 0;
        padding: 0;
        display: grid;
        gap: var(--triage-space-3);
      }

      .cards > li {
        min-width: 0;
        padding: var(--triage-space-3) var(--triage-space-4);
        border: var(--triage-border-width) solid var(--triage-border);
        border-radius: var(--triage-border-radius-md);
        background: var(--triage-surface);
      }

      .cards.events {
        display: block;
        position: relative;
      }

      .cards.events > li {
        position: absolute;
        inset: 0 0 auto;
      }

      .events-end {
        margin-top: var(--triage-space-3);
      }

      .cards > li.skeleton .event-message {
        line-height: normal;
      }

      .cards > li.skeleton .event-fields {
        overflow: hidden;
        mask-image: none;
      }

      .badge-skeleton {
        flex: none;
        height: 2rem;
        --gw-skeleton-radius: var(--triage-border-radius-pill);
      }

      .details-skeleton {
        height: 2.25rem;
        margin-top: var(--triage-space-3);
        --gw-skeleton-radius: var(--triage-border-radius-sm);
      }

      .cards > li > header {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--triage-space-1) var(--triage-space-4);
        font-size: var(--triage-font-size-s);
        color: var(--triage-muted);
      }

      .cards .badge::part(badge) {
        background: var(--triage-bg);
      }

      .severity.emerg,
      .severity.alert,
      .severity.crit,
      .severity.err {
        --severity-color: var(--triage-regressed);
      }

      .severity.warning {
        --severity-color: var(--triage-ongoing);
      }

      .severity.notice,
      .severity.info {
        --severity-color: var(--triage-new);
      }

      .severity.debug {
        --severity-color: var(--triage-muted);
      }

      pre {
        margin: var(--triage-space-2) 0 0;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        font-size: var(--triage-font-size-s);
      }

      .agent {
        max-width: 36rem;
        margin-bottom: var(--triage-space-8);
        padding: var(--triage-space-1-5) var(--triage-space-2);
        border: var(--triage-border-width) solid var(--triage-border);
        border-radius: var(--triage-border-radius-sm);
        background: var(--triage-bg);
        cursor: pointer;
      }

      .agent:hover {
        border-color: var(--triage-accent);
      }

      .agent .muted-text {
        display: inline-flex;
        align-items: center;
        gap: var(--triage-space-1);
        font-size: var(--triage-font-size-xs);
      }

      .agent pre {
        margin-top: var(--triage-space-1);
        font-size: inherit;
      }

      .agent pre,
      .agent code {
        font-family: inherit;
      }

      details {
        margin-top: var(--triage-space-3);
        border: var(--triage-border-width) solid var(--triage-border);
        border-radius: var(--triage-border-radius-sm);
      }

      summary {
        display: flex;
        align-items: center;
        gap: var(--triage-space-1);
        padding: var(--triage-space-1-5) var(--triage-space-2);
        cursor: pointer;
        list-style: none;
        user-select: none;
      }

      summary .preview {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        white-space: nowrap;
        text-overflow: ellipsis;
        color: var(--triage-muted);
      }

      summary:hover .preview {
        color: inherit;
      }

      summary::-webkit-details-marker {
        display: none;
      }

      summary:hover {
        color: var(--triage-accent);
      }

      summary .icon {
        color: var(--triage-accent);
      }

      summary .icon:first-child {
        color: var(--triage-muted);
        transition: transform var(--triage-duration-fast);
      }

      details[open] summary .icon:first-child {
        transform: rotate(90deg);
      }

      details pre {
        margin: 0;
        padding: var(--triage-space-2) var(--triage-space-3);
        border-top: var(--triage-border-width) solid var(--triage-border);
        max-height: 24rem;
        overflow: auto;
      }

      .event-fields {
        display: flex;
        gap: var(--triage-space-1-5);
        overflow-x: auto;
        overscroll-behavior-x: contain;
        scrollbar-width: none;
        mask-image: linear-gradient(
          to right,
          transparent,
          black var(--triage-scroll-fade-start),
          black calc(100% - var(--triage-scroll-fade-end)),
          transparent
        );
        animation: scroll-fade linear both;
        animation-timeline: scroll(self inline);
      }

      .event-fields > .badge {
        flex: none;
        max-width: none;
      }

      .event-fields {
        container-type: scroll-state;
      }

      @container scroll-state(scrollable: inline) {
        .event-fields > .badge {
          cursor: grab;
        }
      }

      .event-fields.dragging {
        user-select: none;
      }

      .event-fields.dragging > .badge {
        cursor: grabbing;
      }

      @keyframes scroll-fade {
        from {
          --triage-scroll-fade-end: var(--triage-space-8);
        }

        10% {
          --triage-scroll-fade-start: var(--triage-space-8);
        }

        90% {
          --triage-scroll-fade-end: var(--triage-space-8);
        }

        to {
          --triage-scroll-fade-start: var(--triage-space-8);
        }
      }

      .event-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--triage-space-2);
      }

      /* In the card's corner, without making the row any taller */
      .event-head gw-button {
        margin-block: calc(-1 * var(--triage-space-1-5));
        margin-inline-end: calc(-1 * var(--triage-space-2));
      }

      .event-severity {
        display: flex;
        align-items: center;
        gap: var(--triage-space-1);
        font-size: var(--triage-font-size-s);
        font-weight: var(--triage-font-weight-semibold);
        color: var(--severity-color);
      }

      .event-message {
        margin-top: var(--triage-space-1);
        font-family: inherit;
        font-size: var(--triage-font-size-l);
        font-weight: var(--triage-font-weight-medium);
      }

      .event-time {
        display: flex;
        align-items: center;
        gap: var(--triage-space-1);
        margin: var(--triage-space-1) 0 var(--triage-space-3);
        font-size: var(--triage-font-size-s);
        color: var(--triage-muted);
      }

      /* Scrolls sideways rather than widening the page on a phone */
      .decisions {
        overflow-x: auto;
      }

      table {
        width: 100%;
        border-collapse: collapse;
        margin-bottom: var(--triage-space-8);
        background: var(--triage-surface);
        border: var(--triage-border-width) solid var(--triage-border);
        border-radius: var(--triage-border-radius-md);
      }

      th,
      td {
        padding: var(--triage-space-2) var(--triage-space-3);
        border-bottom: var(--triage-border-width) solid var(--triage-border);
        text-align: left;
      }

      th {
        font-size: var(--triage-font-size-xs);
        font-weight: var(--triage-font-weight-semibold);
        color: var(--triage-muted);
      }

      td.worth {
        font-variant-numeric: tabular-nums;
      }

      .suggestions {
        margin-bottom: var(--triage-space-8);
      }

      .suggestion {
        overflow-wrap: anywhere;
      }

      .suggestion :is(h1, h2, h3, h4, h5, h6) {
        margin: var(--triage-space-4) 0 var(--triage-space-2);
        font-size: var(--triage-font-size-m);
      }

      .suggestion pre {
        overflow-x: auto;
        white-space: pre;
        padding: var(--triage-space-2) var(--triage-space-3);
        border-radius: var(--triage-border-radius-sm);
        background: var(--triage-bg);
      }
    `,
  ];

  @property() accessor issueId = "";

  @state() accessor copied = false;

  /** The note being written, saved with a status change or on its own. */
  @state() accessor note = "";

  /** Half-written notes kept per issue while the page stays open. */
  readonly #drafts = new Map<string, string>();

  /** Whether the user asked to fetch another page of events. */
  #loadingMoreEvents = false;

  /**
   * Focus to restore after an action finishes and removes or disables the
   * pressed control (Add note, Mute/Resolve/Reopen/Unmute, Unmerge).
   */
  #focusNext:
    | {
        readonly selector: string;
        readonly run: number;
      }
    | undefined;

  #focusRun = 0;

  readonly #detail = new AtomController(this, () => issue(this.issueId));

  readonly #action = new ActionController(this);

  @query("triage-delete") accessor confirm: TriageDelete | null = null;

  readonly #events = new AtomController(this, () => issueEvents(this.issueId));

  // Redraws once the values behind redaction tokens arrive.
  readonly #tokenValues = new AtomController(this, () => tokenValues);

  readonly #virtualizer = new WindowVirtualizerController<HTMLLIElement>(this, {
    count: 0,
    estimateSize: () => 160,
    overscan: 4,
  });

  /** The events list, whose position tells the virtualiser where it starts. */
  @query(".cards.events") accessor eventList: HTMLOListElement | null = null;

  override render() {
    return html`
      <a class="back" href=${homeHref}
        >${icon(mdiChevronLeft)}<span>${t("issue.back")}</span></a
      >
      ${AsyncResult.matchWithError(this.#detail.value, {
        onInitial: renderIssueSkeleton,
        onError: renderError,
        onDefect: renderDefect,
        onSuccess: ({ value }) => html`
          <h1>${shown(value.issue.title, this.#tokenValues.value)}</h1>
          <dl>
            <dt>${t("issue.state")}</dt>
            <dd>${stateBadge(value.issue.state)}</dd>
            <dt>${t("issue.kind")}</dt>
            <dd>${kinds[value.issue.kind]}</dd>
            <dt>${t("issue.eventCount")}</dt>
            <dd>${value.issue.count}</dd>
            <dt>${t("issue.firstSeen")}</dt>
            <dd title=${formatTime(value.issue.firstSeen)}>
              ${ago(value.issue.firstSeen)}
            </dd>
            <dt>${t("issue.lastSeen")}</dt>
            <dd title=${formatTime(value.issue.lastSeen)}>
              ${ago(value.issue.lastSeen)}
            </dd>
            <dt>${t("issue.hosts")}</dt>
            <dd>
              ${renderHosts(value.hosts, (event, host) =>
                this.#ask(event, this.#hostDeletion(value, host)),
              )}
            </dd>
          </dl>
          <textarea
            ${changes()}
            class="note-input"
            aria-label=${t("notes.input")}
            placeholder=${t("notes.placeholder")}
            maxlength=${Api.maxNote}
            .value=${this.note}
            @input=${(event: InputEvent) => {
              if (event.currentTarget instanceof HTMLTextAreaElement) {
                this.#setNote(event.currentTarget.value);
              }
            }}
          ></textarea>
          <gw-row class="status">
            ${actions[value.issue.state].map(
              ([label, status, path, failed]) => html`
                <gw-button
                  class="status-action"
                  size="small"
                  variant="neutral"
                  appearance="outlined"
                  icon=${path}
                  ?loading=${this.#action.isPending(status)}
                  ${changes(this.#action.isOff(status))}
                  @click=${() =>
                    void this.#changeStatus(value.issue.id, status, failed)}
                  >${label}</gw-button
                >
              `,
            )}
            <gw-button
              size="small"
              variant="neutral"
              appearance="outlined"
              icon=${mdiNoteTextOutline}
              ?loading=${this.#action.isPending("note")}
              ${changes(this.note.trim() === "" || this.#action.isOff("note"))}
              @click=${() => void this.#saveNote(value.issue.id)}
              >${t("notes.add")}</gw-button
            >
            <gw-divider orientation="vertical"></gw-divider>
            <gw-button
              size="small"
              variant="danger"
              appearance="outlined"
              icon=${mdiDeleteOutline}
              ${changes(this.#action.isOff("delete"))}
              @click=${(event: MouseEvent) =>
                this.#ask(event, this.#issueDeletion(value))}
              >${t("delete.issue")}</gw-button
            >
          </gw-row>
          ${this.#action.render("status")}
          <div
            class="agent"
            role="button"
            tabindex="0"
            @pointerdown=${(event: PointerEvent) => {
              this.#pointerDown = { x: event.clientX, y: event.clientY };
            }}
            @click=${(event: MouseEvent) => this.#copyForAgent(event)}
            @keydown=${(event: KeyboardEvent) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                void this.#copyForAgent(event);
              }
            }}
          >
            <span class="muted-text">
              ${icon(mdiContentCopy)}
              ${this.copied ? t("issue.copied") : t("issue.copyForAgent")}
            </span>
            <pre><code>${agentMessage(value.issue)}</code></pre>
          </div>
          ${this.#action.render("copy")}
          ${
            value.fingerprints.length > 1 ||
            value.fingerprints.some(({ rule }) => rule !== undefined)
              ? this.#renderFingerprints(value)
              : nothing
          }
          <triage-merge-suggestions
            .issueId=${value.issue.id}
            .suggestions=${value.mergeSuggestions}
            .values=${this.#tokenValues.value}
          ></triage-merge-suggestions>
          <h2>${t("issue.notes")}</h2>
          ${renderNotes(value.notes)}
          <h2>${t("issue.decisions")}</h2>
          ${renderDecisions(value.decisions)}
          <div class="actions" role="group" aria-label=${t("issue.yourLabel")}>
            <span class="muted-text">${t("issue.yourLabel")}</span>
            ${labels.map(
              ([text, label, path]) => html`
                <gw-button
                  size="small"
                  variant=${value.label === label ? "brand" : "neutral"}
                  appearance="outlined"
                  icon=${path}
                  aria-pressed=${value.label === label}
                  ?loading=${this.#action.isPending(label)}
                  ${changes(this.#action.isOff(label))}
                  @click=${() => void this.#changeLabel(value.issue.id, label)}
                  >${text}</gw-button
                >
              `,
            )}
          </div>
          ${this.#action.render("label")}
          <h2>${t("issue.suggestions")}</h2>
          ${renderSuggestions(value.suggestions)}
          ${
            value.warnings.length > 0
              ? renderWarnings(value.warnings, this.#tokenValues.value)
              : nothing
          }
          ${
            value.nearby.length > 0
              ? renderNearby(value.nearby, this.#tokenValues.value)
              : nothing
          }
          <h2>${t("issue.eventList")}</h2>
          ${this.#renderEvents()}
        `,
      })}
      <triage-delete></triage-delete>
    `;
  }

  override willUpdate(changedProperties: PropertyValues<this>) {
    // A confirmation, draft note, or copied indicator on one issue doesn't
    // follow to the next.
    if (changedProperties.has("issueId")) {
      const previous = changedProperties.get("issueId");

      if (Predicate.isString(previous) && previous !== "") {
        if (this.note === "") {
          this.#drafts.delete(previous);
        } else {
          this.#drafts.set(previous, this.note);
        }
      }

      this.note = this.#drafts.get(this.issueId) ?? "";
      this.copied = false;
      clearTimeout(this.#copyTimer);
      this.#copyTimer = undefined;
      this.#loadingMoreEvents = false;
      this.#focusNext = undefined;
      this.confirm?.close();
      this.#action.reset();
    }
  }

  #setNote(value: string) {
    this.note = value;

    if (this.issueId === "") {
      return;
    }

    if (value === "") {
      this.#drafts.delete(this.issueId);
    } else {
      this.#drafts.set(this.issueId, value);
    }
  }

  #ask(event: MouseEvent, confirmation: Confirmation) {
    if (this.#action.busy) {
      return;
    }

    if (event.currentTarget instanceof Element) {
      void this.confirm?.ask(event.currentTarget, confirmation);
    }
  }

  /** Back to the list once the issue has gone, if it's still being shown. */
  #leave(page: string) {
    if (this.isConnected && this.issueId === page) {
      navigate(homeHref, { replace: true });
    }

    toast(t("delete.issueDone"), { key: "delete" });
  }

  #issueDeletion(review: Api.IssueReview) {
    const page = this.issueId;
    const { id, count } = review.issue;

    const confirmation: Confirmation = {
      text: [
        t("delete.issueConfirm", { events: eventCount(count) }),
        ...merged(review),
        t("delete.again"),
      ],
      run: async () => {
        registry.set(removeIssues, { ids: [id], onDone: () => {} });

        const exit = await run(removeIssues);

        const result = Exit.isSuccess(exit)
          ? exit.value[0]
          : Exit.failCause(exit.cause);

        if (result !== undefined && Exit.isFailure(result)) {
          return stoppedBy(result.cause, confirmation);
        }

        this.#leave(page);

        return undefined;
      },
    };

    return confirmation;
  }

  #hostDeletion(review: Api.IssueReview, { host, count }: Api.HostCount) {
    const last = review.hosts.length === 1;

    const confirmation: Confirmation = {
      text: [
        t(last ? "delete.hostEventsConfirmLast" : "delete.hostEventsConfirm", {
          count,
          host,
        }),
        ...(last ? [...merged(review), t("delete.again")] : quoted(review)),
      ],
      run: () =>
        this.#deleteEvents({ id: review.issue.id, host }, confirmation),
    };

    return confirmation;
  }

  #eventDeletion(review: Api.IssueReview, event: Event.Event) {
    const confirmation: Confirmation = {
      text: [
        t("delete.eventConfirm", {
          host: event.host,
          time: formatTime(event.timestamp),
        }),
        ...(review.issue.count === 1
          ? [t("delete.eventLast"), ...merged(review), t("delete.again")]
          : quoted(review)),
      ],
      run: () =>
        this.#deleteEvents(
          { id: review.issue.id, host: event.host, eventId: event.id },
          confirmation,
        ),
    };

    return confirmation;
  }

  async #deleteEvents(
    input: {
      readonly id: string;
      readonly host: string;
      readonly eventId?: string;
    },
    confirmation: Confirmation,
  ) {
    const page = this.issueId;

    registry.set(removeEvents, input);

    const exit = await run(removeEvents);

    if (Exit.isSuccess(exit) && exit.value.issueDeleted) {
      this.#leave(page);

      return undefined;
    }

    // The events are paged, so they don't refresh with the issue. Only refresh
    // when the server answered or may have applied the delete; when it's down,
    // leave the currently shown events alone.
    if (Exit.isSuccess(exit)) {
      this.#loadingMoreEvents = false;
      registry.refresh(issueEvents(page));

      return undefined;
    }

    if (uncertainOutcome(exit.cause)) {
      this.#loadingMoreEvents = false;
      registry.set(refreshIssueEventsIfReachable, page);
    }

    return stoppedBy(exit.cause, confirmation);
  }

  #renderFingerprints(review: Api.IssueReview) {
    return html`
      <h2 class="fingerprints-heading" tabindex="-1">
        ${t("issue.fingerprints")}
      </h2>
      <p class="muted-text">${t("fingerprints.hint")}</p>
      <ul class="fingerprints">
        ${review.fingerprints.map(
          ({ fingerprint, count, rule }) => html`
            <li>
              <code>${fingerprint}</code>
              <span class="muted-text">${eventCount(count)}</span>
              ${
                rule === undefined
                  ? nothing
                  : html`<span class="muted-text">${rules[rule]}</span>`
              }
              <gw-button
                class="unmerge-action"
                size="small"
                variant="neutral"
                appearance="outlined"
                icon=${mdiCallSplit}
                ?loading=${this.#action.isPending(fingerprint)}
                ${changes(this.#action.isOff(fingerprint))}
                @click=${() =>
                  void this.#splitOut(review.issue.id, fingerprint)}
                >${t("fingerprints.unmerge")}</gw-button
              >
              ${this.#action.render(fingerprint)}
            </li>
          `,
        )}
      </ul>
    `;
  }

  #renderEvents() {
    return AsyncResult.matchWithError(this.#events.value, {
      onInitial: () => renderEventSkeletons(3),
      onError: (error) =>
        Predicate.isTagged(error, "NoSuchElementError")
          ? this.#renderNoEvents()
          : this.#renderEventsFailure(renderError(error)),
      onDefect: () => this.#renderEventsFailure(renderDefect()),
      onSuccess: ({ value }) =>
        value.done && value.items.length === 0
          ? this.#renderNoEvents()
          : this.#renderEventList(
              value.items,
              value.done ? this.#renderExpired() : renderEventSkeletons(2),
            ),
    });
  }

  /** No events are stored, though older, expired ones may still count. */
  #renderNoEvents() {
    return html`${renderEmpty(mdiCheckCircleOutline, t("issue.noEvents"))}
    ${this.#renderExpired()}`;
  }

  /** Under the last stored event, how many older ones expired. */
  #renderExpired() {
    const expired =
      AsyncResult.getOrElse(this.#detail.value, () => undefined)?.expired ?? 0;

    return expired > 0
      ? html`<p class="muted-text">
          ${t("issue.expired", { events: eventCount(expired) })}
        </p>`
      : nothing;
  }

  /** Keeps the events already loaded when a later page or refresh fails. */
  #renderEventsFailure(failure: TemplateResult) {
    const result = this.#events.value;

    if (!AsyncResult.isFailure(result)) {
      return failure;
    }

    return Option.match(result.previousSuccess, {
      onNone: () => failure,
      onSome: ({ value }) =>
        this.#renderEventList(
          value.items,
          this.#loadingMoreEvents
            ? renderLoadMoreFailed(t("issue.loadMoreFailed"), () => {
                this.#loadingMoreEvents = true;
                registry.set(issueEvents(this.issueId), undefined);
              })
            : nothing,
        ),
    });
  }

  #renderEventList(
    events: ReadonlyArray<Event.Event>,
    end: TemplateResult | typeof nothing,
  ) {
    const list = this.eventList;
    const virtualizer = this.#virtualizer.getVirtualizer();

    virtualizer.setOptions({
      ...virtualizer.options,
      count: events.length,
      getItemKey: (index) => {
        const event = events[index];

        return event === undefined ? index : `${event.host}:${event.id}`;
      },
      gap: list === null ? 0 : Number.parseFloat(getComputedStyle(list).rowGap),
      scrollMargin:
        list === null ? 0 : list.getBoundingClientRect().top + window.scrollY,
    });

    return html`
      <ol class="cards events" style="height: ${virtualizer.getTotalSize()}px">
        ${repeat(
          virtualizer.getVirtualItems(),
          (item) => item.key,
          (item) => {
            const event = events[item.index];

            return event === undefined
              ? nothing
              : html`
                  <li
                    data-index=${item.index}
                    aria-setsize=${events.length}
                    aria-posinset=${item.index + 1}
                    style="transform: translateY(${
                      item.start - virtualizer.options.scrollMargin
                    }px)"
                    ${ref((element) => {
                      if (element instanceof HTMLLIElement) {
                        virtualizer.measureElement(element);
                      }
                    })}
                  >
                    ${renderEvent(event, this.#tokenValues.value, (click) => {
                      const review = AsyncResult.getOrElse(
                        this.#detail.value,
                        () => undefined,
                      );

                      if (review !== undefined) {
                        this.#ask(click, this.#eventDeletion(review, event));
                      }
                    })}
                  </li>
                `;
          },
        )}
      </ol>
      <div class="events-end">${end}</div>
    `;
  }

  override updated() {
    const detail = this.#detail.value;
    const loaded = AsyncResult.getOrElse(this.#events.value, () => undefined);
    const current = AsyncResult.getOrElse(detail, () => undefined);

    requestValues([
      current?.issue.title,
      ...(current?.nearby.map((other) => other.title) ?? []),
      ...(current?.mergeSuggestions.map((other) => other.title) ?? []),
      ...(current?.warnings.map((warning) => warning.example) ?? []),
      ...(loaded?.items.flatMap((event) => [
        event.message,
        event.identifier,
        event.unit,
        ...(event.breadcrumbs ?? []),
      ]) ?? []),
    ]);

    // A merged issue's old link shows the issue it joined, under its own ID.
    if (
      AsyncResult.isSuccess(detail) &&
      detail.value.issue.id !== this.issueId
    ) {
      history.replaceState(
        null,
        "",
        new URL(issueHref(detail.value.issue.id), document.baseURI).href,
      );
    }

    const result = this.#events.value;

    if (AsyncResult.isSuccess(result) && !result.waiting) {
      this.#loadingMoreEvents = false;
    }

    if (!AsyncResult.isSuccess(result) || result.waiting || result.value.done) {
      return;
    }

    // Fetch the next page as the last loaded events scroll into view, once the
    // virtualiser knows where the list starts.
    const virtualizer = this.#virtualizer.getVirtualizer();
    const list = this.eventList;

    if (list === null) {
      return;
    }

    const top = list.getBoundingClientRect().top + window.scrollY;

    if (Math.abs(top - virtualizer.options.scrollMargin) >= 1) {
      this.requestUpdate();

      return;
    }

    const last = virtualizer.getVirtualItems().at(-1);

    if (last !== undefined && last.index >= virtualizer.options.count - 3) {
      this.#loadingMoreEvents = true;
      registry.set(issueEvents(this.issueId), undefined);
    }
  }

  #copyTimer: ReturnType<typeof setTimeout> | undefined;

  #pointerDown: { readonly x: number; readonly y: number } | undefined;

  /**
   * Selects the message and copies it. The selection stays, so it can still
   * be copied by hand if the clipboard refuses. A drag only selects text.
   */
  async #copyForAgent(event: MouseEvent | KeyboardEvent) {
    const start = this.#pointerDown;

    this.#pointerDown = undefined;

    if (
      event instanceof MouseEvent &&
      start !== undefined &&
      Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4
    ) {
      return;
    }

    const code =
      event.currentTarget instanceof HTMLElement
        ? event.currentTarget.querySelector("code")
        : null;

    if (code === null) {
      return;
    }

    window.getSelection()?.selectAllChildren(code);

    // The clipboard API only exists in secure contexts, and Home Assistant is
    // often served over plain HTTP, where copying the selection still works.
    const copied = window.isSecureContext
      ? await navigator.clipboard.writeText(code.textContent).then(
          () => true,
          () => document.execCommand("copy"),
        )
      : document.execCommand("copy");

    if (!copied) {
      void this.#action.run("copy", "copy", () =>
        Promise.resolve({
          what: t("failed.copy"),
          why: t("failed.copyHint"),
        }),
      );

      return;
    }

    this.#action.clear("copy");
    this.copied = true;
    clearTimeout(this.#copyTimer);
    this.#copyTimer = setTimeout(() => {
      this.copied = false;
    }, 2000);
  }

  async #focusTarget(selector: string) {
    await this.updateComplete;

    const target = this.shadowRoot?.querySelector(selector);

    if (target instanceof LitElement) {
      await target.updateComplete;
    }

    if (target instanceof HTMLElement) {
      target.focus();
    }
  }

  #scheduleFocus(selector: string) {
    this.#focusRun += 1;
    this.#focusNext = { selector, run: this.#focusRun };
  }

  #restoreScheduledFocus(run: number) {
    const pending = this.#focusNext;

    if (pending === undefined || pending.run !== run) {
      return;
    }

    this.#focusNext = undefined;
    void this.#focusTarget(pending.selector);
  }

  async #changeStatus(id: string, status: Issue.Status, failed: string) {
    this.#scheduleFocus(".status-action");

    const focusRun = this.#focusRun;

    const ok = await this.#action.run("status", status, async () => {
      const note = this.note.trim();

      registry.set(setStatus, {
        params: { id },
        payload: { status, ...(note !== "" && { note }) },
      });

      const exit = await run(setStatus);

      this.#clearNoteAfter(exit, note);

      return failureOf(failed, exit);
    });

    if (ok) {
      this.#restoreScheduledFocus(focusRun);
    }

    return ok;
  }

  async #saveNote(id: string) {
    const text = this.note.trim();

    if (text === "") {
      return false;
    }

    this.#scheduleFocus(".note-input");

    const focusRun = this.#focusRun;

    const ok = await this.#action.run("status", "note", async () => {
      registry.set(addNote, {
        params: { id },
        payload: { text },
      });

      const exit = await run(addNote);

      this.#clearNoteAfter(exit, text);

      return failureOf(t("failed.note"), exit);
    });

    if (ok) {
      this.#restoreScheduledFocus(focusRun);
    }

    return ok;
  }

  /**
   * Clears the note once it's saved, unless it's been changed since. A note
   * that fails to save stays, to try again.
   */
  #clearNoteAfter(exit: Exit.Exit<unknown, unknown>, sent: string) {
    if (Exit.isSuccess(exit) && this.note.trim() === sent) {
      this.#setNote("");
    }
  }

  /** Unmerges a fingerprint, then reloads the events, which moved out with it. */
  async #splitOut(id: string, fingerprint: string) {
    this.#scheduleFocus(".unmerge-action, .fingerprints-heading, .agent");

    const focusRun = this.#focusRun;

    const ok = await this.#action.run(fingerprint, fingerprint, async () => {
      registry.set(unmergeIssue, {
        params: { id },
        payload: { fingerprint },
      });

      const exit = await run(unmergeIssue);

      if (Exit.isSuccess(exit)) {
        this.#loadingMoreEvents = false;
        registry.refresh(issueEvents(this.issueId));
      } else if (uncertainOutcome(exit.cause)) {
        this.#loadingMoreEvents = false;
        registry.set(refreshIssueEventsIfReachable, this.issueId);
      }

      return failureOf(t("failed.unmerge"), exit);
    });

    if (ok) {
      this.#restoreScheduledFocus(focusRun);
    }

    return ok;
  }

  #changeLabel(id: string, label: Api.Label) {
    return this.#action.run("label", label, async () => {
      registry.set(setLabel, {
        params: { id },
        payload: { label },
      });

      return failureOf(t("failed.label"), await run(setLabel));
    });
  }
}

const formatFrame = (frame: Event.Frame) =>
  `${frame.function ?? "??"} (${frame.module ?? t("unknown")})`;

const renderDecisions = (decisions: ReadonlyArray<Api.IssueDecision>) =>
  decisions.length === 0
    ? html`<p class="muted-text">${t("decisions.none")}</p>`
    : html`
        <div class="decisions">
          <table>
            <thead>
              <tr>
                <th>${t("decisions.model")}</th>
                <th>${t("decisions.worth")}</th>
                <th>${t("decisions.severity")}</th>
                <th>${t("decisions.cause")}</th>
                <th>${t("decisions.by")}</th>
                <th>${t("decisions.decided")}</th>
              </tr>
            </thead>
            <tbody>
              ${decisions.map(
                (decision) => html`
                  <tr>
                    <td>${decision.model}</td>
                    <td class="worth">${formatPercent(decision.worth)}</td>
                    <td>${severityLabel(decision.severity)}</td>
                    <td>${causeTitle(decision.cause)}</td>
                    <td>${decision.by ?? t("unknown")}</td>
                    <td title=${formatTime(decision.decidedAt)}>
                      ${t("issue.agoAt", {
                        ago: ago(decision.decidedAt),
                        events: eventCount(decision.issueCount),
                      })}
                    </td>
                  </tr>
                `,
              )}
            </tbody>
          </table>
        </div>
      `;

// The text comes from a language model or a note, so it's sanitised before
// rendering, without images so it can't make the browser fetch anything.
const markdown = (text: string) =>
  unsafeHTML(
    DOMPurify.sanitize(marked.parse(text, { async: false }), {
      FORBID_TAGS: ["img"],
      FORBID_ATTR: ["style"],
    }),
  );

const noteBadges: Record<
  Api.NoteStatus | "note",
  readonly [label: string, icon: string, kind: string]
> = {
  resolved: [
    t("notes.resolved"),
    mdiCheckCircleOutline,
    "small state resolved",
  ],
  muted: [t("notes.muted"), mdiBellOffOutline, "small state muted"],
  open: [t("notes.reopened"), mdiRestore, "small"],
  regressed: [
    t("notes.regressed"),
    mdiAlertDecagramOutline,
    "small state regressed",
  ],
  note: [t("notes.note"), mdiNoteTextOutline, "small"],
};

const renderNotes = (notes: ReadonlyArray<Api.IssueNote>) =>
  notes.length === 0
    ? html`<p class="muted-text notes">${t("notes.none")}</p>`
    : html`
        <ol class="cards notes">
          ${notes.map((note) => {
            const [content, path, kind] = noteBadges[note.status ?? "note"];

            return html`
              <li>
                <header>
                  ${badge({ path, content, kind })}
                  ${
                    note.by === null
                      ? nothing
                      : html`<span
                          >${
                            note.status === "regressed"
                              ? t("notes.from", { host: note.by })
                              : t("notes.by", { by: note.by })
                          }</span
                        >`
                  }
                  <time title=${formatTime(note.createdAt)}>
                    ${ago(note.createdAt)}
                  </time>
                </header>
                ${
                  note.text === ""
                    ? nothing
                    : html`<div class="suggestion">${markdown(note.text)}</div>`
                }
              </li>
            `;
          })}
        </ol>
      `;

const renderSuggestions = (suggestions: ReadonlyArray<Api.IssueSuggestion>) =>
  suggestions.length === 0
    ? html`<p class="muted-text">${t("suggestions.none")}</p>`
    : html`
        <ol class="cards suggestions">
          ${suggestions.map(
            (suggestion) => html`
              <li>
                <header>
                  <span>${suggestion.model}</span>
                  ${
                    suggestion.by === null
                      ? ""
                      : html`<span
                          >${t("suggestions.by", { by: suggestion.by })}</span
                        >`
                  }
                  <time title=${formatTime(suggestion.suggestedAt)}>
                    ${ago(suggestion.suggestedAt)}
                  </time>
                  <span>
                    ${t("suggestions.at", {
                      events: eventCount(suggestion.issueCount),
                    })}
                  </span>
                </header>
                <div class="suggestion">${markdown(suggestion.text)}</div>
              </li>
            `,
          )}
        </ol>
      `;

const renderNearby = (
  nearby: ReadonlyArray<Api.NearbyIssue>,
  values: TokenValues,
) => html`
  <h2>${t("issue.nearby")}</h2>
  <p class="muted-text">${t("nearby.hint")}</p>
  <ul class="nearby">
    ${nearby.map(
      (other) => html`
        <li>
          ${stateBadge(other.state)}
          <a href=${issueHref(other.id)}>${shown(other.title, values)}</a>
          <span class="muted-text"
            >${t("nearby.near", { count: other.near })}</span
          >
        </li>
      `,
    )}
  </ul>
`;

const renderWarnings = (
  warnings: ReadonlyArray<Api.IssueWarning>,
  values: TokenValues,
) => html`
  <h2>${t("issue.warnings")}</h2>
  <p class="muted-text">${t("warnings.hint")}</p>
  <ul class="warnings">
    ${warnings.map(
      (warning) => html`
        <li>
          <code title=${shownPlain(warning.example, values)}
            >${warning.template}</code
          >
          <span class="muted-text">
            ${parts("warnings.seen", {
              count: warning.count,
              host: warning.host,
              last: html`<span title=${formatTime(warning.lastSeen)}
                >${ago(warning.lastSeen)}</span
              >`,
            })}
          </span>
        </li>
      `,
    )}
  </ul>
`;

const renderHosts = (
  hosts: ReadonlyArray<Api.HostCount>,
  onDelete: (event: MouseEvent, host: Api.HostCount) => void,
) => html`
  <ul class="hosts">
    ${hosts.map(
      (host) => html`
        <li>
          <span>
            <strong>${host.host}</strong>
            <span class="muted-text">
              ${parts("issue.hostSeen", {
                events: eventCount(host.count),
                first: html`<span title=${formatTime(host.firstSeen)}
                  >${ago(host.firstSeen)}</span
                >`,
                last: html`<span title=${formatTime(host.lastSeen)}
                  >${ago(host.lastSeen)}</span
                >`,
              })}
            </span>
          </span>
          <gw-button
            size="small"
            variant="danger"
            appearance="plain"
            labels="hide"
            icon=${mdiDeleteOutline}
            ${changes()}
            @click=${(event: MouseEvent) => onDelete(event, host)}
            >${t("delete.hostEventsNamed", { host: host.host })}</gw-button
          >
        </li>
      `,
    )}
  </ul>
`;

type Field = readonly [
  label: string,
  icon: string,
  value?: string | TemplateResult,
];

/**
 * A Home Assistant integration, with links to its docs and Core's issues for
 * a built-in one, or its version and issue tracker for a custom one.
 */
const renderIntegration = (integration: Event.Integration) => {
  if (integration.custom) {
    const name =
      integration.version === undefined
        ? integration.domain
        : `${integration.domain} ${integration.version}`;

    // Only web links, since the manifest is whatever its author wrote.
    const tracker =
      integration.issueTracker !== undefined &&
      /^https?:\/\//.test(integration.issueTracker)
        ? integration.issueTracker
        : undefined;

    return tracker === undefined
      ? html`${name} (${t("integration.custom")})`
      : html`${name} (${t("integration.custom")},
          <a href=${tracker} target="_blank" rel="noreferrer"
            >${t("integration.issues")}</a
          >)`;
  }

  const domain = encodeURIComponent(integration.domain);

  const issues = `https://github.com/home-assistant/core/issues?q=${encodeURIComponent(
    `is:issue label:"integration: ${integration.domain}"`,
  )}`;

  return html`${integration.domain} (<a
      href="https://www.home-assistant.io/integrations/${domain}/"
      target="_blank"
      rel="noreferrer"
      >${t("integration.docs")}</a
    >,
    <a href=${issues} target="_blank" rel="noreferrer"
      >${t("integration.issues")}</a
    >)`;
};

// Everything stored about where an event came from, in the order people look
// for it.
const eventFields = (event: Event.Event, values: TokenValues) => {
  const fields: ReadonlyArray<Field> = [
    [t("field.host"), mdiServer, event.host],
    [t("field.source"), mdiNotebookOutline, event.source],
    [
      t("field.program"),
      mdiApplicationOutline,
      event.identifier === undefined
        ? undefined
        : shown(event.identifier, values),
    ],
    [
      t("field.integration"),
      mdiPuzzleOutline,
      event.integration === undefined
        ? undefined
        : renderIntegration(event.integration),
    ],
    [
      t("field.unit"),
      mdiCogOutline,
      event.unit === undefined
        ? undefined
        : shown(
            event.scope === undefined
              ? event.unit
              : `${event.unit} (${event.scope})`,
            values,
          ),
    ],
    ...Event.Event.match(event, {
      Crash: (crash): ReadonlyArray<Field> => [
        [t("field.executable"), mdiFileCogOutline, crash.executable],
        [t("field.signal"), mdiLightningBolt, crash.signal],
      ],
      UnitFailure: (failure): ReadonlyArray<Field> => [
        [t("field.result"), mdiExitToApp, failure.result],
      ],
      OutOfMemory: (oom): ReadonlyArray<Field> => [
        [t("field.killed"), mdiSkullOutline, oom.process],
      ],
      LogError: (): ReadonlyArray<Field> => [],
    }),
    [
      t("field.package"),
      mdiPackageVariantClosed,
      event.package === undefined
        ? undefined
        : `${event.package.name} ${event.package.version}`,
    ],
    [t("field.os"), mdiLinux, event.system?.os],
    [t("field.kernel"), mdiChip, event.system?.kernel],
    [t("field.boot"), mdiPower, event.bootId],
  ];

  return fields.flatMap(([label, path, value]) =>
    value === undefined ? [] : [[label, path, value] as const],
  );
};

const severityIcons: Record<Severity.Severity, string> = {
  emerg: mdiAlertOctagonOutline,
  alert: mdiAlertOctagonOutline,
  crit: mdiAlertOctagonOutline,
  err: mdiAlertCircleOutline,
  warning: mdiAlertOutline,
  notice: mdiInformationOutline,
  info: mdiInformationOutline,
  debug: mdiBugOutline,
};

/** Title widths for skeleton cards, so they don't look like a solid block. */
const skeletonTitleWidths = [72, 54, 86];

/** Badge widths for skeleton cards. */
const skeletonBadgeWidths = ["6rem", "5rem", "6rem", "9rem", "6rem", "8rem"];

const skeletonEvent = (index: number) => html`
  <li class="skeleton" aria-hidden="true">
    <div class="event-severity">
      <gw-skeleton-text style="--gw-skeleton-width: 4rem"></gw-skeleton-text>
    </div>
    <div class="event-message">
      <gw-skeleton-text
        style="--gw-skeleton-width: ${
          skeletonTitleWidths[index % skeletonTitleWidths.length]
        }%"
      ></gw-skeleton-text>
    </div>
    <div class="event-time">
      <gw-skeleton-text style="--gw-skeleton-width: 6rem"></gw-skeleton-text>
    </div>
    <div class="event-fields">
      ${skeletonBadgeWidths.map(
        (width) =>
          html`<gw-skeleton
            class="badge-skeleton"
            style="width: ${width}"
          ></gw-skeleton>`,
      )}
    </div>
    <gw-skeleton class="details-skeleton"></gw-skeleton>
  </li>
`;

/** Placeholder event cards, for while events load. */
const renderEventSkeletons = (count: number) => html`
  <ol class="cards" aria-busy="true" aria-label=${t("issue.loadingEvents")}>
    ${Array.from({ length: count }, (_, index) => skeletonEvent(index))}
  </ol>
`;

/** Placeholder for the top of the page, for while the issue loads. */
const renderIssueSkeleton = () => html`
  <div aria-busy="true" aria-label=${t("issue.loading")}>
    <h1>
      <gw-skeleton-text style="--gw-skeleton-width: 60%"></gw-skeleton-text>
    </h1>
    <dl aria-hidden="true">
      ${(
        [
          "issue.state",
          "issue.kind",
          "issue.eventCount",
          "issue.firstSeen",
          "issue.lastSeen",
          "issue.hosts",
        ] as const
      ).map(
        (label) => html`
          <dt>${t(label)}</dt>
          <dd>
            <gw-skeleton-text
              style="--gw-skeleton-width: 6rem"
            ></gw-skeleton-text>
          </dd>
        `,
      )}
    </dl>
  </div>
  <h2>${t("issue.eventList")}</h2>
  ${renderEventSkeletons(3)}
`;

const renderEvent = (
  event: Event.Event,
  values: TokenValues,
  onDelete: (click: MouseEvent) => void,
) => html`
  <div class="event-head">
    <div class="event-severity severity ${event.severity}">
      ${icon(severityIcons[event.severity])} ${t(`level.${event.severity}`)}
    </div>
    <gw-button
      size="small"
      variant="danger"
      appearance="plain"
      labels="hide"
      icon=${mdiDeleteOutline}
      ${changes()}
      @click=${onDelete}
      >${t("delete.event")}</gw-button
    >
  </div>
  <pre class="event-message">${shown(event.message, values)}</pre>
  <time class="event-time" title=${formatTime(event.timestamp)}
    >${icon(mdiClockOutline)} ${ago(event.timestamp)}</time
  >
  <div class="event-fields" @pointerdown=${dragScroll}>
    ${eventFields(event, values).map(([label, path, value]) =>
      badge({ path, label, content: value, kind: "dense" }),
    )}
  </div>
  ${
    Predicate.isTagged(event, "Crash") && event.frames.length > 0
      ? html`<details>
          <summary
            title=${t("issue.stackTrace")}
            aria-label=${t("issue.stackTrace")}
          >
            ${icon(mdiChevronRight)} ${icon(mdiLayersTripleOutline)}
            <code class="preview">${formatFrame(event.frames[0])}</code>
          </summary>
          <pre><code>${event.frames.map(formatFrame).join("\n")}</code></pre>
        </details>`
      : null
  }
  ${
    event.breadcrumbs === undefined || event.breadcrumbs.length === 0
      ? null
      : html`<details>
          <summary
            title=${t("issue.breadcrumbs")}
            aria-label=${t("issue.breadcrumbs")}
          >
            ${icon(mdiChevronRight)} ${icon(mdiHistory)}
            <code class="preview"
              >${shown(event.breadcrumbs.at(-1) ?? "", values)}</code
            >
          </summary>
          <pre><code>${shown(event.breadcrumbs.join("\n"), values)}</code></pre>
        </details>`
  }
`;

declare global {
  interface HTMLElementTagNameMap {
    "triage-issue": TriageIssue;
  }
}
