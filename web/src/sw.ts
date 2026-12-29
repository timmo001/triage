/**
 * The service worker, bundled to `sw.js`: keeps the app shell so the page
 * starts offline. The build sets its version and the page's hashed files, so
 * each release's worker differs from the last, replaces it and its cache, and
 * takes over open pages by itself.
 */
import {
  serveShell,
  type ShellWorkerScope,
} from "@timmo001/groundwork-pwa/worker";
import config from "../pwa.config.ts";

declare const self: ShellWorkerScope;

// The server's own routes are live, so they always go to the network rather
// than being answered from the cache
const live = ["api/", "mcp"].map(
  (path) => new URL(path, self.location.href).href,
);

serveShell(self, config, {
  routes: [
    ({ request }) =>
      live.some((prefix) => request.url.startsWith(prefix))
        ? fetch(request)
        : undefined,
  ],
});
