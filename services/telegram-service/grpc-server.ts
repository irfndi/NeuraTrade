import { Buffer } from "node:buffer";
import * as grpc from "@grpc/grpc-js";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  TelegramServiceService,
  type TelegramServiceServer,
  type StreamEventsRequest,
  type TelegramEvent,
  type SendMessageRequest,
  type SendMessageResponse,
  type HealthCheckRequest,
  type HealthCheckResponse,
  type SendActionAlertRequest,
  type SendActionAlertResponse,
  type SendQuestProgressRequest,
  type SendQuestProgressResponse,
  type SendMilestoneAlertRequest,
  type SendMilestoneAlertResponse,
  type SendRiskEventRequest,
  type SendRiskEventResponse,
} from "./proto/telegram_service";
import { Bot } from "grammy";
import { withRetryThrow } from "./retry";
import { classifyError } from "./telegram-errors";
import {
  formatActionAlertMessage,
  formatQuestProgressMessage,
  formatMilestoneAlertMessage,
  formatRiskEventMessage,
  type RiskSeverity,
} from "./src/messages";
import { logger } from "./src/utils/logger";
import { config } from "./src/config";

type ParseMode = "HTML" | "Markdown" | "MarkdownV2";
const HEALTH_CHECK_METHOD_PATH = "/telegram.TelegramService/HealthCheck";
const CREDENTIAL_COMPARE_BYTES = 4096;

/**
 * Timing-safe credential comparison via fixed-size HMAC-SHA256 digests
 * keyed with a per-process random key. The previous scheme allocated two
 * 4 KiB padded buffers and ran a per-byte copy loop on EVERY authenticated
 * request; unkeyed SHA-256 was then flagged by CodeQL
 * (js/insufficient-password-hash) because the inputs are secrets — these
 * are high-entropy API tokens, not user passwords, and the keyed digest
 * exists purely to give timingSafeEqual equal-length inputs, never for
 * storage. Expected-secret digests are cached (bounded config set); the
 * provided secret is MACed per call. Semantics preserved: empty secrets
 * never match, lengths must be equal and within the 4096-byte bound.
 */
const DIGEST_KEY = randomBytes(32);

function credentialDigest(value: Buffer): Buffer {
  return createHmac("sha256", DIGEST_KEY).update(value).digest();
}

const expectedDigestCache = new Map<string, Buffer>();

function expectedDigest(expected: string): Buffer {
  let digest = expectedDigestCache.get(expected);
  if (digest === undefined) {
    if (expectedDigestCache.size >= 16) expectedDigestCache.clear();
    digest = credentialDigest(Buffer.from(expected, "utf8"));
    expectedDigestCache.set(expected, digest);
  }
  return digest;
}

export function safeCredentialEqual(
  provided: string,
  expected: string,
): boolean {
  if (provided.length === 0 || expected.length === 0) return false;
  const providedBytes = Buffer.from(provided, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  if (
    providedBytes.length !== expectedBytes.length ||
    providedBytes.length > CREDENTIAL_COMPARE_BYTES
  ) {
    return false;
  }
  return timingSafeEqual(
    credentialDigest(providedBytes),
    expectedDigest(expected),
  );
}

export function createAuthInterceptor(
  adminApiKey: string,
): grpc.ServerInterceptor {
  return (methodDescriptor, call) =>
    new grpc.ServerInterceptingCall(call, {
      start: (next) => {
        next({
          onReceiveMetadata: (metadata, metadataNext) => {
            if (methodDescriptor.path === HEALTH_CHECK_METHOD_PATH) {
              metadataNext(metadata);
              return;
            }

            const apiKey = metadata.get("x-api-key")[0]?.toString() ?? "";
            if (
              !adminApiKey ||
              !apiKey ||
              !safeCredentialEqual(apiKey, adminApiKey)
            ) {
              call.sendMetadata(new grpc.Metadata());
              call.sendStatus({
                code: grpc.status.UNAUTHENTICATED,
                details: "Invalid or missing x-api-key metadata",
              });
              return;
            }

            metadataNext(metadata);
          },
        });
      },
    });
}

function toParseMode(parseMode: string): ParseMode | undefined {
  if (
    parseMode === "HTML" ||
    parseMode === "Markdown" ||
    parseMode === "MarkdownV2"
  ) {
    return parseMode;
  }

  return undefined;
}

function normalizeRiskSeverity(value: string): RiskSeverity {
  return value.toLowerCase() === "critical" ? "critical" : "warning";
}

function ensureChatId<
  TResponse extends { ok: boolean; messageId: string; error: string },
>(chatId: string, callback: grpc.sendUnaryData<TResponse>): chatId is string {
  if (chatId.length > 0) {
    return true;
  }

  callback(
    {
      code: grpc.status.INVALID_ARGUMENT,
      details: "Chat ID is required",
    },
    null,
  );
  return false;
}

/** Max concurrent event streams per chat (see addEventStream). */
const MAX_STREAMS_PER_CHAT = 8;

export class TelegramGrpcServer {
  private readonly bot: Bot;
  private readonly eventStreams = new Map<
    string,
    Set<grpc.ServerWritableStream<StreamEventsRequest, TelegramEvent>>
  >();

  constructor(bot: Bot) {
    this.bot = bot;
  }

  private async sendBotMessage(
    chatId: string,
    text: string,
    parseMode?: ParseMode,
  ): Promise<string> {
    // Telegram rejects >4096-char texts; fail locally with a clear error
    // instead of burning a round-trip on a guaranteed API rejection.
    if (text.length > 4096) {
      throw new Error(
        `Message exceeds Telegram's 4096-character limit (${text.length})`,
      );
    }
    const options = parseMode ? { parse_mode: parseMode } : undefined;
    // Retry transient Telegram failures (429/network) with capped backoff
    // (retry_after honored up to maxDelayMs) instead of failing the RPC.
    const sent = await withRetryThrow(
      () => this.bot.api.sendMessage(chatId, text, options),
      classifyError,
      { maxRetries: 2, initialDelayMs: 250, maxDelayMs: 5000 },
    );
    return sent.message_id.toString();
  }

  private addEventStream(
    chatId: string,
    call: grpc.ServerWritableStream<StreamEventsRequest, TelegramEvent>,
  ): boolean {
    const current = this.eventStreams.get(chatId);
    if (current) {
      // Cap concurrent streams per chat: unbounded subscriptions are a
      // slow memory/connection leak. Excess streams are ended immediately.
      if (current.size >= MAX_STREAMS_PER_CHAT) {
        logger.warn("StreamEvents subscription cap reached; ending stream", {
          chatId,
        });
        try {
          call.end();
        } catch {
          // Stream already closed by the peer; nothing to clean up.
        }
        return false;
      }
      current.add(call);
      return true;
    }

    this.eventStreams.set(chatId, new Set([call]));
    return true;
  }

  private removeEventStream(
    chatId: string,
    call: grpc.ServerWritableStream<StreamEventsRequest, TelegramEvent>,
  ): void {
    const current = this.eventStreams.get(chatId);
    if (!current) {
      return;
    }

    current.delete(call);
    if (current.size === 0) {
      this.eventStreams.delete(chatId);
    }
  }

  private publishEvent(event: TelegramEvent): void {
    const streams = this.eventStreams.get(event.chatId);
    if (!streams || streams.size === 0) {
      return;
    }

    for (const stream of [...streams]) {
      try {
        // Respect backpressure: write() === false means the consumer is
        // slow and grpc-js is buffering unboundedly. End that stream
        // (consumer may resubscribe) instead of growing memory forever.
        if (!stream.write(event)) {
          this.removeEventStream(event.chatId, stream);
          try {
            stream.end();
          } catch {
            // Already closed by the peer.
          }
        }
      } catch {
        this.removeEventStream(event.chatId, stream);
      }
    }
  }

  sendMessage = (
    call: grpc.ServerUnaryCall<SendMessageRequest, SendMessageResponse>,
    callback: grpc.sendUnaryData<SendMessageResponse>,
  ): void => {
    const { chatId, text } = call.request;

    if (!chatId || !text) {
      callback(
        {
          code: grpc.status.INVALID_ARGUMENT,
          details: "Chat ID and text are required",
        },
        null,
      );
      return;
    }

    const parseMode = toParseMode(call.request.parseMode);

    this.sendBotMessage(chatId, text, parseMode)
      .then((messageId) => {
        callback(null, {
          ok: true,
          messageId,
          error: "",
          errorCode: "",
          retryAfter: 0,
        });
      })
      .catch((error) => {
        logger.error("Failed to send message via gRPC", error, { chatId });
        callback(null, {
          ok: false,
          messageId: "",
          error: error instanceof Error ? error.message : "Unknown error",
          errorCode: "INTERNAL_ERROR",
          retryAfter: 0,
        });
      });
  };

  healthCheck = (
    call: grpc.ServerUnaryCall<HealthCheckRequest, HealthCheckResponse>,
    callback: grpc.sendUnaryData<HealthCheckResponse>,
  ): void => {
    void call;
    callback(null, {
      status: "serving",
      version: "1.0.0",
      service: "telegram-service",
    });
  };

  streamEvents = (
    call: grpc.ServerWritableStream<StreamEventsRequest, TelegramEvent>,
  ): void => {
    const { chatId } = call.request;
    if (!chatId) {
      logger.warn("Rejected StreamEvents subscription with empty chat ID");
      call.end();
      return;
    }

    if (!this.addEventStream(chatId, call)) {
      return;
    }
    logger.info("StreamEvents subscribed", { chatId });

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      this.removeEventStream(chatId, call);
      logger.info("StreamEvents unsubscribed", { chatId });
    };

    call.on("cancelled", cleanup);
    call.on("close", cleanup);
    call.on("error", cleanup);
  };

  sendActionAlert = (
    call: grpc.ServerUnaryCall<SendActionAlertRequest, SendActionAlertResponse>,
    callback: grpc.sendUnaryData<SendActionAlertResponse>,
  ): void => {
    const { chatId } = call.request;
    if (!ensureChatId(chatId, callback)) {
      return;
    }

    const text = formatActionAlertMessage({
      action: call.request.action,
      asset: call.request.asset,
      price: call.request.price,
      size: call.request.size,
      strategy: call.request.strategy,
      reasoning: call.request.reasoning,
      riskCheckPassed: call.request.riskCheckPassed,
      questId: call.request.questId,
    });

    this.sendBotMessage(chatId, text)
      .then((messageId) => {
        this.publishEvent({
          type: "action",
          chatId,
          timestamp: Date.now(),
          action: {
            action: call.request.action,
            asset: call.request.asset,
            price: call.request.price,
            size: call.request.size,
            strategy: call.request.strategy,
            reasoning: call.request.reasoning,
            riskCheckPassed: call.request.riskCheckPassed,
            questId: call.request.questId,
          },
        });

        callback(null, {
          ok: true,
          messageId,
          error: "",
        });
      })
      .catch((error) => {
        logger.error("Failed to send action alert via gRPC", error, { chatId });
        callback(null, {
          ok: false,
          messageId: "",
          error: error instanceof Error ? error.message : "Unknown error",
        });
      });
  };

  sendQuestProgress = (
    call: grpc.ServerUnaryCall<
      SendQuestProgressRequest,
      SendQuestProgressResponse
    >,
    callback: grpc.sendUnaryData<SendQuestProgressResponse>,
  ): void => {
    const { chatId } = call.request;
    if (!ensureChatId(chatId, callback)) {
      return;
    }

    const text = formatQuestProgressMessage({
      questId: call.request.questId,
      questName: call.request.questName,
      current: call.request.current,
      target: call.request.target,
      percent: call.request.percent,
      timeRemaining: call.request.timeRemaining,
    });

    this.sendBotMessage(chatId, text)
      .then((messageId) => {
        this.publishEvent({
          type: "quest_progress",
          chatId,
          timestamp: Date.now(),
          quest: {
            questId: call.request.questId,
            questName: call.request.questName,
            current: call.request.current,
            target: call.request.target,
            percent: call.request.percent,
            timeRemaining: call.request.timeRemaining,
          },
        });

        callback(null, {
          ok: true,
          messageId,
          error: "",
        });
      })
      .catch((error) => {
        logger.error("Failed to send quest progress via gRPC", error, {
          chatId,
        });
        callback(null, {
          ok: false,
          messageId: "",
          error: error instanceof Error ? error.message : "Unknown error",
        });
      });
  };

  sendMilestoneAlert = (
    call: grpc.ServerUnaryCall<
      SendMilestoneAlertRequest,
      SendMilestoneAlertResponse
    >,
    callback: grpc.sendUnaryData<SendMilestoneAlertResponse>,
  ): void => {
    const { chatId } = call.request;
    if (!ensureChatId(chatId, callback)) {
      return;
    }

    const text = formatMilestoneAlertMessage({
      amount: call.request.amount,
      phase: call.request.phase,
      nextTarget: call.request.nextTarget,
    });

    this.sendBotMessage(chatId, text)
      .then((messageId) => {
        this.publishEvent({
          type: "milestone",
          chatId,
          timestamp: Date.now(),
          milestone: {
            amount: call.request.amount,
            phase: call.request.phase,
            nextTarget: call.request.nextTarget,
          },
        });

        callback(null, {
          ok: true,
          messageId,
          error: "",
        });
      })
      .catch((error) => {
        logger.error("Failed to send milestone alert via gRPC", error, {
          chatId,
        });
        callback(null, {
          ok: false,
          messageId: "",
          error: error instanceof Error ? error.message : "Unknown error",
        });
      });
  };

  sendRiskEvent = (
    call: grpc.ServerUnaryCall<SendRiskEventRequest, SendRiskEventResponse>,
    callback: grpc.sendUnaryData<SendRiskEventResponse>,
  ): void => {
    const { chatId } = call.request;
    if (!ensureChatId(chatId, callback)) {
      return;
    }

    const severity = normalizeRiskSeverity(call.request.severity);
    const text = formatRiskEventMessage({
      eventType: call.request.eventType,
      severity,
      message: call.request.message,
      details: call.request.details,
    });

    this.sendBotMessage(chatId, text)
      .then((messageId) => {
        this.publishEvent({
          type: "risk_event",
          chatId,
          timestamp: Date.now(),
          risk: {
            eventType: call.request.eventType,
            severity: call.request.severity,
            message: call.request.message,
            details: call.request.details,
          },
        });

        callback(null, {
          ok: true,
          messageId,
          error: "",
        });
      })
      .catch((error) => {
        logger.error("Failed to send risk event via gRPC", error, { chatId });
        callback(null, {
          ok: false,
          messageId: "",
          error: error instanceof Error ? error.message : "Unknown error",
        });
      });
  };
}

/**
 * Adapt a TelegramGrpcServer handler instance to the gRPC service-server
 * handlers contract. A single boundary assertion is required because the
 * class's private fields prevent TypeScript from accepting a direct
 * structural cast.
 */
function toTelegramServiceServer(
  service: TelegramGrpcServer | TelegramServiceServer,
): TelegramServiceServer {
  return service as TelegramServiceServer;
}

export function createTelegramGrpcServer(
  bot: Bot,
  adminApiKey = config.adminApiKey,
): grpc.Server {
  const server = new grpc.Server({
    interceptors: [createAuthInterceptor(adminApiKey)],
  });

  server.addService(
    TelegramServiceService,
    toTelegramServiceServer(new TelegramGrpcServer(bot)),
  );

  return server;
}

export function formatGrpcBindTarget(bindAddr: string, port: number): string {
  const host =
    bindAddr.includes(":") && !bindAddr.startsWith("[")
      ? `[${bindAddr}]`
      : bindAddr;

  return `${host}:${port}`;
}

export function startGrpcServer(bot: Bot, port: number) {
  const server = createTelegramGrpcServer(bot);

  const bindAddr = config.grpcBindAddr;
  if (!["127.0.0.1", "::1", "localhost"].includes(bindAddr)) {
    logger.warn("Telegram gRPC service binding to a non-loopback address", {
      bindAddr,
    });
  }
  const fullAddr = formatGrpcBindTarget(bindAddr, port);
  server.bindAsync(
    fullAddr,
    grpc.ServerCredentials.createInsecure(),
    (err, boundPort) => {
      if (err) {
        logger.error("Failed to bind gRPC server", err);
        return;
      }
      logger.info("Telegram gRPC Service started", { port: boundPort });
    },
  );

  return server;
}
