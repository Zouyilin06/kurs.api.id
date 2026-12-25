import { DurableObject } from "cloudflare:workers";
import { runBankIngest } from "./runner";

const MIN_POLL_INTERVAL_MS = 10_000;
export const OFF_HOURS_POLL_INTERVAL_MS = 300_000;
const MIN_SNAPSHOT_INTERVAL_MS = 60_000;
const MIN_HEARTBEAT_INTERVAL_MS = 60_000;
const PRUNE_INTERVAL_MS = 3_600_000;
const BLOCK_BACKOFF_STEPS_MS = [30_000, 60_000, 300_000] as const;
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

export interface BankPollSchedule {
  activeIntervalMs: number;
  offHoursIntervalMs: number;
  minSnapshotIntervalMs: number;
  minHeartbeatIntervalMs: number;
}

export function getBankPollSchedule(
  bankCode: string,
  bcaPollIntervalEnv?: string,
): BankPollSchedule {
  const normalized = bankCode.trim().toLowerCase();
  switch (normalized) {
    case "bca": {
      const parsed = Number(bcaPollIntervalEnv);
      const activeIntervalMs =
        Number.isFinite(parsed) && parsed >= MIN_POLL_INTERVAL_MS
          ? Math.floor(parsed)
          : MIN_POLL_INTERVAL_MS;
      return {
        activeIntervalMs,
        offHoursIntervalMs: OFF_HOURS_POLL_INTERVAL_MS,
        minSnapshotIntervalMs: 60_000,
        minHeartbeatIntervalMs: 60_000,
      };
    }
    case "cimb":
    case "ocbc":
      return {
        activeIntervalMs: 120_000,
        offHoursIntervalMs: 900_000,
        minSnapshotIntervalMs: 120_000,
        minHeartbeatIntervalMs: 300_000,
      };
    default:
      return {
        activeIntervalMs: 180_000,
        offHoursIntervalMs: 900_000,
        minSnapshotIntervalMs: 180_000,
        minHeartbeatIntervalMs: 300_000,
      };
  }
}

export function isWibMarketHours(nowMs: number): boolean {
  const wib = new Date(nowMs + WIB_OFFSET_MS);
  const day = wib.getUTCDay();
  const hour = wib.getUTCHours();
  return day >= 1 && day <= 5 && hour >= 8 && hour <= 17;
}

export function getNextPollIntervalMs(
  nowMs: number,
  activeIntervalMs = MIN_POLL_INTERVAL_MS,
  offHoursIntervalMs = OFF_HOURS_POLL_INTERVAL_MS,
): number {
  return isWibMarketHours(nowMs) ? activeIntervalMs : offHoursIntervalMs;
}

export interface PollerStatus {
  bankCode: string;
  running: boolean;
  nextAlarmAt: number | null;
  intervalMs: number;
  marketHours: boolean;
  activeIntervalMs: number;
  offHoursIntervalMs: number;
  backoffMs: number;
  lastTickAt: string | null;
  lastStatus: string | null;
}

export class BcaPollerDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS poller_state (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )
      `);
    });
  }

  private getState(key: string): string | null {
    const rows = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM poller_state WHERE key = ?", key)
      .toArray();
    return rows[0]?.value ?? null;
  }

  private setState(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO poller_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  private getNumberState(key: string): number | null {
    const raw = this.getState(key);
    if (raw === null) return null;
    const num = Number(raw);
    return Number.isFinite(num) ? num : null;
  }

  private getBankCode(): string {
    return this.getState("bank_code") ?? "bca";
  }

  async ensureRunning(bankCode?: string): Promise<{ started: boolean; nextAlarmAt: number }> {
    const normalizedBankCode = bankCode
      ? bankCode.trim().toLowerCase()
      : this.getBankCode();
    this.setState("bank_code", normalizedBankCode);
    this.setState("enabled", "1");
    const existing = await this.ctx.storage.getAlarm();
    if (existing !== null) {
      return { started: false, nextAlarmAt: existing };
    }
    const nextAlarmAt = Date.now() + 1_000;
    await this.ctx.storage.setAlarm(nextAlarmAt);
    return { started: true, nextAlarmAt };
  }

  async stop(): Promise<void> {
    this.setState("enabled", "0");
    await this.ctx.storage.deleteAlarm();
  }

  async getStatus(): Promise<PollerStatus> {
    const nextAlarmAt = await this.ctx.storage.getAlarm();
    const enabled = this.getState("enabled") !== "0";
    const bankCode = this.getBankCode();
    const schedule = getBankPollSchedule(bankCode, this.env.POLL_INTERVAL_MS);
    const nowMs = Date.now();
    return {
      bankCode,
      running: enabled && nextAlarmAt !== null,
      nextAlarmAt,
      intervalMs: getNextPollIntervalMs(
        nowMs,
        schedule.activeIntervalMs,
        schedule.offHoursIntervalMs,
      ),
      marketHours: isWibMarketHours(nowMs),
      activeIntervalMs: schedule.activeIntervalMs,
      offHoursIntervalMs: schedule.offHoursIntervalMs,
      backoffMs: this.getNumberState("backoff_ms") ?? 0,
      lastTickAt: this.getState("last_tick_at"),
      lastStatus: this.getState("last_status"),
    };
  }

  async alarm(): Promise<void> {
    if (this.getState("enabled") === "0") {
      return;
    }

    const bankCode = this.getBankCode();
    const schedule = getBankPollSchedule(bankCode, this.env.POLL_INTERVAL_MS);
    const scheduledIntervalMs = getNextPollIntervalMs(
      Date.now(),
      schedule.activeIntervalMs,
      schedule.offHoursIntervalMs,
    );
    let nextDelayMs = scheduledIntervalMs;

    try {
      const nowMs = Date.now();
      const lastSnapshotAtMs = this.getNumberState("last_snapshot_at_ms");
      const lastHeartbeatAtMs = this.getNumberState("last_heartbeat_at_ms");
      const lastPruneAtMs = this.getNumberState("last_prune_at_ms");
      const shouldPrune = lastPruneAtMs === null || nowMs - lastPruneAtMs >= PRUNE_INTERVAL_MS;

      const result = await runBankIngest(this.env, bankCode, "do_alarm", {
        minSnapshotIntervalMs: schedule.minSnapshotIntervalMs,
        lastSnapshotAtMs,
        minHeartbeatIntervalMs: schedule.minHeartbeatIntervalMs,
        lastHeartbeatAtMs,
        pruneOldRuns: shouldPrune,
      });

      this.setState("last_tick_at", new Date().toISOString());

      if (result.ok) {
        this.setState("last_status", result.status);
        this.setState("backoff_ms", "0");
        this.setState("consecutive_blocks", "0");
        if (result.writtenSnapshots > 0) {
          this.setState("last_snapshot_at_ms", String(nowMs));
        }
        if (result.persistedDb) {
          this.setState("last_heartbeat_at_ms", String(nowMs));
          if (shouldPrune) {
            this.setState("last_prune_at_ms", String(nowMs));
          }
        }
        nextDelayMs = scheduledIntervalMs;
      } else if (result.reason === "blocked_403") {
        const blocks = (this.getNumberState("consecutive_blocks") ?? 0) + 1;
        const stepIdx = Math.min(blocks - 1, BLOCK_BACKOFF_STEPS_MS.length - 1);
        const backoffMs = BLOCK_BACKOFF_STEPS_MS[stepIdx] ?? 300_000;
        const effectiveBackoffMs = Math.max(backoffMs, scheduledIntervalMs);
        this.setState("last_status", result.reason);
        this.setState("consecutive_blocks", String(blocks));
        this.setState("backoff_ms", String(effectiveBackoffMs));
        nextDelayMs = effectiveBackoffMs;
      } else {
        this.setState("last_status", result.reason);
        const errDelay =
          (result.consecutiveFailures ?? 0) >= 3
            ? Math.max(20_000, scheduledIntervalMs)
            : scheduledIntervalMs;
        this.setState("backoff_ms", errDelay > scheduledIntervalMs ? String(errDelay) : "0");
        nextDelayMs = errDelay;
      }
    } catch (err) {
      this.setState("last_tick_at", new Date().toISOString());
      this.setState("last_status", "alarm_exception");
      this.setState("backoff_ms", "0");
      console.error(
        JSON.stringify({
          event: "poller_alarm_error",
          message: err instanceof Error ? err.message : String(err),
        }),
      );
      nextDelayMs = scheduledIntervalMs;
    } finally {
      if (this.getState("enabled") !== "0") {
        await this.ctx.storage.setAlarm(Date.now() + nextDelayMs);
      }
    }
  }
}
