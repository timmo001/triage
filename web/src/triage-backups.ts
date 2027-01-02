/**
 * The Backups page: makes a backup of the server's store while it runs, lists
 * the ones kept beside it to download, restore or delete, and restores a file
 * from this device. The server restarts once it's checked a backup, and the
 * page loads again when it's back.
 */
import type { Api } from "@timmo001/effect-triage";
import {
  mdiArchiveArrowDownOutline,
  mdiChevronLeft,
  mdiDeleteOutline,
  mdiDownload,
  mdiRestore,
  mdiUpload,
} from "@mdi/js";
import { Exit } from "effect";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing } from "lit";
import { customElement, query, state } from "lit/decorators.js";
import {
  ActionController,
  type Failure,
  failureOf,
} from "./ActionController.js";
import { AtomController, registry } from "./AtomController.js";
import { t } from "./i18n.js";
import { update } from "./pwa.js";
import { changes } from "./read-only.js";
import { shared } from "./styles.js";
import {
  backupLink,
  backups,
  createBackup,
  homeHref,
  reloadWhenBack,
  removeBackup,
  restoreBackup,
  uploadBackup,
} from "./triage.js";
import {
  formatTime,
  icon,
  renderDefect,
  renderEmpty,
  renderError,
  run,
} from "./ui.js";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-dialog.ts";
import type { GwDialog } from "@timmo001/groundwork-ui/gw-dialog.ts";

/** A backup to restore: one kept on the server, by name, or a file from here. */
type Chosen = { readonly name: string } | { readonly file: File };

/** Matches a phone with large text, where a button's words may need two lines. */
const largeTextQuery = window.matchMedia("(max-width: 19.99rem)");

/** A size in words, such as `12 KB` or `3.4 MB`. */
const sizeText = (bytes: number) =>
  bytes < 1024 * 1024
    ? `${Math.max(1, Math.ceil(bytes / 1024))} KB`
    : bytes < 1024 ** 3
      ? `${(bytes / 1024 ** 2).toFixed(1)} MB`
      : `${(bytes / 1024 ** 3).toFixed(2)} GB`;

@customElement("triage-backups")
export class TriageBackups extends LitElement {
  static override styles = [
    shared,
    css`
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

      section {
        margin-bottom: var(--triage-space-8);
      }

      .actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--triage-space-2);
      }

      table {
        width: 100%;
        border-collapse: collapse;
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

      td.name {
        font-family: var(--triage-font-family-code);
        overflow-wrap: anywhere;
      }

      td.size {
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }

      td.row-actions {
        width: 1%;
        white-space: nowrap;
      }

      @media (max-width: 39.99rem) {
        .name {
          display: none;
        }
      }

      /* A phone with large text: each backup's buttons go under when it was
         made and its size, as the columns no longer fit side by side */
      @media (max-width: 19.99rem) {
        table,
        tbody {
          display: block;
        }

        thead {
          display: none;
        }

        tbody tr {
          display: flex;
          flex-wrap: wrap;
          gap: var(--triage-space-1) var(--triage-space-3);
          padding: var(--triage-space-2) var(--triage-space-3);
          border-bottom: var(--triage-border-width) solid var(--triage-border);
        }

        td {
          padding: 0;
          border: 0;
        }

        td.row-actions,
        td.row-failure {
          flex: 1 0 100%;
          width: auto;
        }

        td.row-failure {
          margin-inline: calc(-1 * var(--triage-space-2));
        }
      }
    `,
  ];

  readonly #backups = new AtomController(this, () => backups);

  readonly #action = new ActionController(this);

  /** What the last backup made is called. */
  @state() accessor notice = "";

  /** The backup the restore dialog asks about. */
  @state() accessor chosen: Chosen | undefined = undefined;

  /** How a restore is getting on, once it's started. */
  @state() accessor progress = "";

  /** Whether a restore that's stopping closes the dialog itself. */
  #closing = false;

  @query("gw-dialog") accessor dialog: GwDialog | null = null;

  @query(".from-file") accessor fromFileButton: HTMLElement | null = null;

  @query("a.back, gw-button") accessor fallbackFocus: HTMLElement | null = null;

  @query("input[type=file]") accessor fileInput: HTMLInputElement | null = null;

  readonly #onLargeText = () => this.requestUpdate();

  override connectedCallback() {
    super.connectedCallback();
    largeTextQuery.addEventListener("change", this.#onLargeText);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    largeTextQuery.removeEventListener("change", this.#onLargeText);
  }

  override render() {
    return html`
      <a class="back" href=${homeHref}
        >${icon(mdiChevronLeft)}<span>${t("issue.back")}</span></a
      >
      <h1>${t("backups.title")}</h1>
      <p class="muted-text">${t("backups.intro")}</p>
      ${
        this.notice === ""
          ? nothing
          : html`<gw-alert class="message" tone="success"
              >${this.notice}</gw-alert
            >`
      }
      ${AsyncResult.matchWithError(this.#backups.value, {
        onInitial: () =>
          html`<p class="muted-text" role="status">${t("loading")}</p>`,
        onError: renderError,
        onDefect: renderDefect,
        onSuccess: ({ value }) => this.#renderBackups(value),
      })}
      <gw-dialog
        heading=${
          this.chosen === undefined
            ? ""
            : t("backups.restoreHeading", {
                name:
                  "name" in this.chosen
                    ? this.chosen.name
                    : this.chosen.file.name,
              })
        }
        close-label=${t("close")}
        @close=${this.#onDialogClose}
      >
        <p>${t("backups.restoreWarning")}</p>
        ${this.progress === "" ? nothing : html`<p>${this.progress}</p>`}
        ${this.#action.render("restore")}
        <gw-button
          slot="actions"
          appearance="plain"
          variant="neutral"
          ?disabled=${this.#action.isPending("restore")}
          @click=${() => this.dialog?.close()}
          >${t("backups.cancel")}</gw-button
        >
        <gw-button
          slot="actions"
          appearance="filled"
          variant="danger"
          icon=${mdiRestore}
          ?loading=${this.#action.isPending("restore")}
          @click=${this.#startRestore}
          >${t("backups.restore")}</gw-button
        >
      </gw-dialog>
    `;
  }

  #renderBackups(kept: ReadonlyArray<Api.BackupFile>) {
    return html`
      <section>
        <h2>${t("backups.make")}</h2>
        <p class="muted-text">${t("backups.makeHint")}</p>
        <div class="actions">
          <gw-button
            ?wrap=${largeTextQuery.matches}
            icon=${mdiArchiveArrowDownOutline}
            ?loading=${this.#action.isPending("make")}
            ${changes(this.#action.isOff("make"))}
            @click=${this.#make}
            >${t("backups.makeButton")}</gw-button
          >
        </div>
        ${this.#action.render("make")}
      </section>
      <section>
        <h2>${t("backups.kept")}</h2>
        <p class="muted-text">${t("backups.keptHint")}</p>
        ${
          kept.length === 0
            ? renderEmpty(mdiArchiveArrowDownOutline, t("backups.none"))
            : html`<table role="table">
                <thead role="rowgroup">
                  <tr role="row">
                    <th>${t("backups.made")}</th>
                    <th class="name">${t("backups.name")}</th>
                    <th>${t("backups.size")}</th>
                    <th><span hidden>${t("backups.actions")}</span></th>
                  </tr>
                </thead>
                <tbody role="rowgroup">
                  ${kept.map(
                    (backup) =>
                      html`<tr role="row">
                          <td role="cell">${formatTime(backup.at)}</td>
                          <td class="name" role="cell">${backup.name}</td>
                          <td class="size" role="cell">
                            ${sizeText(backup.bytes)}
                          </td>
                          <td class="row-actions" role="cell">
                            <gw-button
                              size="small"
                              appearance="plain"
                              icon=${mdiDownload}
                              labels="hide"
                              ?loading=${this.#action.isPending(`download:${backup.name}`)}
                              ${changes(this.#action.isOff(`download:${backup.name}`))}
                              label=${t("backups.downloadNamed", { name: backup.name })}
                              @click=${() => void this.#download(backup.name)}
                              >${t("backups.download")}</gw-button
                            >
                            <gw-button
                              size="small"
                              appearance="plain"
                              icon=${mdiRestore}
                              labels="hide"
                              label=${t("backups.restoreNamed", { name: backup.name })}
                              ${changes(this.#action.isOff("restore"))}
                              @click=${(event: MouseEvent) =>
                                this.#ask(
                                  { name: backup.name },
                                  event.currentTarget instanceof Element
                                    ? event.currentTarget
                                    : null,
                                )}
                              >${t("backups.restore")}</gw-button
                            >
                            <gw-button
                              size="small"
                              appearance="plain"
                              variant="danger"
                              icon=${mdiDeleteOutline}
                              labels="hide"
                              ?loading=${this.#action.isPending(`delete:${backup.name}`)}
                              ${changes(this.#action.isOff(`delete:${backup.name}`))}
                              label=${t("backups.deleteNamed", { name: backup.name })}
                              @click=${() => void this.#delete(backup.name)}
                              >${t("backups.delete")}</gw-button
                            >
                          </td>
                        </tr>
                        ${this.#renderRowFailure(backup.name)}`,
                  )}
                </tbody>
              </table>`
        }
      </section>
      <section>
        <h2>${t("backups.fromFile")}</h2>
        <p class="muted-text">${t("backups.fromFileHint")}</p>
        <div class="actions">
          <gw-button
            class="from-file"
            ?wrap=${largeTextQuery.matches}
            icon=${mdiUpload}
            ${changes(this.#action.isOff("restore"))}
            @click=${() => this.fileInput?.click()}
            >${t("backups.fromFileButton")}</gw-button
          >
          <input
            type="file"
            accept=".triage-backup"
            hidden
            @change=${this.#onFile}
          />
        </div>
        ${this.#action.render("file")}
      </section>
    `;
  }

  /** A failed action on a kept backup, in a row of its own under the backup's. */
  #renderRowFailure(name: string) {
    const failure = this.#action.render(`kept:${name}`);

    return failure === nothing
      ? nothing
      : html`<tr role="row">
          <td class="row-failure" role="cell" colspan="4">${failure}</td>
        </tr>`;
  }

  readonly #make = () => {
    this.notice = "";

    return this.#action.run("make", "make", async () => {
      registry.set(createBackup, undefined);

      const exit = await run(createBackup);

      if (Exit.isSuccess(exit)) {
        this.notice = t("backups.madeNotice", {
          name: exit.value.name,
          size: sizeText(exit.value.bytes),
        });
      }

      return failureOf(t("failed.backupMake"), exit);
    });
  };

  /** Saves a kept backup through a one-time link, without leaving the page. */
  #download(name: string) {
    this.notice = "";

    return this.#action.run(`kept:${name}`, `download:${name}`, async () => {
      registry.set(backupLink, name);

      const exit = await run(backupLink);

      if (Exit.isSuccess(exit)) {
        const link = document.createElement("a");

        link.href = new URL(exit.value.path, document.baseURI).href;
        link.download = name;
        link.click();
      }

      return failureOf(t("failed.backupDownload"), exit);
    });
  }

  #delete(name: string) {
    this.notice = "";

    return this.#action.run(`kept:${name}`, `delete:${name}`, async () => {
      registry.set(removeBackup, name);

      return failureOf(t("failed.backupDelete"), await run(removeBackup));
    });
  }

  /** Where focus returns if the dialog closes itself (for example on 426). */
  #opener: HTMLElement | undefined;

  #ask(backup: Chosen, opener?: Element | null) {
    if (this.#action.busy) {
      return;
    }

    this.#opener = opener instanceof HTMLElement ? opener : undefined;
    this.#closing = false;
    this.chosen = backup;
    this.progress = "";
    this.#action.clear();
    this.dialog?.show();
  }

  readonly #onFile = (event: Event) => {
    const input = event.currentTarget;

    if (!(input instanceof HTMLInputElement)) {
      return;
    }

    const file = input.files?.[0];

    input.value = "";

    if (file !== undefined) {
      this.#ask({ file }, this.fromFileButton);
    }
  };

  readonly #startRestore = () => {
    const backup = this.chosen;

    return backup === undefined
      ? undefined
      : this.#action.run("restore", "restore", () => this.#restore(backup));
  };

  async #restore(backup: Chosen): Promise<Failure | undefined> {
    const what = t("failed.backupRestore");

    this.progress = t("backups.checking");

    const failure =
      "name" in backup
        ? await (registry.set(restoreBackup, backup.name),
          run(restoreBackup)).then((exit) => failureOf(what, exit))
        : await uploadBackup(backup.file, (sent) => {
            this.progress =
              sent < backup.file.size
                ? t("backups.sending", {
                    sent: sizeText(sent),
                    size: sizeText(backup.file.size),
                  })
                : t("backups.checking");
          }).then(
            () => undefined,
            ({ message }: Error) => ({ what, why: message }),
          );

    if (failure === undefined) {
      this.progress = t("backups.restarting");
      await reloadWhenBack();

      return undefined;
    }

    this.progress = "";

    // Trying again can't help a page on an old version, so the dialog makes
    // way for the banner it covers, and returns focus once it closes.
    if (update.stale()) {
      this.#closing = true;
      this.dialog?.close();

      return {
        ...failure,
        at: "name" in backup ? `kept:${backup.name}` : "file",
      };
    }

    return failure;
  }

  async #focusAfterClose() {
    await this.updateComplete;

    const opener = this.#opener;

    this.#opener = undefined;

    if (opener?.isConnected === true) {
      opener.focus();

      return;
    }

    this.fallbackFocus?.focus();
  }

  /** While a restore runs, the dialog stays open; once closed on 426, focus returns. */
  readonly #onDialogClose = () => {
    if (this.#closing) {
      this.#closing = false;
      void this.#focusAfterClose();

      return;
    }

    if (this.#action.isPending("restore")) {
      this.dialog?.show();
    }
  };
}

declare global {
  interface HTMLElementTagNameMap {
    "triage-backups": TriageBackups;
  }
}
