/**
 * `changes()`, on every control that changes data: off while busy, or off for
 * good where nothing can be changed.
 */
import { nothing } from "lit";
import { Directive, directive, type ElementPart } from "lit/directive.js";
import { turnOff } from "./env.js";

class Changes extends Directive {
  override render(_busy?: boolean) {
    return nothing;
  }

  override update({ element }: ElementPart, [busy = false]: [boolean?]) {
    if (turnOff === undefined) {
      element.toggleAttribute("disabled", busy);
    } else {
      turnOff(element);
    }

    return nothing;
  }
}

export const changes = directive(Changes);
