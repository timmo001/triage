/**
 * `triage-delete`: the confirmation every delete asks for, beside the button
 * that asked, or as a bottom sheet on a phone. It stays open while deleting,
 * and says what couldn't be deleted.
 */
import { mdiDeleteOutline } from "@mdi/js";
import { Cause, Option, Predicate } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { css, html, LitElement, nothing } from "lit";
import { customElement, query, state } from "lit/decorators.js";
import { AtomController, registry } from "./AtomController.js";
import { t } from "./i18n.js";
import { shared } from "./styles.js";
import { backups, backupsHref, homeHref } from "./triage.js";
import { failureText } from "./ui.js";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import type { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";

export interface Confirmation {
  /** What goes, a paragraph each. */
  readonly text: ReadonlyArray<string>;
  /** Deletes. Resolves once it's all gone, or with what stopped it. */
  readonly run: (
    progress: (text: string) => void,
  ) => Promise<Stopped | undefined>;
}

export interface Stopped {
  readonly message: string;
  /** What Delete does next, unless there's nothing left to delete. */
  readonly retry?: Confirmation;
  /** Offers the issue list, when the issue itself is gone. */
  readonly back?: boolean;
}

/** What a failed delete says, and whether it's worth trying again. */
export const stoppedBy = (
  cause: Cause.Cause<unknown>,
  retry: Confirmation,
): Stopped => {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));

  if (Predicate.isTagged(error, "IssueNotFound")) {
    return { message: t("delete.issueGone"), back: true };
  }

  if (Predicate.isTagged(error, "IssueRedirected")) {
    return { message: t("delete.issueRedirected") };
  }

  if (Predicate.isTagged(error, "EventNotFound")) {
    return { message: t("delete.eventGone") };
  }

  if (Predicate.isTagged(error, "HostEventsNotFound")) {
    return { message: t("delete.hostGone") };
  }

  return { message: failureText(cause), retry };
};

/** Stands in for the backups until something asks to delete. */
const noBackups = Atom.make(AsyncResult.initial<ReadonlyArray<never>>());

@customElement("triage-delete")
export class TriageDelete extends LitElement {
  static override styles = [
    shared,
    css`
      :host {
        display: contents;
      }

      p {
        margin: 0;
        overflow-wrap: anywhere;
      }

      p + p,
      gw-alert {
        margin-top: var(--triage-space-2);
      }
    `,
  ];

  @state() accessor confirmation: Confirmation | undefined = undefined;

  @state() accessor deleting = false;

  @state() accessor progress = "";

  @state() accessor stopped: Stopped | undefined = undefined;

  @query("gw-popover") accessor surface: GwPopover | null = null;

  #anchor: Element | undefined;

  readonly #backups = new AtomController(this, () =>
    this.confirmation === undefined ? noBackups : backups,
  );

  /** Asks about `confirmation`, next to the button that wants it. */
  async ask(anchor: Element, confirmation: Confirmation) {
    if (this.deleting) {
      return;
    }

    this.#anchor = anchor;
    this.confirmation = confirmation;
    this.stopped = undefined;
    this.progress = "";
    registry.refresh(backups);
    await this.updateComplete;
    this.surface?.show(anchor);
  }

  close() {
    this.surface?.close();
  }

  override render() {
    const gone = this.stopped !== undefined && this.stopped.retry === undefined;

    const kept =
      AsyncResult.getOrElse(this.#backups.value, () => []).length > 0;

    return html`
      <gw-popover confirm close-label=${t("close")} @close=${this.#onClose}>
        ${
          gone
            ? nothing
            : html`${this.confirmation?.text.map((line) => html`<p>${line}</p>`)}
              ${
                kept
                  ? html`<p>
                      ${t("delete.backups")}
                      <a href=${backupsHref}>${t("delete.seeBackups")}</a>
                    </p>`
                  : nothing
              }`
        }
        ${
          this.progress === ""
            ? nothing
            : html`<p role="status">${this.progress}</p>`
        }
        ${
          this.stopped === undefined
            ? nothing
            : html`<gw-alert tone="danger" urgent
                >${this.stopped.message}</gw-alert
              >`
        }
        ${
          this.stopped?.back === true
            ? html`<gw-button slot="actions" size="small" href=${homeHref}
                >${t("issue.back")}</gw-button
              >`
            : nothing
        }
        ${
          gone
            ? nothing
            : html`<gw-button
                slot="actions"
                size="small"
                variant="danger"
                icon=${mdiDeleteOutline}
                ?loading=${this.deleting}
                @click=${this.#delete}
                >${t("delete.action")}</gw-button
              >`
        }
      </gw-popover>
    `;
  }

  readonly #delete = async () => {
    const confirmation = this.confirmation;

    if (confirmation === undefined || this.deleting) {
      return;
    }

    this.deleting = true;
    this.stopped = undefined;

    const stopped = await confirmation.run((text) => {
      this.progress = text;
    });

    this.deleting = false;
    this.progress = "";

    if (stopped === undefined) {
      this.close();

      return;
    }

    this.stopped = stopped;

    if (stopped.retry !== undefined) {
      this.confirmation = stopped.retry;

      return;
    }

    // What it was beside has gone too, so it moves to the middle, which also
    // puts the focus on its close button now Delete isn't there
    this.#anchor = undefined;
    await this.updateComplete;
    this.surface?.close();
    this.surface?.show();
  };

  /** While deleting, it stays open. */
  readonly #onClose = () => {
    if (this.deleting && this.isConnected && this.#anchor !== undefined) {
      this.surface?.show(this.#anchor);
    }
  };
}

declare global {
  interface HTMLElementTagNameMap {
    "triage-delete": TriageDelete;
  }
}
