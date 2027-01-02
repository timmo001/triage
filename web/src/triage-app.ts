import {
  mdiArchiveArrowDownOutline,
  mdiDownload,
  mdiLogout,
  mdiMenu,
} from "@mdi/js";
import { Schema } from "effect";
import { css, html, LitElement, nothing } from "lit";
import { customElement, query, state } from "lit/decorators.js";
import { AtomController, registry } from "./AtomController.js";
import { t } from "./i18n.js";
import { pwa, staleEvent, update } from "./pwa.js";
import { shared } from "./styles.js";
import {
  backupsHref,
  homeHref,
  navigate,
  Route,
  route,
  token,
} from "./triage.js";
import { bindThemePicker } from "./theme/picker.js";
import "@timmo001/groundwork-ui/define/gw-app-bar.ts";
import "@timmo001/groundwork-ui/define/gw-banner.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-install-banner.ts";
import "@timmo001/groundwork-ui/define/gw-theme-picker.ts";
import type { GwInstallBanner } from "@timmo001/groundwork-ui/gw-install-banner.ts";
import type { GwThemePicker } from "@timmo001/groundwork-ui/gw-theme-picker.ts";
import "./triage-backups.js";
import "./triage-issue.js";
import "./triage-issues.js";
import "./triage-search.js";
import "./triage-sign-in.js";

/**
 * Set by the server under Home Assistant ingress: `true` when the app's
 * `hide_sidebar` option is on, `false` when it's off.
 */
const hideSidebar = document.documentElement.dataset["hideSidebar"];

/** What Home Assistant sends a page that subscribes to its properties. */
const isHomeAssistantProperties = Schema.is(
  Schema.Struct({
    type: Schema.Literal("home-assistant/properties"),
    narrow: Schema.Boolean,
  }),
);

const postToHomeAssistant = (message: {
  readonly type: string;
  readonly kioskMode?: boolean;
}) => window.parent.postMessage(message, "*");

@customElement("triage-app")
export class TriageApp extends LitElement {
  static override styles = [
    shared,
    css`
      :host {
        --triage-gutter: 1.5rem;
        --triage-header-gap: var(--triage-space-3);
      }

      @media (max-width: 39.99rem) {
        :host {
          --triage-gutter: 1rem;
          --triage-header-gap: var(--triage-space-2);
        }
      }

      /* In the page's flow, so it scrolls away, and drawn the same once it does */
      gw-app-bar {
        --gw-app-bar-background: var(--triage-surface);
        --gw-app-bar-border-color: var(--triage-border);
        --gw-app-bar-backdrop: none;
        --triage-logo: 1.75rem;
        --triage-logo-target: max(var(--triage-logo), var(--gw-target-min));
        /* How far the logo's hit area reaches past it */
        --triage-logo-reach: calc(
          (var(--triage-logo-target) - var(--triage-logo)) / 2
        );
        --triage-brand-min: var(--triage-logo-target);
        position: relative;
        z-index: auto;
      }

      gw-app-bar.with-sidebar {
        --triage-brand-min: calc(var(--triage-logo-target) + 3rem);
      }

      gw-app-bar::part(bar) {
        flex-wrap: wrap;
        gap: var(--triage-header-gap);
        padding: 0.75rem var(--triage-gutter);
        border-color: var(--triage-border);
        background: var(--triage-surface);
      }

      /* Takes the room that's left, up to the whole of it, so the word gives
         way before the row wraps and the logo never does. Over the least width
         the bar sets, which can't tell that the word wraps out of view */
      gw-app-bar::part(brand) {
        flex: 100000 1 0;
        min-width: var(--triage-brand-min) !important;
        max-width: max-content;
        margin-inline: calc(var(--triage-logo-reach) * -1);
      }

      /* Never narrower than the page's name and count, short of the window */
      gw-app-bar::part(nav) {
        max-width: 100%;
      }

      /* At least the theme's button and More, which are always there */
      gw-app-bar::part(actions) {
        flex: 1 1 0;
        gap: var(--triage-header-gap);
        min-width: calc(4.625rem + var(--triage-header-gap));
      }

      /* Never narrower than its compact button, so the bar sees it spill and
         folds overflow actions instead of letting the button overlap nav */
      gw-theme-picker {
        min-width: 2.25rem;
      }

      /* Only with larger text, where the page's name and count take a row of
         their own under the rest */
      @media (max-width: 19.99rem) {
        gw-app-bar::part(bar) {
          reading-flow: flex-visual;
        }

        gw-app-bar::part(nav) {
          flex-basis: 100%;
          order: 1;
        }
      }

      .home {
        display: flex;
        flex-wrap: wrap;
        /* Keeps a word that wraps clear of the clipped edge */
        gap: 2rem var(--triage-space-2);
        align-content: flex-start;
        align-items: center;
        box-sizing: border-box;
        min-width: var(--triage-logo-target);
        height: var(--triage-logo-target);
        padding: var(--triage-logo-reach);
        border-radius: var(--triage-border-radius-sm);
        color: inherit;
        font-weight: 600;
        text-decoration: none;
      }

      .home:focus-visible {
        outline: var(--gw-focus-width) solid var(--gw-color-focus);
        outline-offset: var(--gw-focus-offset);
      }

      .home svg {
        width: var(--triage-logo);
        height: var(--triage-logo);
      }

      /* The word is whole or not there */
      .home span {
        min-width: 0;
        overflow: hidden;
        line-height: var(--triage-logo);
        text-overflow: ellipsis;
      }

      .sidebar {
        flex: none;
        margin-inline-end: var(--triage-space-2);
      }

      .action::part(button) {
        min-width: 2.25rem;
        min-height: 2.25rem;
        border-color: var(--triage-border);
        border-radius: var(--triage-border-radius-sm);
        font-size: 1rem;
        font-weight: inherit;
      }

      .action::part(icon) {
        width: 1.15rem;
        height: 1.15rem;
      }

      @media (min-width: 40rem) {
        .action::part(button) {
          padding-inline: var(--triage-space-3);
        }
      }

      main {
        max-width: 120rem;
        margin: 0 auto;
        padding: 1rem var(--triage-gutter) 3rem;
      }
    `,
  ];

  readonly #token = new AtomController(this, () => token);

  readonly #route = new AtomController(this, () => route);

  /**
   * Whether Home Assistant's sidebar is hidden around the page, so the header
   * offers a button to show it.
   */
  @state() accessor sidebarHidden = false;

  /** Whether the browser can install the page as an app. */
  @state() accessor installable = pwa.canInstall();

  /** Whether the server runs another version and reloading by itself didn't help. */
  @state() accessor stale = false;

  override render() {
    return html`
      <gw-banner tone="warning" urgent ?open=${this.stale}>
        ${t("update.message")}
        <gw-button slot="actions" size="small" @click=${update.reload}
          >${t("update.reload")}</gw-button
        >
      </gw-banner>
      <gw-install-banner
        storage-key="triage:install-dismissed"
        message=${t("install.message")}
        install-label=${t("install.accept")}
        dismiss-label=${t("install.dismiss")}
        .pwa=${pwa}
      ></gw-install-banner>
      <gw-app-bar
        role="banner"
        class=${this.sidebarHidden ? "with-sidebar" : ""}
        menu-below="0"
        more-label=${t("more")}
      >
        ${
          this.sidebarHidden
            ? html`<gw-button
                slot="brand"
                class="sidebar"
                variant="neutral"
                appearance="plain"
                labels="hide"
                icon=${mdiMenu}
                @click=${() =>
                  postToHomeAssistant({ type: "home-assistant/toggle-menu" })}
                >${t("homeAssistantSidebar")}</gw-button
              >`
            : nothing
        }
        <a slot="brand" class="home" href=${homeHref}>
          <svg viewBox="0 0 128 128" aria-hidden="true">
            <path
              fill="#3F3F46"
              fill-rule="evenodd"
              d="M40 8H88L106 26V108A12 12 0 0 1 94 120H34A12 12 0 0 1 22 108V26ZM64 17a7 7 0 1 0 0 14a7 7 0 1 0 0-14Z"
            />
            <rect x="22" y="76" width="84" height="15" fill="#EF4444" />
            <rect x="22" y="91" width="84" height="14" fill="#F59E0B" />
            <rect x="22" y="105" width="84" height="15" fill="#22C55E" />
            <path
              fill="none"
              stroke="#FFFFFF"
              stroke-width="7"
              stroke-linecap="round"
              stroke-linejoin="round"
              d="M38 43 50 53 38 63"
            />
            <rect x="56" y="58" width="26" height="7" rx="3.5" fill="#FFFFFF" />
          </svg>
          <span>Triage</span>
        </a>
        <triage-search></triage-search>
        <gw-theme-picker
          slot="actions"
          gallery
          label=${t("theme")}
        ></gw-theme-picker>
        <gw-button
          slot="actions"
          data-overflow
          class="action"
          variant="neutral"
          appearance="outlined"
          labels="auto"
          icon=${mdiArchiveArrowDownOutline}
          .href=${backupsHref}
          @click=${this.#openBackups}
          >${t("backups.title")}</gw-button
        >
        ${
          this.installable
            ? html`<gw-button
                slot="actions"
                data-overflow
                class="action"
                variant="neutral"
                appearance="outlined"
                labels="auto"
                icon=${mdiDownload}
                @click=${this.#install}
                >${t("install.accept")}</gw-button
              >`
            : nothing
        }
        ${
          this.#token.value === ""
            ? nothing
            : html`<gw-button
                slot="actions"
                data-overflow
                class="action"
                variant="neutral"
                appearance="outlined"
                labels="auto"
                icon=${mdiLogout}
                @click=${this.#signOut}
                >${t("signOut")}</gw-button
              >`
        }
      </gw-app-bar>
      <main>
        ${Route.$match(this.#route.value, {
          Issues: () => html`<triage-issues></triage-issues>`,
          Issue: ({ id }) => html`<triage-issue .issueId=${id}></triage-issue>`,
          Backups: () => html`<triage-backups></triage-backups>`,
        })}
      </main>
    `;
  }

  @query("gw-install-banner") accessor installBanner: GwInstallBanner | null =
    null;

  @query("gw-theme-picker") accessor picker: GwThemePicker | null = null;

  #unbindTheme: (() => void) | undefined;

  /** Whether the page last asked Home Assistant for kiosk mode, once it has. */
  #kioskMode: boolean | undefined;

  /**
   * Home Assistant's kiosk mode hides its sidebar and header around the page,
   * and its sidebar then opens over the page as it does on a phone. On a phone
   * the page leaves kiosk mode, so Home Assistant's own header and menu stay.
   * Home Assistant only turns kiosk mode on when the page subscribes, and off
   * when it unsubscribes, so changing it takes both.
   */
  readonly #onHomeAssistantMessage = (event: MessageEvent) => {
    if (
      event.source !== window.parent ||
      !isHomeAssistantProperties(event.data)
    ) {
      return;
    }

    const kioskMode = !event.data.narrow;

    if (kioskMode === this.#kioskMode) {
      return;
    }

    this.#kioskMode = kioskMode;
    this.sidebarHidden = kioskMode;

    if (!kioskMode) {
      postToHomeAssistant({ type: "home-assistant/unsubscribe-properties" });
    }

    postToHomeAssistant({
      type: "home-assistant/subscribe-properties",
      kioskMode,
    });
  };

  override connectedCallback() {
    super.connectedCallback();

    window.addEventListener("gw-install-change", this.#onInstallChange);
    window.addEventListener(staleEvent, this.#onStale);

    if (window.parent === window) {
      return;
    }

    // Home Assistant keeps kiosk mode across a reload of the page, so with
    // the option off the page leaves it. The button only shows once Home
    // Assistant answers, so an older one that ignores kiosk mode keeps its
    // own header and doesn't get two.
    if (hideSidebar === "false") {
      postToHomeAssistant({ type: "home-assistant/unsubscribe-properties" });
    } else if (hideSidebar === "true") {
      window.addEventListener("message", this.#onHomeAssistantMessage);
      postToHomeAssistant({ type: "home-assistant/subscribe-properties" });
    }
  }

  override firstUpdated() {
    if (this.picker !== null) {
      this.#unbindTheme = bindThemePicker(this.picker);
    }
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener("gw-install-change", this.#onInstallChange);
    window.removeEventListener(staleEvent, this.#onStale);
    this.#unbindTheme?.();
    window.removeEventListener("message", this.#onHomeAssistantMessage);
  }

  readonly #signOut = () => registry.set(token, "");

  readonly #onInstallChange = () => {
    this.installable = pwa.canInstall();
  };

  readonly #onStale = () => {
    this.stale = true;
  };

  /**
   * More clicks the button itself, not the link in it, as long as `href` is
   * set as a property: with the attribute it follows a link of its own, which
   * reloads the page.
   */
  readonly #openBackups = (event: Event) => {
    if (event.composedPath()[0] === event.currentTarget) navigate(backupsHref);
  };

  /** Through the banner, so turning the prompt down here counts there too. */
  readonly #install = () => void this.installBanner?.install();
}

declare global {
  interface HTMLElementTagNameMap {
    "triage-app": TriageApp;
  }
}
