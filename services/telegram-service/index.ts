import { Bot, GrammyError, HttpError } from "grammy";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";
import { Option, Predicate, Schema } from "effect";
import { withRetryThrow } from "./retry";
import { classifyError } from "./telegram-errors";
import { config } from "./src/config";
import { BackendApiClient } from "./src/api/client";
import { registerAllCommands } from "./src/commands";
import { registerTelegramCommandMenu } from "./src/commands/menu";
import { SessionManager } from "./src/session";
import { logger } from "./src/utils/logger";
import { safeCredentialEqual, startGrpcServer } from "./grpc-server";

// Bound every Telegram API call (grammY default is 500s — a hung
// connection would freeze the bot indefinitely). 120s stays safely above
// the 30s long-poll window while cutting worst-case stalls 4x.
const bot = new Bot(config.botToken, {
  client: { timeoutSeconds: 120 },
});

const sendMessageBodySchema = Schema.Struct({
  chatId: Schema.Union([Schema.String, Schema.Number]),
  text: Schema.String,
  parseMode: Schema.optional(
    Schema.Union([
      Schema.Literal("HTML"),
      Schema.Literal("Markdown"),
      Schema.Literal("MarkdownV2"),
    ]),
  ),
});
const decodeSendMessageBody = Schema.decodeUnknownOption(sendMessageBodySchema);
const decodeUpdateId = Schema.decodeUnknownOption(Schema.Number);

const api = new BackendApiClient({
  baseUrl: config.apiBaseUrl,
  adminKey: config.adminApiKey,
});
const sessions = new SessionManager();

const sessionCleanupIntervalId = setInterval(() => {
  const cleaned = sessions.cleanupExpired();
  if (cleaned > 0) {
    logger.info("Session cleanup completed", { cleanedCount: cleaned });
  }
}, 60_000);

// Per-update timing middleware MUST be registered before command handlers
// (grammY runs middleware in registration order; registered after, it
// never wraps handlers and only ever saw pass-through updates).
bot.use(async (ctx, next) => {
  const start = Date.now();
  try {
    await next();
  } finally {
    // Timing only; errors propagate to bot.catch (single error logger).
    logger.info("Update processed", {
      updateId: ctx.update.update_id,
      timeMs: Date.now() - start,
    });
  }
});

registerAllCommands(bot, api, sessions);

// Error handling and bot lifecycle
bot.catch((err) => {
  const ctx = err.ctx;
  const error = err.error;
  if (error instanceof GrammyError) {
    logger.error("Telegram request error", error, {
      updateId: ctx.update.update_id,
      description: error.description,
    });
  } else if (error instanceof HttpError) {
    logger.error("Telegram connection error", error, {
      updateId: ctx.update.update_id,
    });
  } else {
    logger.error("Unknown bot error", error as Error, {
      updateId: ctx.update.update_id,
    });
  }
});

const app = new Hono();
app.use("*", secureHeaders());
app.use("*", cors());
// No honoLogger: per-request access logs (incl. every /health probe)
// cost allocations on the hot path; structured app logs remain.

app.get("/health", (c) => {
  // Return degraded status if bot is not configured
  if (config.botTokenMissing) {
    return c.json(
      {
        status: "degraded",
        service: "telegram-service",
        error: "TELEGRAM_BOT_TOKEN not configured",
        bot_active: false,
      },
      200, // Still return 200 so container doesn't restart in a loop
    );
  }

  if (config.configError) {
    return c.json(
      {
        status: "degraded",
        service: "telegram-service",
        error: config.configError,
        bot_active: !!bot,
      },
      200,
    );
  }

  return c.json(
    { status: "healthy", service: "telegram-service", bot_active: true },
    200,
  );
});

app.post("/send-message", async (c) => {
  if (!config.adminApiKey) {
    return c.json(
      { error: "Admin endpoints are disabled (ADMIN_API_KEY not set)" },
      503,
    );
  }

  const apiKey = c.req.header("X-API-Key");
  if (!apiKey || !safeCredentialEqual(apiKey, config.adminApiKey)) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const bodyOption = decodeSendMessageBody(await c.req.json());
  if (Option.isNone(bodyOption)) {
    return c.json({ error: "Missing chatId or text" }, 400);
  }
  const body = bodyOption.value;

  if (!body.chatId || !body.text) {
    return c.json({ error: "Missing chatId or text" }, 400);
  }
  if (!(body.text.length <= 4096)) {
    return c.json(
      { error: "Message text must be a string of at most 4096 characters" },
      400,
    );
  }

  try {
    await withRetryThrow(
      () =>
        bot.api.sendMessage(body.chatId, body.text, {
          parse_mode: body.parseMode,
        }),
      classifyError,
      { maxRetries: 2, initialDelayMs: 250, maxDelayMs: 5000 },
    );
    return c.json({ ok: true });
  } catch (error) {
    logger.error("Failed to send message", error as Error, {
      chatId: body.chatId,
    });
    return c.json(
      { error: "Failed to send message", details: String(error) },
      500,
    );
  }
});

if (!config.usePolling && bot) {
  app.post(config.webhookPath, async (c) => {
    if (!bot) {
      return c.json(
        { error: "Bot not available (TELEGRAM_BOT_TOKEN not configured)" },
        503,
      );
    }

    if (!config.webhookSecret) {
      return c.json({ error: "Webhook secret not configured" }, 500);
    }
    const provided = c.req.header("X-Telegram-Bot-Api-Secret-Token");
    if (!provided || !safeCredentialEqual(provided, config.webhookSecret)) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const update = await c.req.json();
    if (!Predicate.isObject(update) || !("update_id" in update)) {
      logger.warn("Ignoring malformed Telegram webhook update");
      return c.json({ ok: true });
    }
    const updateId = decodeUpdateId(update.update_id);
    if (Option.isNone(updateId)) {
      logger.warn("Ignoring malformed Telegram webhook update");
      return c.json({ ok: true });
    }
    const telegramUpdate = { ...update, update_id: updateId.value };
    // Bound the ack: a slow handler must not hold Telegram's webhook
    // response open (Telegram retries/redelivers on timeout → duplicate
    // command execution). Processing continues in the background;
    // handler errors surface via bot.catch. Race only — no cancellation.
    await Promise.race([
      bot.handleUpdate(telegramUpdate).catch((error) => {
        logger.error("Webhook update handling failed", error as Error);
      }),
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ]);
    return c.json({ ok: true });
  });
}

const server = Bun.serve({
  fetch: app.fetch,
  port: config.port,
  hostname: process.env.BIND_HOST || "0.0.0.0",
  // Webhook/send payloads are tiny JSON; cap request bodies (auth still
  // runs before parse, but an unbounded body costs memory first).
  maxRequestBodySize: 1_000_000,
});

logger.info("Telegram service started", {
  port: config.port,
  hostname: process.env.BIND_HOST || "0.0.0.0",
  mode: config.usePolling ? "polling" : "webhook",
});

const grpcServer = startGrpcServer(bot, config.grpcPort);

const startBot = async () => {
  // Skip bot startup if token is not configured
  if (!bot) {
    console.warn("⚠️ Bot startup skipped: TELEGRAM_BOT_TOKEN not configured");
    console.warn("   Service running in degraded mode (health check only)");
    return;
  }

  if (config.usePolling) {
    logger.info("Starting bot in polling mode");

    // Menu registration is off the critical path: fire it alongside the
    // webhook deletion instead of serializing two Telegram RTTs before
    // the first poll.
    void registerTelegramCommandMenu(bot).catch((e) => {
      logger.warn("Failed to register Telegram command menu", {
        error: String(e),
      });
    });

    try {
      await bot.api.deleteWebhook({ drop_pending_updates: true });
      logger.info("Webhook deleted successfully");
    } catch (e) {
      logger.warn("Failed to delete webhook", { error: String(e) });
    }

    logger.info("Starting polling...");
    // Start polling - this is blocking. Only request update types the
    // handlers consume (commands arrive as messages; callback_query for
    // inline buttons) instead of Telegram's default everything-set.
    await bot.start({
      allowed_updates: ["message", "callback_query"],
      onStart: (botInfo) => {
        logger.info("Bot polling started successfully", {
          botId: botInfo.id,
          username: botInfo.username,
        });
      },
    });
    return;
  }

  if (!config.webhookUrl) {
    throw new Error("TELEGRAM_WEBHOOK_URL must be set for webhook mode");
  }

  void registerTelegramCommandMenu(bot).catch((e) => {
    logger.warn("Failed to register Telegram command menu", {
      error: String(e),
    });
  });
  logger.info("Setting Telegram webhook", { webhookUrl: config.webhookUrl });
  await bot.api.setWebhook(config.webhookUrl, {
    secret_token: config.webhookSecret || undefined,
  });
};

startBot().catch((error) => {
  logger.error("Failed to start bot", error);
  process.exit(1);
});

let shuttingDown = false;
const shutdown = async (signal: string): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received, shutting down`);
  clearInterval(sessionCleanupIntervalId);
  try {
    await bot.stop();
  } catch {
    // Polling may not be running (webhook mode); nothing to stop.
  }
  if (grpcServer) {
    // Drain in-flight RPCs briefly, then force — never hang a deploy.
    await Promise.race([
      new Promise<void>((resolve) => {
        grpcServer.tryShutdown(() => resolve());
      }),
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ]).catch(() => undefined);
    try {
      grpcServer.forceShutdown();
    } catch {
      // Already shut down.
    }
  }
  server.stop(true);
  process.exit(0);
};

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
