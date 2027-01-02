import { describe, it } from "bun:test";
import * as fc from "fast-check";
import { Effect } from "effect";
import { Database } from "bun:sqlite";
import { makeCircuitBreakerService } from "./circuit-breaker.js";

function freshDb(): Database {
  return new Database(":memory:");
}

describe("CircuitBreaker property invariants", () => {
  it("cumulative losses >= threshold opens the breaker", async () => {
    await fc.assert(
      fc.property(
        fc.float({ min: 100, max: 100_000, noNaN: true }),
        fc.array(
          fc.float({ min: -500, max: Math.fround(-0.01), noNaN: true }),
          { minLength: 1, maxLength: 20 },
        ),
        (capital, losses) => {
          const threshold = 2;
          const db = freshDb();
          const cb = makeCircuitBreakerService(db, threshold);
          for (const loss of losses) {
            Effect.runSync(cb.recordTradeResult(loss, capital));
          }
          const totalLossPct =
            (losses.reduce((a, b) => a + b, 0) / capital) * 100;
          if (totalLossPct <= -threshold) {
            return Effect.runSync(cb.isOpen()) === true;
          }
          return true;
        },
      ),
      { numRuns: 80 },
    );
  });

  it("only wins never opens the breaker", async () => {
    await fc.assert(
      fc.property(
        fc.float({ min: 100, max: 100_000, noNaN: true }),
        fc.array(fc.float({ min: Math.fround(0.01), max: 1000, noNaN: true }), {
          minLength: 1,
          maxLength: 30,
        }),
        (capital, wins) => {
          const db = freshDb();
          const cb = makeCircuitBreakerService(db, 2);
          for (const win of wins) {
            Effect.runSync(cb.recordTradeResult(win, capital));
          }
          return Effect.runSync(cb.isOpen()) === false;
        },
      ),
      { numRuns: 80 },
    );
  });

  it("reset() clears the latch and never hands back the day's loss budget", async () => {
    await fc.assert(
      fc.property(
        fc.float({ min: 100, max: 100_000, noNaN: true }),
        fc.array(fc.float({ min: -1000, max: 1000, noNaN: true }), {
          minLength: 0,
          maxLength: 20,
        }),
        (capital, pnls) => {
          const db = freshDb();
          const cb = makeCircuitBreakerService(db, 2);
          for (const pnl of pnls) {
            Effect.runSync(cb.recordTradeResult(pnl, capital));
          }
          Effect.runSync(cb.reset({ authorized: true }));
          const open = Effect.runSync(cb.isOpen());
          const loss = Effect.runSync(cb.currentDailyLossPct());
          const totalPct = (pnls.reduce((a, b) => a + b, 0) / capital) * 100;
          const expected = Math.abs(Math.min(totalPct, 0));
          return open === false && Math.abs(loss - expected) <= 1e-6;
        },
      ),
      { numRuns: 80 },
    );
  });
});
