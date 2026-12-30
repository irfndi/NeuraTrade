import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

/**
 * NeuraTrade TS port on Cloudflare (alchemy — Infrastructure-as-Effects).
 *
 * Deploys the grid universe watch as an async Worker: a cron-driven scan of
 * a seeded symbol universe against live Bitget public candles, persisting
 * survivors to KV as a WatchlistEntry-compatible whitelist.
 *
 *   bun run deploy:cf    # first run: interactive Cloudflare OAuth
 *   bun run dev:cf       # alchemy dev (local)
 *   bun run destroy:cf
 *
 * Secrets are read from the deployer env and bound as Cloudflare
 * secret_text: CF_ADMIN_API_KEY (guards /scan and /seed).
 */
const adminKey = Config.Redacted("CF_ADMIN_API_KEY").pipe(
  Config.withDefault(Redacted.make("")),
);

// Bitget demo (PAPTRADING) credentials — bound from the deployer env as
// Cloudflare secret_text bindings. The universe-watch scan itself uses only
// public market data; these are available for private-API features (e.g. the
// leverage probe) without leaking into the worker bundle.
const bitgetApiKey = Config.Redacted("BITGET_API_KEY").pipe(
  Config.withDefault(Redacted.make("")),
);
const bitgetApiSecret = Config.Redacted("BITGET_API_SECRET").pipe(
  Config.withDefault(Redacted.make("")),
);
const bitgetPassphrase = Config.Redacted("BITGET_PASSPHRASE").pipe(
  Config.withDefault(Redacted.make("")),
);
const bitgetUseSandbox = Config.Boolean("BITGET_USE_SANDBOX").pipe(
  Config.withDefault(true),
);

/**
 * Only the explicitly-named `prod` stage owns the cron trigger. Preview/dev
 * stages (including alchemy's default `live_<user>` stage) still deploy a
 * worker for manual HTTP testing but never schedule it, so the project has
 * exactly one cron-enabled worker. Deploy the scheduler with
 * `bunx alchemy deploy --stage prod`.
 */
export const isProdStage = (stage: string): boolean => stage === "prod";

export const CRON_SCHEDULE = "0 */4 * * *";

export const UniverseWatch = Cloudflare.Worker(
  "neuratrade-universe-watch",
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    return {
      main: "./src/cloudflare/worker.ts",
      env: {
        watchlist: Cloudflare.KV.Namespace("NeuraTradeWatchlist"),
        adminKey,
        bitgetApiKey,
        bitgetApiSecret,
        bitgetPassphrase,
        bitgetUseSandbox,
      },
      crons: isProdStage(stage) ? [CRON_SCHEDULE] : undefined,
    };
  }),
);

export type UniverseWatchEnv = Cloudflare.InferEnv<typeof UniverseWatch>;

export default Alchemy.Stack(
  "NeuraTradeCli",
  {
    providers: Cloudflare.providers(),
    // Local state backend instead of Cloudflare.state(): the remote state
    // store deploys an `alchemy-state-store` Worker backed by a Durable
    // Object, which shows up on the bill as "Durable Objects Compute
    // Requests". This app is already a plain Worker + KV and needs no DO;
    // local file state (like Terraform's local backend) removes that DO
    // entirely. State lives in .alchemy/ — single-machine only.
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const worker = yield* UniverseWatch;

    return {
      url: worker.url.as<string>(),
    };
  }),
);
