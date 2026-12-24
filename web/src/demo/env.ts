/** The demo's side of `../env.ts`: the fake server and nothing kept for good. */
import { Layer } from "effect";
import { HttpClient } from "effect/http";
import type * as Env from "../env.js";
import { data } from "./data.js";
import { fakeServer } from "./server.js";
import { demoStorage } from "./storage.js";

/** Why the demo's controls are off. */
export const readOnly = "The demo is read only." satisfies typeof Env.readOnly;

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

export const themeKey = "triage-demo:theme" satisfies typeof Env.themeKey;

export const searchHistoryKey = "" satisfies typeof Env.searchHistoryKey;
