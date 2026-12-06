import { Clock, Duration, Effect, Layer, Schedule } from "effect";
import { keptSamples, Store } from "../store/Store.js";

/**
 * When a server first expires old events after it starts, then how often:
 * a while after starting, so a restart isn't slowed by it.
 */
const firstRun = "5 minutes";

const every = "1 day";

/**
 * Expire the server's events older than `days` every day, past each issue's
 * latest few for each fingerprint, keeping what they add to their issues'
 * counts. With `days` at 0, every event is kept.
 */
export const layer = (options: { readonly days: number }) =>
  options.days <= 0
    ? Layer.empty
    : Layer.effectDiscard(
        Effect.gen(function* () {
          const store = yield* Store;

          yield* Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) =>
              store.expire(
                now - Duration.toMillis(Duration.days(options.days)),
              ),
            ),
            Effect.tap((expired) =>
              expired === 0
                ? Effect.void
                : Effect.logInfo(
                    `Expired ${expired} events older than ${options.days} days, keeping the latest ${keptSamples} of each issue's for each fingerprint`,
                  ),
            ),
            Effect.catch((error) =>
              Effect.logWarning(`Couldn't expire old events: ${error.message}`),
            ),
            Effect.delay(firstRun),
            Effect.repeat(Schedule.spaced(every)),
            Effect.forkScoped,
          );
        }),
      );
