/**
 * What only the demo video sees, when the demo's address has `?arriving`: a
 * crash that's missing until Refresh is pressed, and more room in the decisions
 * table.
 */
import { css, LitElement } from "lit";
import { t } from "../i18n.js";

/** So the video's ring around a cell stays clear of the text beside it. */
const roomier = css`
  .decisions th {
    padding: var(--triage-space-4);
  }

  .decisions td {
    padding: var(--triage-space-3) var(--triage-space-4);
  }
`;

const isLit = (page: CustomElementConstructor): page is typeof LitElement =>
  page.prototype instanceof LitElement;

/** Ahead of the first issue page, which takes its styles as it's made. */
const giveRoom = async () => {
  const page = await customElements.whenDefined("triage-issue");

  if (isLit(page)) page.elementStyles.push(roomier);
};

const isRefresh = (target: EventTarget) =>
  target instanceof Element &&
  target.localName === "gw-button" &&
  target.textContent.trim() === t("refresh");

/** Whether the crash has happened yet. */
export const watchArriving = (): (() => boolean) => {
  let arrived = false;

  if (new URLSearchParams(location.search).has("arriving")) {
    void giveRoom();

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
