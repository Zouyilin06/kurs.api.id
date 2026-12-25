import { Hono } from "hono";
import { listAdapters } from "./adapters/registry";
import { createApiKeysAdminRouter } from "./api/auth-keys";
import { createApiRouter } from "./api/routes";
import { createAlertsAdminRouter } from "./alerts/routes";
import type { AlertEnv } from "./alerts/notifiers";
import { verifyIngestToken } from "./ingest/auth";
import { ingestExternalPayload, runBankIngest } from "./ingest/runner";

type AppEnv = Env & AlertEnv & { INGEST_SECRET?: string; ADMIN_API_KEY?: string };

const app = new Hono<{ Bindings: AppEnv }>();

app.post("/internal/ingest", async (c) => {
  const authorized = await verifyIngestToken(
    c.req.header("Authorization"),
    c.env.INGEST_SECRET,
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

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json(
      {
        ok: false,
        error: {
          code: "invalid_json",
          message: "Request body must be valid JSON",
        },
      },
      400,
    );
  }

  const result = await ingestExternalPayload(c.env, body);
  if (!result.ok) {
    return c.json(
      {
        ok: false,
        error: {
          code: result.code,
          message: result.message,
        },
      },
      result.httpStatus,
    );
  }

  return c.json(
    {
      ok: true,
      data: {
        bank_code: result.bankCode,
        status: result.status,
        written_snapshots: result.writtenSnapshots,
        payload_hash: result.payloadHash,
        rates_count: result.ratesCount,
        source_updated_at: result.sourceUpdatedAt,
        warnings: result.warnings,
      },
    },
    200,
  );
});

app.route("/", createApiRouter());
app.route("/internal/api-keys", createApiKeysAdminRouter());
app.route("/internal/alerts", createAlertsAdminRouter());

app.notFound(async (c) => {
  const path = c.req.path;
  if (path.startsWith("/v1/") || path.startsWith("/internal/")) {
    return c.json(
      {
        ok: false,
        error: {
          code: "not_found",
          message: `Route not found: ${c.req.method} ${path}`,
        },
      },
      404,
    );
  }
  return c.env.ASSETS.fetch(c.req.raw);
});

app.onError((err, c) => {
  console.error(
    JSON.stringify({
      event: "unhandled_error",
      method: c.req.method,
      path: c.req.path,
      message: err instanceof Error ? err.message : String(err),
    }),
  );
  return c.json(
    {
      ok: false,
      error: {
        code: "internal_error",
        message: "An unexpected error occurred.",
      },
    },
    500,
  );
});

export { BcaPollerDO } from "./ingest/poller-do";

export default {
  fetch: app.fetch,
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const mode = env.INGEST_MODE as string;
    if (mode === "do_alarm") {
      const adapters = listAdapters();
      ctx.waitUntil(
        Promise.all(
          adapters.map(async (adapter) => {
            const stub = env.BCA_POLLER.getByName(adapter.code);
            const state = await stub.ensureRunning(adapter.code);
            return {
              bank_code: adapter.code,
              started: state.started,
              next_alarm_at: new Date(state.nextAlarmAt).toISOString(),
            };
          }),
        ).then((pollers) => {
          console.log(
            JSON.stringify({
              event: "poller_watchdog",
              cron: controller.cron,
              banks: pollers,
            }),
          );
        }),
      );
      return;
    }
    if (mode === "cf_cron") {
      const adapters = listAdapters();
      ctx.waitUntil(
        Promise.allSettled(adapters.map((a) => runBankIngest(env, a.code, "cf_cron"))),
      );
      return;
    }
    console.log(
      JSON.stringify({
        event: "cron_skipped",
        cron: controller.cron,
        ingest_mode: mode,
      }),
    );
  },
} satisfies ExportedHandler<Env>;
