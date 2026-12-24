import { Effect } from "effect";
import { load } from "../i18n.js";

// As `../main.ts`, without the WebMCP tools, which offer changes.
await Effect.runPromise(load).then(
  () => import("../triage-app.js"),
  () => {
    document.body.textContent = "Couldn't load the demo.";
  },
);
