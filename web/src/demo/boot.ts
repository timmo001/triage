/**
 * Runs in the page's head, before the theme is read. The stage's frames share
 * the docs site's storage, so on one it's turned off as a browser that blocks
 * it would, and everything that keeps something falls back to memory. It marks
 * the page too, for `demo.html` to leave out the demo's banner.
 *
 * What counts as a stage is the same as in `joinStage`, which comes too late.
 */
export const stageBootScript = `{const params=new URLSearchParams(location.search);if(params.get("gw-stage")&&Number.isFinite(Number(params.get("gw-stage-start")?.trim()||NaN))&&window.parent!==window){document.documentElement.toggleAttribute("data-stage",true);for(const store of["localStorage","sessionStorage"])Object.defineProperty(window,store,{get(){throw new DOMException("Kept in memory on a stage","SecurityError")}})}}`;
