/** The demo's side of `../env.ts`: the fake server and nothing kept for good. */
import { GwButton } from "@timmo001/groundwork-ui/gw-button.ts";
import { toast } from "@timmo001/groundwork-ui/gw-toast.ts";
import { Layer } from "effect";
import { HttpClient } from "effect/http";
import type * as Env from "../env.js";
import { data } from "./data.js";
import { fakeServer } from "./server.js";
import { demoStorage } from "./storage.js";
import { demoThemeOptions } from "./theme.js";

/** Why the demo's controls are off. */
export const readOnly = "The demo is read only." satisfies typeof Env.readOnly;

const refuse = (event: Event) => {
  event.preventDefault();
  event.stopImmediatePropagation();
  // The banner may have scrolled away, so say why where they are
  toast(readOnly, { key: "read-only" });
};

/**
 * Stays focusable, with `aria-disabled` rather than `disabled`, so a keyboard
 * or screen reader can reach the reason.
 */
export const turnOff = ((element: Element) => {
  element.setAttribute("data-read-only", "");
  element.setAttribute("aria-disabled", "true");
  element.setAttribute("title", readOnly);

  if (element instanceof HTMLElement) {
    element.style.opacity = "0.5";
    element.style.cursor = "default";
  }

  if (element instanceof HTMLTextAreaElement) {
    element.readOnly = true;
  }

  // Focus lands on `gw-button`'s own button, which it doesn't pass
  // `aria-disabled` to. Take out once it does.
  if (element instanceof GwButton) {
    void element.updateComplete.then(() =>
      element.shadowRoot
        ?.querySelector("button")
        ?.setAttribute("aria-disabled", "true"),
    );
  }

  // Added once however often this runs, and ahead of the control's own
  element.addEventListener("click", refuse, { capture: true });
}) satisfies typeof Env.turnOff;

export const httpClient = Layer.effect(
  HttpClient.HttpClient,
  fakeServer(data, {
    openedAt: Date.now(),
    basePath: new URL(document.baseURI).pathname,
    readOnly,
  }),
) satisfies typeof Env.httpClient;

export const storage = demoStorage satisfies typeof Env.storage;

export const pwa = {
  canInstall: () => false,
  install: async () => "unavailable" as const,
  worker: Promise.resolve(undefined),
} satisfies typeof Env.pwa;

// In the `#`, so refreshing a page asks the docs site for the one file it has
export const pageHref = ((path: string) =>
  `#/${path}`) satisfies typeof Env.pageHref;

export const currentPage = (() =>
  `/${location.hash.replace(/^#\/?/, "")}`) satisfies typeof Env.currentPage;

export const themeKey = demoThemeOptions.key satisfies typeof Env.themeKey;

export const followHost =
  demoThemeOptions.followHost satisfies typeof Env.followHost;

export const searchHistoryKey = "" satisfies typeof Env.searchHistoryKey;
