/**
 * What the page takes from the browser around it. The demo's build swaps this
 * module for `demo/env.ts`, so nothing the demo needs ships in the real app.
 */
import { BrowserKeyValueStore } from "@effect/platform-browser";
import { connectPwa, type Pwa } from "@timmo001/groundwork-pwa/view";
import type { Layer } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import type { KeyValueStore } from "effect/persistence";
import config from "../pwa.config.ts";

/** What the API and the translations are fetched with. */
export const httpClient: Layer.Layer<HttpClient.HttpClient> =
  FetchHttpClient.layer;

/** Where the page's settings are kept. */
export const storage: Layer.Layer<KeyValueStore.KeyValueStore> =
  BrowserKeyValueStore.layerLocalStorage;

/** The service worker and the browser's install prompt. */
export const pwa: Pick<Pwa, "canInstall" | "install" | "worker"> =
  connectPwa(config);

export const themeKey: string = "triage:theme";

/** Whether the theme and mode follow a page that frames this one. */
export const followHost: boolean = false;

/** Where the search keeps what was picked before; empty keeps nothing. */
export const searchHistoryKey: string = "triage";

/** The link to the UI's page at `path`, such as `backups`; empty for the list. */
export const pageHref = (path: string): string => path || "./";

/** The path of the open page below the UI's base, such as `/backups`. */
export const currentPage = (): string => {
  const base = new URL(document.baseURI).pathname;

  return location.pathname.startsWith(base)
    ? `/${location.pathname.slice(base.length)}`
    : location.pathname;
};

/** Why nothing can be changed, when it can't. */
export const readOnly: string | undefined = undefined;

/** Turns off a control that changes data, where nothing can be changed. */
export const turnOff: ((element: Element) => void) | undefined = undefined;
