/**
 * The demo's made-up data, as the fake server reads it. Every time in it is an
 * offset in milliseconds from when the page opens, so it's zero or below.
 */
import type { Api, Event, Issue } from "@timmo001/effect-triage";

/** Only the demo holds this, so a test can tell its data from the real app. */
export const marker = "triage-demo-made-up-data";

/** How many of an issue's events on a host expired, and when they happened. */
export interface Expired {
  readonly host: string;
  readonly count: number;
  readonly firstSeen: number;
  readonly lastSeen: number;
}

export interface SameAs {
  readonly key: string;
  readonly rule: Api.MergeSuggestionRule;
}

export interface DemoIssue {
  readonly id: string;
  readonly fingerprint: string;
  readonly kind: Issue.Kind;
  readonly title: string;
  /** Unset is open. */
  readonly status?: Issue.Status;
  readonly regressedAt?: number;
  /** Newest first, as `Event.Event` encodes them. */
  readonly events: ReadonlyArray<typeof Event.Event.Encoded>;
  readonly expired: ReadonlyArray<Expired>;
  /** The fingerprints merged into it, besides its own. */
  readonly merged: ReadonlyArray<string>;
  /** What fixtures call it, for `sameAs`. */
  readonly key: string;
  /** Another issue it may be the same problem as, suggested both ways. */
  readonly sameAs?: SameAs;
  readonly label?: Api.Label;
  /** Newest first. */
  readonly decisions: ReadonlyArray<Api.IssueDecision>;
  /** Newest first. */
  readonly suggestions: ReadonlyArray<Api.IssueSuggestion>;
  /** Newest first. */
  readonly notes: ReadonlyArray<Api.IssueNote>;
  readonly warnings: ReadonlyArray<Api.IssueWarning>;
}

export interface DemoData {
  readonly marker: string;
  readonly issues: ReadonlyArray<DemoIssue>;
  readonly backups: ReadonlyArray<Api.BackupFile>;
  readonly translations: Api.Translations;
}

/** Filled in by `web/build-demo.ts`, which makes the events from `fixtures.ts`. */
export const data: DemoData = {
  marker,
  issues: [],
  backups: [],
  translations: { language: "en", messages: {} },
};
