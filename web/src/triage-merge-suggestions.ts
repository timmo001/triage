import { mdiCallMerge, mdiClose, mdiUndo } from "@mdi/js";
import { Api } from "@timmo001/effect-triage";
import { measureLayout } from "@timmo001/groundwork-ui/motion.ts";
import { toast } from "@timmo001/groundwork-ui/gw-toast.ts";
import { Cause, Exit, Option, Predicate } from "effect";
import { HttpClientError } from "effect/http";
import { css, html, LitElement, nothing, type PropertyValues } from "lit";
import { customElement, property, query, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import { registry } from "./AtomController.js";
import { t } from "./i18n.js";
import { changes } from "./read-only.js";
import { shared } from "./styles.js";
import "@timmo001/groundwork-ui/define/layout.ts";
import {
  dismissMergeSuggestion,
  issueEvents,
  issueHref,
  mergeIssues,
  navigate,
  restoreMergeSuggestion,
} from "./triage.js";
import {
  ago,
  failureText,
  formatTime,
  run,
  shown,
  shownPlain,
  stateBadge,
  type TokenValues,
} from "./ui.js";

const reasons: Record<Api.MergeSuggestionRule, string> = {
  "crash-stack": t("mergeSuggestions.reason.crash-stack"),
  "crash-cooccur": t("mergeSuggestions.reason.crash-cooccur"),
  "crash-log": t("mergeSuggestions.reason.crash-log"),
  "unit-start-limit": t("mergeSuggestions.reason.unit-start-limit"),
  "log-prefix": t("mergeSuggestions.reason.log-prefix"),
  "log-traceback": t("mergeSuggestions.reason.log-traceback"),
  "log-tokens": t("mergeSuggestions.reason.log-tokens"),
};

/** A suggestion dismissed here, whose place offers to take it back. */
interface Dismissed {
  readonly at: number;
  readonly other: Api.MergeSuggestion;
  /** Taken back, and shown until the server suggests it again. */
  readonly restored: boolean;
}

const errorText = (cause: Cause.Cause<unknown>) =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => failureText(cause),
    onSome: (error) => {
      if (Predicate.isTagged(error, "IssueNotFound")) {
        return t("error.issueNotFound");
      }

      // A request that never got an answer has only the client's own words
      return HttpClientError.isHttpClientError(error)
        ? t("error.unreachable")
        : failureText(cause);
    },
  });

/**
 * The open issues that may be the same problem as this one, each to merge
 * with it or dismiss. Takes no room when there are none.
 */
@customElement("triage-merge-suggestions")
export class TriageMergeSuggestions extends LitElement {
  static override styles = [
    shared,
    css`
      ul {
        list-style: none;
        margin: 0 0 var(--triage-space-8);
        padding: 0;
        display: grid;
        gap: var(--triage-space-3);
      }

      li.suggestion {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        align-items: center;
        gap: var(--triage-space-3) var(--triage-space-4);
        padding: var(--triage-space-3) var(--triage-space-4);
        border: var(--triage-border-width) solid var(--triage-border);
        border-radius: var(--triage-border-radius-md);
        background: var(--triage-surface);
      }

      .details {
        display: grid;
        justify-items: start;
        gap: var(--triage-space-1-5);
        overflow-wrap: anywhere;
      }

      .meta {
        font-size: var(--triage-font-size-s);
      }

      li.suggestion gw-alert {
        grid-column: 1 / -1;
      }

      /* A phone, upright or on its side */
      @media (max-width: 39.99rem), (max-height: 31.24rem) {
        li.suggestion {
          grid-template-columns: minmax(0, 1fr);
        }
      }
    `,
  ];

  @property() accessor issueId = "";

  @property({ attribute: false })
  accessor suggestions: ReadonlyArray<Api.MergeSuggestion> = [];

  @property({ attribute: false }) accessor values: TokenValues = new Map();

  /** The button pressed, until its request settles. */
  @state() accessor pending:
    { readonly id: string; readonly action: string } | undefined;

  @state() accessor failure:
    { readonly id: string; readonly text: string } | undefined;

  @state() accessor dismissed: ReadonlyArray<Dismissed> = [];

  @query("ul") accessor list: HTMLUListElement | null = null;

  #slide: (() => void) | undefined;

  /**
   * The button last pressed, and what takes the focus from it once it's
   * replaced or its row goes.
   */
  #pressed: { readonly button: Node; readonly next: string } | undefined;

  /** Whether that button has the focus, as an update starts. */
  #held = false;

  override willUpdate(changed: PropertyValues<this>) {
    this.#slide =
      this.list === null
        ? undefined
        : measureLayout(this.list, {
            key: (item) => item.getAttribute("data-id"),
          });

    if (changed.has("issueId")) {
      this.pending = undefined;
      this.failure = undefined;
      this.dismissed = [];
      this.#pressed = undefined;
    } else if (changed.has("suggestions")) {
      this.dismissed = this.dismissed.filter(
        ({ other, restored }) =>
          !restored || !this.suggestions.some(({ id }) => id === other.id),
      );
    }

    this.#held =
      this.#pressed !== undefined &&
      this.shadowRoot?.activeElement === this.#pressed.button;
  }

  override updated() {
    this.#slide?.();

    if (this.#held && this.#pressed?.button.isConnected === false) {
      void this.#focus(this.#pressed.next);
    }
  }

  async #focus(selector: string) {
    const target = this.shadowRoot?.querySelector(selector);

    // A button just added has nothing to focus until it has drawn itself
    if (target instanceof LitElement) {
      await target.updateComplete;
    }

    if (target instanceof HTMLElement) {
      target.focus();
    }
  }

  #press({ currentTarget }: Event, next: string) {
    if (currentTarget instanceof Node) {
      this.#pressed = { button: currentTarget, next };
    }
  }

  override render() {
    const rows = this.suggestions
      .filter(({ id }) => !this.dismissed.some(({ other }) => other.id === id))
      .map((other) => ({ other, dismissed: false }));

    for (const { at, other, restored } of this.dismissed.toSorted(
      (a, b) => a.at - b.at,
    )) {
      rows.splice(at, 0, { other, dismissed: !restored });
    }

    if (rows.length === 0) {
      return nothing;
    }

    return html`
      <h2 tabindex="-1">${t("mergeSuggestions.title")}</h2>
      <p class="muted-text">${t("mergeSuggestions.hint")}</p>
      <ul>
        ${repeat(
          rows,
          ({ other }) => other.id,
          ({ other, dismissed }, at) => html`
            <li
              data-id=${other.id}
              class=${dismissed ? "dismissed" : "suggestion"}
            >
              ${
                dismissed
                  ? this.#renderDismissed(other)
                  : this.#renderSuggestion(other, at)
              }
            </li>
          `,
        )}
      </ul>
    `;
  }

  #renderSuggestion(other: Api.MergeSuggestion, at: number) {
    return html`
      <div class="details">
        ${stateBadge(other.state)}
        <a href=${issueHref(other.id)}>${shown(other.title, this.values)}</a>
        <span>${reasons[other.rule]}</span>
        <span class="muted-text meta">
          ${[t("events", { count: other.count }), ...other.hosts].join(" · ")} ·
          <span title=${formatTime(other.lastSeen)}
            >${ago(other.lastSeen)}</span
          >
        </span>
      </div>
      <gw-row gap="s">
        <gw-button
          size="small"
          variant="brand"
          appearance="filled"
          icon=${mdiCallMerge}
          ?loading=${this.#isPending(other, "merge")}
          ${changes(this.#isOff(other, "merge"))}
          @click=${(event: Event) => {
            this.#press(event, "h2");
            void this.#mergeWith(other);
          }}
          >${t("mergeSuggestions.merge")}</gw-button
        >
        <gw-button
          size="small"
          variant="neutral"
          appearance="outlined"
          icon=${mdiClose}
          ?loading=${this.#isPending(other, "dismiss")}
          ${changes(this.#isOff(other, "dismiss"))}
          @click=${(event: Event) => {
            this.#press(event, `[data-id="${other.id}"] gw-alert gw-button`);
            void this.#dismissOne(other, at);
          }}
          >${t("mergeSuggestions.dismiss")}</gw-button
        >
      </gw-row>
      ${this.#renderFailure(other)}
    `;
  }

  #renderDismissed(other: Api.MergeSuggestion) {
    return html`
      <gw-alert tone="neutral">
        ${t("mergeSuggestions.dismissedNotice", {
          title: shownPlain(other.title, this.values),
        })}
        <gw-button
          slot="actions"
          size="small"
          variant="neutral"
          appearance="plain"
          icon=${mdiUndo}
          ?loading=${this.#isPending(other, "restore")}
          ${changes(this.#isOff(other, "restore"))}
          @click=${(event: Event) => {
            // Dismiss is the row's last button
            this.#press(
              event,
              `[data-id="${other.id}"] gw-row gw-button:last-child`,
            );
            void this.#takeBack(other);
          }}
          >${t("mergeSuggestions.undo")}</gw-button
        >
      </gw-alert>
      ${this.#renderFailure(other)}
    `;
  }

  #renderFailure(other: Api.MergeSuggestion) {
    return this.failure?.id === other.id
      ? html`<gw-alert tone="danger" urgent>${this.failure.text}</gw-alert>`
      : nothing;
  }

  #isPending({ id }: Api.MergeSuggestion, action: string) {
    return this.pending?.id === id && this.pending.action === action;
  }

  /** One request at a time, as each mutation only follows its latest. */
  #isOff(other: Api.MergeSuggestion, action: string) {
    return this.pending !== undefined && !this.#isPending(other, action);
  }

  /**
   * Waits for a press's request, showing its error. Answers its result, unless
   * it failed or the page has moved to another issue.
   */
  async #settle<A>(
    { id }: Api.MergeSuggestion,
    action: string,
    start: () => Promise<Exit.Exit<A, unknown>>,
  ) {
    if (this.pending !== undefined) {
      return;
    }

    const issueId = this.issueId;

    this.pending = { id, action };
    this.failure = undefined;

    const exit = await start();

    if (!this.isConnected || this.issueId !== issueId) {
      return;
    }

    this.pending = undefined;

    if (Exit.isFailure(exit)) {
      this.failure = { id, text: errorText(exit.cause) };

      return;
    }

    return exit;
  }

  async #mergeWith(other: Api.MergeSuggestion) {
    const exit = await this.#settle(other, "merge", () => {
      registry.set(mergeIssues, {
        payload: { ids: [this.issueId, other.id] },
        reactivityKeys: ["issues"],
      });

      return run(mergeIssues);
    });

    if (exit === undefined) {
      return;
    }

    const kept = exit.value.id;

    // The events of the other issue moved to the one kept
    registry.refresh(issueEvents(kept));
    toast(t("mergeSuggestions.mergedNotice"), { key: "merge" });

    if (kept !== this.issueId) {
      navigate(issueHref(kept), { replace: true });
    }
  }

  async #dismissOne(other: Api.MergeSuggestion, at: number) {
    const exit = await this.#settle(other, "dismiss", () => {
      registry.set(dismissMergeSuggestion, {
        params: { id: this.issueId, otherId: other.id },
        reactivityKeys: ["issues"],
      });

      return run(dismissMergeSuggestion);
    });

    if (exit !== undefined) {
      this.dismissed = [
        ...this.dismissed.filter((entry) => entry.other.id !== other.id),
        { at, other, restored: false },
      ];
    }
  }

  async #takeBack(other: Api.MergeSuggestion) {
    const exit = await this.#settle(other, "restore", () => {
      registry.set(restoreMergeSuggestion, {
        params: { id: this.issueId, otherId: other.id },
        reactivityKeys: ["issues"],
      });

      return run(restoreMergeSuggestion);
    });

    if (exit !== undefined) {
      this.dismissed = this.dismissed.map((entry) =>
        entry.other.id === other.id ? { ...entry, restored: true } : entry,
      );
    }
  }
}
