import { mock } from "bun:test";

// Ensure environment variables are set for testing
process.env.TELEGRAM_BOT_TOKEN = "test-bot-token";
process.env.ADMIN_API_KEY =
  "test-admin-key-that-is-at-least-32-characters-long-for-security";
process.env.TELEGRAM_WEBHOOK_SECRET = "test-webhook-secret";
const rawTelegramPort = process.env.TELEGRAM_PORT ?? "";
const configuredTelegramPort = Number(rawTelegramPort);
process.env.TELEGRAM_PORT =
  /^\d+$/.test(rawTelegramPort) &&
  Number.isInteger(configuredTelegramPort) &&
  configuredTelegramPort > 0 &&
  configuredTelegramPort < 65536
    ? String(configuredTelegramPort)
    : "3003";
process.env.TELEGRAM_USE_POLLING = "false";
process.env.TELEGRAM_WEBHOOK_URL = "https://example.com/webhook";

// Mock Grammy
mock.module("grammy", () => {
  class MockApi {
    async sendMessage(chatId: string | number, text: string, _options?: any) {
      // Mock implementation
      return { message_id: 123, chat: { id: chatId }, text };
    }

    async deleteWebhook(_options?: any) {
      return true;
    }

    async setWebhook(_url: string, _options?: any) {
      return true;
    }

    async setMyCommands(_commands: any[]) {
      return true;
    }
  }

  class MockBot {
    api: MockApi;

    constructor(_token: string) {
      this.api = new MockApi();
    }

    async handleUpdate(_update: any) {
      return true;
    }

    async start() {
      // Do nothing
    }

    async init() {
      // Mock initialization - do nothing
    }

    use(..._middleware: any[]) {
      // Middleware (e.g. per-update timing) is accepted and ignored: the
      // mock handleUpdate dispatches nothing, so there is no chain to run.
    }

    command(_cmd: string, _handler: any) {
      // Do nothing
    }

    on(_event: string, _handler: any) {
      // Do nothing
    }

    catch(_handler: any) {
      // Do nothing
    }
  }

  // GrammyError mock with proper properties matching the real class
  class GrammyError extends Error {
    error_code: number;
    description: string;
    parameters?: { retry_after?: number; migrate_to_chat_id?: number };

    constructor(
      message: string,
      payload: {
        ok: false;
        error_code: number;
        description: string;
        parameters?: any;
      },
      _method: string,
      _params: any,
    ) {
      super(message);
      this.name = "GrammyError";
      this.error_code = payload.error_code;
      this.description = payload.description;
      this.parameters = payload.parameters;
    }
  }

  return {
    Bot: MockBot,
    GrammyError,
    HttpError: class HttpError extends Error {},
  };
});

export {};
