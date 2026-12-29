/**
 * The page's PWA connection, which registers the service worker and holds the
 * browser's install prompt, and its watch on the server's version, which moves
 * the page onto a new release.
 */
import { watchVersion } from "@timmo001/groundwork-pwa/update";
import packageJson from "../../package.json" with { type: "json" };
import { pwa } from "./env.js";

export { pwa };

export const update = watchVersion({
  app: "triage",
  version: packageJson.version,
  worker: pwa.worker,
});

/** What the window gets when the page couldn't move by itself. */
export const staleEvent = "gw-version-stale";
