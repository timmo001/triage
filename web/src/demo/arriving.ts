/**
 * The crash that only the demo video sees: it's missing until Refresh is
 * pressed, and only when the demo's address has `?arriving`.
 */
import { t } from "../i18n.js";

const isRefresh = (target: EventTarget) =>
  target instanceof Element &&
  target.localName === "gw-button" &&
  target.textContent.trim() === t("refresh");

/** Whether the crash has happened yet. */
export const watchArriving = (): (() => boolean) => {
  let arrived = false;

  if (new URLSearchParams(location.search).has("arriving")) {
    // Ahead of the button's own, so the list it asks for has the crash
    window.addEventListener(
      "click",
      (event) => {
        arrived ||= event.composedPath().some(isRefresh);
      },
      { capture: true },
    );
  }

  return () => arrived;
};
