/**
 * `changes()`, on every control that changes data: off while busy, and where
 * nothing can be changed, off with the reason. That one stays focusable, with
 * `aria-disabled` rather than `disabled`, so a keyboard or screen reader can
 * reach the reason.
 */
import { nothing } from "lit";
import { Directive, directive, type ElementPart } from "lit/directive.js";
import { readOnly } from "./env.js";

const refuse = (event: Event) => {
  event.preventDefault();
  event.stopImmediatePropagation();
};

class Changes extends Directive {
  override render(_busy?: boolean) {
    return nothing;
  }

  override update({ element }: ElementPart, [busy = false]: [boolean?]) {
    if (readOnly === undefined) {
      element.toggleAttribute("disabled", busy);

      return nothing;
    }

    element.setAttribute("data-read-only", "");
    element.setAttribute("aria-disabled", "true");
    element.setAttribute("title", readOnly);

    if (element instanceof HTMLTextAreaElement) {
      element.readOnly = true;
    }

    // Added once however often this runs, and ahead of the control's own
    element.addEventListener("click", refuse, { capture: true });

    return nothing;
  }
}

export const changes = directive(Changes);
