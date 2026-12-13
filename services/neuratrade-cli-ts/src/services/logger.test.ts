import { describe, expect, test } from "bun:test";
import {
  Effect,
  Logger as EffectLogger,
  LogLevel,
  Record,
  References,
} from "effect";
import { Logger, LoggerLive } from "./logger";

/**
 * Helper: capture log entries produced by an Effect program.
 * Installs a custom Effect Logger that pushes structured entries into an array.
 */
function collectLogs(
  program: Effect.Effect<void, never, Logger>,
  options?: { minimumLogLevel?: LogLevel.LogLevel },
): Array<{
  logLevel: string;
  message: unknown;
  annotations: Record.ReadonlyRecord<string, unknown>;
}> {
  const entries: Array<{
    logLevel: string;
    message: unknown;
    annotations: Record.ReadonlyRecord<string, unknown>;
  }> = [];

  const collector = EffectLogger.make(({ logLevel, message, fiber }) => {
    entries.push({
      logLevel: logLevel.toUpperCase(),
      message,
      annotations: fiber.getRef(References.CurrentLogAnnotations),
    });
  });

  const loggerLayer = EffectLogger.layer([collector]);
  const minLevel = options?.minimumLogLevel ?? "Trace";

  const runnable = program.pipe(
    Effect.provide(LoggerLive),
    Effect.provide(loggerLayer),
    Effect.provideService(References.MinimumLogLevel, minLevel),
  );

  Effect.runSync(runnable);
  return entries;
}

describe("Logger service", () => {
  test("annotations are attached to log entries", () => {
    const entries = collectLogs(
      Effect.gen(function* () {
        const logger = yield* Logger;
        yield* logger.info("order placed", {
          symbol: "BTC/USDT",
          quantity: 0.5,
          dryRun: true,
        });
      }),
    );

    expect(entries).toHaveLength(1);
    expect(entries[0].annotations.symbol).toBe("BTC/USDT");
    expect(entries[0].annotations.quantity).toBe(0.5);
    expect(entries[0].annotations.dryRun).toBe(true);
  });
});
