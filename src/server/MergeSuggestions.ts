import { Effect, Layer, Schedule } from "effect";
import { Store } from "../store/Store.js";

/**
 * When a server first works out which issues may be the same problem after it
 * starts, then how often.
 */
const firstRun = "30 seconds";

const every = "5 minutes";

/** Keep the server's merge suggestions up to date, apart from uploads. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* Store;

    yield* store.suggestMerges.pipe(
      Effect.tap((pairs) =>
        Effect.logDebug(`Suggesting ${pairs} pairs of issues to merge`),
      ),
      Effect.catch((error) =>
        Effect.logWarning(`Couldn't suggest issues to merge: ${error.message}`),
      ),
      Effect.delay(firstRun),
      Effect.repeat(Schedule.spaced(every)),
      Effect.forkScoped,
    );
  }),
);
