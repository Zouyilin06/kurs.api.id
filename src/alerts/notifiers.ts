export interface AlertEnv {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  DISCORD_WEBHOOK_URL?: string;
}

export interface NotificationResult {
  ok: boolean;
  status: "sent" | "skipped_unconfigured" | "failed";
  detail: string;
}

export const ALLOWED_DISCORD_WEBHOOK_RE =
  /^https:\/\/(discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)\/api\/webhooks\/[A-Za-z0-9_/-]+$/;

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function sendTelegramAlert(
  botToken: string,
  chatId: string,
  htmlText: string,
): Promise<NotificationResult> {
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: htmlText,
          parse_mode: "HTML",
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(8_000),
      },
    );

    if (res.ok) {
      return {
        ok: true,
        status: "sent",
        detail: `telegram http ${res.status}`,
      };
    }
    return {
      ok: false,
      status: "failed",
      detail: `telegram http ${res.status}`,
    };
  } catch (error) {
    return { ok: false, status: "failed", detail: errorDetail(error) };
  }
}

export async function sendDiscordAlert(
  webhookUrl: string,
  content: string,
): Promise<NotificationResult> {
  if (!ALLOWED_DISCORD_WEBHOOK_RE.test(webhookUrl)) {
    return {
      ok: false,
      status: "failed",
      detail: "Invalid Discord webhook URL (blocked by SSRF allowlist)",
    };
  }

  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: content.slice(0, 1950) }),
      signal: AbortSignal.timeout(8_000),
    });

    if (res.ok) {
      return {
        ok: true,
        status: "sent",
        detail: `discord http ${res.status}`,
      };
    }
    return {
      ok: false,
      status: "failed",
      detail: `discord http ${res.status}`,
    };
  } catch (error) {
    return { ok: false, status: "failed", detail: errorDetail(error) };
  }
}

export async function dispatchAlertNotification(
  env: AlertEnv,
  channel: string,
  destination: string,
  message: string,
): Promise<NotificationResult> {
  const normalizedChannel = channel.trim().toLowerCase();

  if (normalizedChannel === "telegram") {
    const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
    const chatId =
      destination === "default"
        ? env.TELEGRAM_CHAT_ID?.trim()
        : destination.trim();
    if (!botToken || !chatId) {
      return {
        ok: false,
        status: "skipped_unconfigured",
        detail: "Telegram bot token or chat ID not configured",
      };
    }
    return sendTelegramAlert(botToken, chatId, message);
  }

  if (normalizedChannel === "discord") {
    const webhookUrl =
      destination === "default"
        ? env.DISCORD_WEBHOOK_URL?.trim()
        : destination.trim();
    if (!webhookUrl) {
      return {
        ok: false,
        status: "skipped_unconfigured",
        detail: "Discord webhook URL not configured",
      };
    }
    return sendDiscordAlert(webhookUrl, message);
  }

  return {
    ok: false,
    status: "failed",
    detail: `Unsupported channel: ${normalizedChannel}`,
  };
}
