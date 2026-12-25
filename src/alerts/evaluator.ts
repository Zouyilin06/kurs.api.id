import { resolveCurrencyAlias } from "../api/aliases";
import type { NormalizedRate } from "../adapters/types";
import { dispatchAlertNotification, type AlertEnv } from "./notifiers";

const SITE_URL = "https://cekkurs.my.id";

export interface AlertRuleRow {
  id: number;
  bank_code: string;
  currency: string;
  rate_type: string;
  metric: string;
  operator: string;
  threshold: number;
  offset_idr: number;
  channel: string;
  destination: string;
  cooldown_minutes: number;
  enabled: number;
  last_triggered_at: string | null;
  created_at: string;
}

const ALERT_RULE_COLUMNS =
  "id, bank_code, currency, rate_type, metric, operator, threshold, offset_idr, channel, destination, cooldown_minutes, enabled, last_triggered_at, created_at";

function matchesOperator(
  operator: string,
  observed: number,
  threshold: number,
): boolean {
  switch (operator) {
    case "lte":
      return observed <= threshold;
    case "lt":
      return observed < threshold;
    case "gte":
      return observed >= threshold;
    case "gt":
      return observed > threshold;
    default:
      return false;
  }
}

function operatorSymbol(operator: string): string {
  switch (operator) {
    case "lte":
      return "<=";
    case "lt":
      return "<";
    case "gte":
      return ">=";
    case "gt":
      return ">";
    default:
      return operator;
  }
}

function buildAlertMessage(
  bankCode: string,
  currency: string,
  rateType: string,
  metric: string,
  observed: number,
  operator: string,
  threshold: number,
  offsetIdr: number,
): string {
  const offsetPart =
    offsetIdr !== 0 ? ` offset_idr=${offsetIdr}` : "";
  return `[cekkurs.my.id] ${bankCode.toUpperCase()} ${currency} ${rateType} ${metric}: observed=${observed} ${operatorSymbol(operator)} threshold=${threshold}${offsetPart} ${SITE_URL}`;
}

export async function evaluateRateAlerts(
  env: Env & AlertEnv,
  bankCode: string,
  rates: NormalizedRate[],
  nowIso = new Date().toISOString(),
): Promise<{ evaluated: number; triggered: number; sent: number }> {
  const normalizedBankCode = bankCode.trim().toLowerCase();

  const { results: rules } = await env.DB.prepare(
    `SELECT ${ALERT_RULE_COLUMNS}
     FROM alert_rules
     WHERE bank_code = ? AND enabled = 1`,
  )
    .bind(normalizedBankCode)
    .all<AlertRuleRow>();

  if (!rules || rules.length === 0) {
    return { evaluated: 0, triggered: 0, sent: 0 };
  }

  const rateMap = new Map<string, NormalizedRate>();
  for (const rate of rates) {
    rateMap.set(`${rate.currency}:${rate.rateType}`, rate);
  }

  const parsedNowMs = Date.parse(nowIso);
  const nowMs = Number.isFinite(parsedNowMs) ? parsedNowMs : Date.now();

  let evaluated = 0;
  let triggered = 0;
  let sent = 0;

  for (const rule of rules) {
    evaluated++;

    const canonicalCurrency = resolveCurrencyAlias(
      normalizedBankCode,
      rule.currency,
    ).canonical;

    const rate = rateMap.get(`${canonicalCurrency}:${rule.rate_type}`);
    if (!rate) {
      continue;
    }

    const rawValue = rule.metric === "buy" ? rate.buy : rate.sell;
    if (rawValue === null || rawValue === undefined) {
      continue;
    }

    const observed = Math.round((rawValue + rule.offset_idr) * 10000) / 10000;
    if (!matchesOperator(rule.operator, observed, rule.threshold)) {
      continue;
    }

    if (rule.last_triggered_at) {
      const lastTriggeredMs = Date.parse(rule.last_triggered_at);
      if (
        Number.isFinite(lastTriggeredMs) &&
        nowMs - lastTriggeredMs < rule.cooldown_minutes * 60_000
      ) {
        continue;
      }
    }

    triggered++;

    const message = buildAlertMessage(
      normalizedBankCode,
      canonicalCurrency,
      rule.rate_type,
      rule.metric,
      observed,
      rule.operator,
      rule.threshold,
      rule.offset_idr,
    );

    const result = await dispatchAlertNotification(
      env,
      rule.channel,
      rule.destination,
      message,
    );

    if (result.status === "sent") {
      sent++;
    }

    try {
      await env.DB.prepare(
        `INSERT INTO alert_events
           (rule_id, bank_code, currency, observed_value, threshold, triggered_at, status, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          rule.id,
          rule.bank_code,
          canonicalCurrency,
          observed,
          rule.threshold,
          nowIso,
          result.status,
          result.detail,
        )
        .run();

      if (
        result.status === "sent" ||
        result.status === "skipped_unconfigured"
      ) {
        await env.DB.prepare(
          "UPDATE alert_rules SET last_triggered_at = ? WHERE id = ?",
        )
          .bind(nowIso, rule.id)
          .run();
      }
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "alert_event_persist_failed",
          bank_code: normalizedBankCode,
          rule_id: rule.id,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }

  return { evaluated, triggered, sent };
}

export async function notifyScraperHealthAlert(
  env: Env & AlertEnv,
  bankCode: string,
  consecutiveFailures: number,
  errorMessage: string,
  nowIso = new Date().toISOString(),
): Promise<void> {
  if (consecutiveFailures !== 3) {
    return;
  }

  const normalizedBankCode = bankCode.trim().toLowerCase();
  const message = `[cekkurs.my.id] Scraper health FAILING for ${bankCode.toUpperCase()} (${consecutiveFailures} consecutive failures): ${errorMessage.slice(0, 300)}`;

  const channels: Array<"telegram" | "discord"> = [];
  if (env.TELEGRAM_BOT_TOKEN?.trim() && env.TELEGRAM_CHAT_ID?.trim()) {
    channels.push("telegram");
  }
  if (env.DISCORD_WEBHOOK_URL?.trim()) {
    channels.push("discord");
  }

  if (channels.length === 0) {
    try {
      await env.DB.prepare(
        `INSERT INTO health_alert_events
           (bank_code, health, consecutive_failures, channel, status, detail, triggered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          normalizedBankCode,
          "failing",
          consecutiveFailures,
          "none",
          "skipped_unconfigured",
          "No Telegram/Discord alert secrets configured",
          nowIso,
        )
        .run();
    } catch {
      // Best-effort telemetry: a health alert failure must never mask ingest failures.
    }
    return;
  }

  for (const channel of channels) {
    const result = await dispatchAlertNotification(
      env,
      channel,
      "default",
      message,
    );

    try {
      await env.DB.prepare(
        `INSERT INTO health_alert_events
           (bank_code, health, consecutive_failures, channel, status, detail, triggered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          normalizedBankCode,
          "failing",
          consecutiveFailures,
          channel,
          result.status,
          result.detail,
          nowIso,
        )
        .run();
    } catch {
      // Best-effort telemetry: a health alert failure must never mask ingest failures.
    }
  }
}
