/** The demo's theme options, for its page and for its boot script. */
import { themeChoices, themeOptions } from "../theme/options.js";

export const demoThemeOptions = {
  ...themeOptions,
  key: "triage-demo:theme",
  themes: themeChoices,
  // The docs page's theme and mode, when framed there
  followHost: true,
};
