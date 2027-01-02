import { Effect } from "effect";
import { load } from "../i18n.js";
import { showOnStage } from "./stage.js";

// As `../main.ts`, without the WebMCP tools, which offer changes.
await Effect.runPromise(load).then(
  async () => {
    await import("../triage-app.js");
    await showOnStage();
  },
  () => {
    document.body.textContent = "Couldn't load the demo.";
  },
);
