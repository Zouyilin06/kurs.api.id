import { Hono } from "hono";
import { z } from "zod";
import { resolveCurrencyAlias } from "../api/aliases";
import { verifyAdminToken } from "../ingest/auth";
import type { AlertRuleRow } from "./evaluator";
import {
  ALLOWED_DISCORD_WEBHOOK_RE,
  dispatchAlertNotification,
  type AlertEnv,
} from "./notifiers";

type AlertsAdminBindings = Env &
  AlertEnv & { ADMIN_API_KEY?: string; INGEST_SECRET?: string };

interface AlertEventRow {
  id: number;
  rule_id: number;
  bank_code: string;
  currency: string;
  observed_value: number;
  threshold: number;
  triggered_at: string;
  status: string;
  detail: string | null;
}

const CreateAlertRuleSchema = z.object({
  bank_code: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9_-]{2,20}$/),
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/),
  rate_type: z
    .enum(["e_rate", "tt_counter", "bank_notes"])
    .default("e_rate"),
  metric: z.enum(["buy", "sell"]).default("sell"),
  operator: z.enum(["lte", "lt", "gte", "gt"]).default("lte"),
  threshold: z.number().finite().positive(),
  offset_idr: z.number().finite().min(-500).max(500).default(0),
  channel: z.enum(["telegram", "discord"]),
  destination: z.string().trim().min(1).max(300).default("default"),
  cooldown_minutes: z.number().int().min(1).max(10080).default(60),
  enabled: z
    .union([z.boolean(), z.number().int().min(0).max(1)])
    .optional()
    .default(true),
});

const UpdateAlertRuleSchema = z.object({
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  rate_type: z.enum(["e_rate", "tt_counter", "bank_notes"]).optional(),
  metric: z.enum(["buy", "sell"]).optional(),
  operator: z.enum(["lte", "lt", "gte", "gt"]).optional(),
  threshold: z.number().finite().positive().optional(),
  offset_idr: z.number().finite().min(-500).max(500).optional(),
  channel: z.enum(["telegram", "discord"]).optional(),
  destination: z.string().trim().min(1).max(300).optional(),
  cooldown_minutes: z.number().int().min(1).max(10080).optional(),
  enabled: z
    .union([z.boolean(), z.number().int().min(0).max(1)])
    .optional(),
});

const TestAlertSchema = z.object({
  channel: z.enum(["telegram", "discord"]),
  destination: z.string().trim().min(1).max(300).default("default"),
  message: z.string().trim().min(1).max(500).optional(),
});

function errorBody(code: string, message: string) {
  return { ok: false as const, error: { code, message } };
}

function formatZodError(error: z.ZodError): string {
  const message = error.issues
    .map((issue) => {
      const path = issue.path.join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
  return message || "Invalid request payload";
}

function parsePositiveIntId(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) {
    return null;
  }
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

function toEnabledInt(value: boolean | number): number {
  return typeof value === "boolean" ? (value ? 1 : 0) : value;
}

export function createAlertsAdminRouter(): Hono<{
  Bindings: Env &
    AlertEnv & { ADMIN_API_KEY?: string; INGEST_SECRET?: string };
}> {
  const router = new Hono<{ Bindings: AlertsAdminBindings }>();

  router.use("*", async (c, next) => {
    const authorized = await verifyAdminToken(
      c.req.header("Authorization"),
      c.env,
    );
    if (!authorized) {
      return c.json(
        {
          ok: false,
          error: {
            code: "unauthorized",
            message: "Invalid or missing bearer token",
          },
        },
        401,
      );
    }
    await next();
  });

  router.get("/", async (c) => {
    const rulesResult = await c.env.DB.prepare(
      `SELECT id, bank_code, currency, rate_type, metric, operator, threshold,
              offset_idr, channel, destination, cooldown_minutes, enabled,
              last_triggered_at, created_at
       FROM alert_rules
       ORDER BY id DESC`,
    ).all<AlertRuleRow>();
    const rules = rulesResult.results ?? [];

    if (c.req.query("include_events") === "true") {
      const eventsResult = await c.env.DB.prepare(
        `SELECT id, rule_id, bank_code, currency, observed_value, threshold,
                triggered_at, status, detail
         FROM alert_events
         ORDER BY id DESC
         LIMIT 20`,
      ).all<AlertEventRow>();
      return c.json({
        ok: true,
        data: rules,
        events: eventsResult.results ?? [],
      });
    }

    return c.json({ ok: true, data: rules });
  });

  router.post("/", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        errorBody("invalid_payload", "Request body must be valid JSON"),
        400,
      );
    }

    const parsed = CreateAlertRuleSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        errorBody("invalid_payload", formatZodError(parsed.error)),
        400,
      );
    }
    const data = parsed.data;

    const bank = await c.env.DB.prepare(
      "SELECT code FROM banks WHERE code = ?",
    )
      .bind(data.bank_code)
      .first<{ code: string }>();
    if (!bank) {
      return c.json(
        errorBody("not_found", `Bank "${data.bank_code}" not found`),
        404,
      );
    }

    const canonicalCurrency = resolveCurrencyAlias(
      data.bank_code,
      data.currency,
    ).canonical;

    if (
      data.channel === "discord" &&
      data.destination !== "default" &&
      !ALLOWED_DISCORD_WEBHOOK_RE.test(data.destination)
    ) {
      return c.json(
        errorBody(
          "invalid_payload",
          "Invalid Discord webhook URL (blocked by SSRF allowlist)",
        ),
        400,
      );
    }

    const enabledValue = toEnabledInt(data.enabled);
    const createdAt = new Date().toISOString();

    const insertResult = await c.env.DB.prepare(
      `INSERT INTO alert_rules
         (bank_code, currency, rate_type, metric, operator, threshold, offset_idr,
          channel, destination, cooldown_minutes, enabled, last_triggered_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
      .bind(
        data.bank_code,
        canonicalCurrency,
        data.rate_type,
        data.metric,
        data.operator,
        data.threshold,
        data.offset_idr,
        data.channel,
        data.destination,
        data.cooldown_minutes,
        enabledValue,
        createdAt,
      )
      .run();

    const id = Number(insertResult.meta.last_row_id);
    const created = await c.env.DB.prepare(
      `SELECT id, bank_code, currency, rate_type, metric, operator, threshold,
              offset_idr, channel, destination, cooldown_minutes, enabled,
              last_triggered_at, created_at
       FROM alert_rules
       WHERE id = ?`,
    )
      .bind(id)
      .first<AlertRuleRow>();

    const fallback: AlertRuleRow = {
      id,
      bank_code: data.bank_code,
      currency: canonicalCurrency,
      rate_type: data.rate_type,
      metric: data.metric,
      operator: data.operator,
      threshold: data.threshold,
      offset_idr: data.offset_idr,
      channel: data.channel,
      destination: data.destination,
      cooldown_minutes: data.cooldown_minutes,
      enabled: enabledValue,
      last_triggered_at: null,
      created_at: createdAt,
    };

    return c.json({ ok: true, data: created ?? fallback }, 201);
  });

  router.post("/test", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        errorBody("invalid_payload", "Request body must be valid JSON"),
        400,
      );
    }

    const parsed = TestAlertSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        errorBody("invalid_payload", formatZodError(parsed.error)),
        400,
      );
    }

    const result = await dispatchAlertNotification(
      c.env,
      parsed.data.channel,
      parsed.data.destination,
      parsed.data.message ?? "[cekkurs.my.id] Test alert notification",
    );

    return c.json({ ok: result.ok, data: result }, 200);
  });

  router.patch("/:id", async (c) => {
    const id = parsePositiveIntId(c.req.param("id"));
    if (id === null) {
      return c.json(
        errorBody("invalid_payload", "Invalid alert rule id"),
        400,
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        errorBody("invalid_payload", "Request body must be valid JSON"),
        400,
      );
    }

    const parsed = UpdateAlertRuleSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        errorBody("invalid_payload", formatZodError(parsed.error)),
        400,
      );
    }
    const data = parsed.data;

    const existing = await c.env.DB.prepare(
      `SELECT id, bank_code, currency, rate_type, metric, operator, threshold,
              offset_idr, channel, destination, cooldown_minutes, enabled,
              last_triggered_at, created_at
       FROM alert_rules
       WHERE id = ?`,
    )
      .bind(id)
      .first<AlertRuleRow>();
    if (!existing) {
      return c.json(
        errorBody("not_found", `Alert rule ${id} not found`),
        404,
      );
    }

    const nextChannel = data.channel ?? existing.channel;
    const nextDestination = data.destination ?? existing.destination;
    if (
      nextChannel === "discord" &&
      nextDestination !== "default" &&
      !ALLOWED_DISCORD_WEBHOOK_RE.test(nextDestination)
    ) {
      return c.json(
        errorBody(
          "invalid_payload",
          "Invalid Discord webhook URL (blocked by SSRF allowlist)",
        ),
        400,
      );
    }

    const updates: string[] = [];
    const bindings: Array<string | number> = [];

    if (data.currency !== undefined) {
      updates.push("currency = ?");
      bindings.push(
        resolveCurrencyAlias(existing.bank_code, data.currency).canonical,
      );
    }
    if (data.rate_type !== undefined) {
      updates.push("rate_type = ?");
      bindings.push(data.rate_type);
    }
    if (data.metric !== undefined) {
      updates.push("metric = ?");
      bindings.push(data.metric);
    }
    if (data.operator !== undefined) {
      updates.push("operator = ?");
      bindings.push(data.operator);
    }
    if (data.threshold !== undefined) {
      updates.push("threshold = ?");
      bindings.push(data.threshold);
    }
    if (data.offset_idr !== undefined) {
      updates.push("offset_idr = ?");
      bindings.push(data.offset_idr);
    }
    if (data.channel !== undefined) {
      updates.push("channel = ?");
      bindings.push(data.channel);
    }
    if (data.destination !== undefined) {
      updates.push("destination = ?");
      bindings.push(data.destination);
    }
    if (data.cooldown_minutes !== undefined) {
      updates.push("cooldown_minutes = ?");
      bindings.push(data.cooldown_minutes);
    }
    if (data.enabled !== undefined) {
      updates.push("enabled = ?");
      bindings.push(toEnabledInt(data.enabled));
    }

    if (updates.length > 0) {
      await c.env.DB.prepare(
        `UPDATE alert_rules SET ${updates.join(", ")} WHERE id = ?`,
      )
        .bind(...bindings, id)
        .run();
    }

    const updated = await c.env.DB.prepare(
      `SELECT id, bank_code, currency, rate_type, metric, operator, threshold,
              offset_idr, channel, destination, cooldown_minutes, enabled,
              last_triggered_at, created_at
       FROM alert_rules
       WHERE id = ?`,
    )
      .bind(id)
      .first<AlertRuleRow>();

    return c.json({ ok: true, data: updated ?? existing });
  });

  router.delete("/:id", async (c) => {
    const id = parsePositiveIntId(c.req.param("id"));
    if (id === null) {
      return c.json(
        errorBody("invalid_payload", "Invalid alert rule id"),
        400,
      );
    }

    const existing = await c.env.DB.prepare(
      "SELECT id FROM alert_rules WHERE id = ?",
    )
      .bind(id)
      .first<{ id: number }>();
    if (!existing) {
      return c.json(
        errorBody("not_found", `Alert rule ${id} not found`),
        404,
      );
    }

    await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM alert_events WHERE rule_id = ?").bind(id),
      c.env.DB.prepare("DELETE FROM alert_rules WHERE id = ?").bind(id),
    ]);

    return c.json({ ok: true, data: { id, deleted: true } });
  });

  return router;
}
