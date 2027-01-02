import { Exit } from "effect";
import {
  html,
  nothing,
  type ReactiveController,
  type ReactiveControllerHost,
} from "lit";
import { failureText } from "./ui.js";
import "@timmo001/groundwork-ui/define/gw-alert.ts";

export interface Failure {
  /** What didn't happen, such as `Resolving failed`. */
  readonly what: string;
  readonly why: string;
  /** Where to say it, when that isn't where the action was pressed. */
  readonly at?: string;
}

/** What to say of an action that failed, or nothing when it worked. */
export const failureOf = (
  what: string,
  exit: Exit.Exit<unknown, unknown>,
): Failure | undefined =>
  Exit.isFailure(exit) ? { what, why: failureText(exit.cause) } : undefined;

/**
 * Runs a page's actions one at a time, as each mutation only follows its
 * latest, and says beside the one pressed when it failed. The pressed control
 * stays on while it runs, as turning it off would lose the keyboard focus.
 */
export class ActionController implements ReactiveController {
  readonly #host: ReactiveControllerHost;

  #pending: string | undefined;

  #failure: { readonly at: string; readonly failure: Failure } | undefined;

  /** The run whose outcome still matters, as the page may have moved on. */
  #latest = 0;

  constructor(host: ReactiveControllerHost) {
    this.#host = host;
    host.addController(this);
  }

  hostDisconnected() {
    this.reset();
  }

  /** Forgets the action running and any failure, for a page showing another. */
  reset() {
    this.#latest += 1;
    this.#pending = undefined;
    this.#failure = undefined;
    this.#host.requestUpdate();
  }

  /** Takes the failure away, or only one at `at`. */
  clear(at = this.#failure?.at) {
    if (this.#failure?.at === at) {
      this.#failure = undefined;
      this.#host.requestUpdate();
    }
  }

  /** Whether any action is currently running on this controller. */
  get busy() {
    return this.#pending !== undefined;
  }

  isPending(action: string) {
    return this.#pending === action;
  }

  /** Whether another action is running, so this one has to wait. */
  isOff(action: string) {
    return this.#pending !== undefined && this.#pending !== action;
  }

  /**
   * Starts `action` unless one is running. `start` answers with what went
   * wrong, if anything, which `render(at)` then shows until the next action.
   * Answers whether it worked and the page still shows what it was pressed on.
   */
  async run(
    at: string,
    action: string,
    start: () => Promise<Failure | undefined>,
  ): Promise<boolean> {
    if (this.#pending !== undefined) {
      return false;
    }

    this.#latest += 1;

    const run = this.#latest;

    this.#pending = action;
    this.#failure = undefined;
    this.#host.requestUpdate();

    const failure = await start();

    if (run !== this.#latest) {
      return false;
    }

    this.#pending = undefined;
    this.#failure =
      failure === undefined ? undefined : { at: failure.at ?? at, failure };
    this.#host.requestUpdate();

    return failure === undefined;
  }

  /** The failure of an action pressed at `at`, if the last one there failed. */
  render(at: string) {
    return this.#failure?.at === at
      ? html`<gw-alert
          class="failure"
          tone="danger"
          urgent
          heading=${this.#failure.failure.what}
          >${this.#failure.failure.why}</gw-alert
        >`
      : nothing;
  }
}
