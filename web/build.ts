/**
 * Builds the web UI into `dist/`, which the server serves: the page with its
 * script and styles, then the service worker, the manifest and icons from
 * `pwa.config.ts` and the logo, and the manifest's link in the page's head.
 */
import { rm } from "node:fs/promises";
import path from "node:path";
import { buildPwa } from "@timmo001/groundwork-pwa/build";
import packageJson from "../package.json" with { type: "json" };
import config from "./pwa.config.ts";

const root = import.meta.dir;
const outDir = path.join(root, "dist");

await rm(outDir, { recursive: true, force: true });

const page = await Bun.build({
  entrypoints: [path.join(root, "index.html")],
  outdir: outDir,
  minify: true,
  conditions: ["bun"],
});

if (!page.success) {
  for (const log of page.logs) {
    console.error(log);
  }

  process.exit(1);
}

const { version } = await buildPwa(config, {
  outDir,
  worker: path.join(root, "src/sw.ts"),
  logo: path.join(root, "favicon.svg"),
  version: packageJson.version,
});

console.log(`Built ${version} into ${path.relative(process.cwd(), outDir)}/`);
