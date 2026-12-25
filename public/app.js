/* cekkurs.my.id — Live Indonesian Multi-Bank FX Terminal (Zero-build vanilla JS)
 * Aligned with ui-ux-pro-max OLED FX design system
 */
(() => {
  "use strict";

  const POLL_INTERVAL_MS = 10_000;
  const ALERT_COOLDOWN_MS = 15 * 60 * 1000;
  const DEFAULT_CURRENCY = "CNH";
  const DEFAULT_OFFSET = -9;
  const QUICK_CURRENCIES = ["CNH", "USD", "SGD", "EUR", "JPY", "HKD", "AUD", "MYR"];

  const CURRENCY_NAMES = {
    USD: "US Dollar",
    SGD: "Singapore Dollar",
    EUR: "Euro",
    AUD: "Australian Dollar",
    DKK: "Danish Krone",
    SEK: "Swedish Krona",
    CAD: "Canadian Dollar",
    CHF: "Swiss Franc",
    NZD: "New Zealand Dollar",
    GBP: "British Pound",
    HKD: "Hong Kong Dollar",
    JPY: "Japanese Yen",
    SAR: "Saudi Riyal",
    CNH: "Chinese RMB",
    CNY: "Chinese Yuan (RMB)",
    MYR: "Malaysian Ringgit",
    THB: "Thai Baht",
    KRW: "South Korean Won",
    AED: "UAE Dirham",
    IDR: "Indonesian Rupiah",
  };

  const CURRENCY_ALIASES = {
    RMB: "CNH",
    CNY: "CNH",
  };

  const BANK_CONFIG = {
    bca: {
      code: "bca",
      shortName: "BCA",
      primaryTier: "e_rate",
      primaryTierLabel: "e-Rate",
      offsetLabel: "Est. myBCA Sell",
      hasAppOffset: true,
      aliasTo: { RMB: "CNH", CNY: "CNH" },
    },
    cimb: {
      code: "cimb",
      shortName: "CIMB Niaga",
      primaryTier: "e_rate",
      primaryTierLabel: "OCTO e-Rate",
      offsetLabel: "OCTO e-Rate Sell",
      hasAppOffset: false,
      aliasTo: { RMB: "CNY", CNH: "CNY" },
    },
    ocbc: {
      code: "ocbc",
      shortName: "OCBC",
      primaryTier: "tt_counter",
      primaryTierLabel: "TT Counter",
      offsetLabel: "TT Counter Sell",
      hasAppOffset: false,
      aliasTo: { RMB: "CNH", CNY: "CNH" },
    },
  };

  function getBankMeta(code) {
    return (
      BANK_CONFIG[code] || {
        code,
        shortName: String(code || "Bank").toUpperCase(),
        primaryTier: "e_rate",
        primaryTierLabel: "e-Rate",
        offsetLabel: "e-Rate Sell",
        hasAppOffset: false,
        aliasTo: {},
      }
    );
  }

  function getTierLabel(tier) {
    if (tier === "e_rate") return "e-Rate";
    if (tier === "tt_counter") return "TT Counter";
    if (tier === "bank_notes") return "Bank Notes";
    return String(tier || "");
  }

  const STORAGE_KEYS = {
    theme: "kurs_theme",
    bank: "kurs_selected_bank",
    pinned: "kurs_pinned_currency",
    offset: "kurs_mybca_offset",
    alerts: "kurs_alerts_by_currency",
    chime: "kurs_chime_enabled",
    cooldowns: "kurs_alert_cooldowns",
    chartRange: "kurs_chart_range",
    chartShowBuy: "kurs_chart_show_buy",
  };

  // Safe localStorage wrappers
  function lsGet(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  function lsSet(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // ignore quota/private-mode errors
    }
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function clampNumber(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function formatIdrRate(val, decimals = 2) {
    if (val === null || val === undefined || !Number.isFinite(val)) return "—";
    return new Intl.NumberFormat("en-US", {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    }).format(val);
  }

  function formatAmount(val, currency) {
    if (val === null || val === undefined || !Number.isFinite(val)) return "—";
    const isIdr = currency === "IDR";
    const isZeroDec = currency === "JPY" || currency === "KRW";
    const digits = isIdr ? 0 : isZeroDec ? 0 : 2;
    return new Intl.NumberFormat("en-US", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(val);
  }

  function formatWib(isoStr, withSeconds = false) {
    if (!isoStr) return "—";
    const date = new Date(isoStr);
    if (Number.isNaN(date.getTime())) return "—";
    return (
      new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Jakarta",
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
        second: withSeconds ? "2-digit" : undefined,
        hour12: false,
      }).format(date) + " WIB"
    );
  }

  function formatWibAxis(isoStr, range) {
    const date = new Date(isoStr);
    if (Number.isNaN(date.getTime())) return "";
    if (range === "24h") {
      return new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Jakarta",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(date);
    }
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Jakarta",
      day: "2-digit",
      month: "short",
    }).format(date);
  }

  // State
  const state = {
    theme: lsGet(STORAGE_KEYS.theme, "dark") === "light" ? "light" : "dark",
    bank: String(lsGet(STORAGE_KEYS.bank, "bca")).toLowerCase(),
    banks: [],
    compareData: null,
    pinned: String(lsGet(STORAGE_KEYS.pinned, DEFAULT_CURRENCY)).toUpperCase(),
    offsetIdr: clampNumber(lsGet(STORAGE_KEYS.offset, DEFAULT_OFFSET), -500, 500, DEFAULT_OFFSET),
    alertsByCurrency: lsGet(STORAGE_KEYS.alerts, {}),
    chimeEnabled: Boolean(lsGet(STORAGE_KEYS.chime, false)),
    cooldowns: lsGet(STORAGE_KEYS.cooldowns, {}),
    chartRange: ["24h", "7d", "30d"].includes(lsGet(STORAGE_KEYS.chartRange, "24h"))
      ? lsGet(STORAGE_KEYS.chartRange, "24h")
      : "24h",
    chartShowBuy: Boolean(lsGet(STORAGE_KEYS.chartShowBuy, false)),
    chartFocusIdx: -1,
    sortCol: "currency",
    sortDir: "asc",
    search: "",
    livePaused: false,
    // Data loaded from API
    ratesByCurrency: new Map(),
    prevRatesByCurrency: new Map(),
    tickDeltas: new Map(), // currency -> { sellDelta, dir: "up" | "down" }
    meta: null,
    healthStatus: null,
    historyPoints: [],
    historyLoading: false,
    lastFetchAt: 0,
    isLoading: false,
    // Converter
    convFrom: "IDR",
    convTo: DEFAULT_CURRENCY,
    convTier: "e_rate",
    convRawAmount: "10000000",
    // Audio context
    audioCtx: null,
    // Toast timer
    toastTimer: null,
  };

  if (!state.alertsByCurrency || typeof state.alertsByCurrency !== "object") {
    state.alertsByCurrency = {};
  }
  if (!state.cooldowns || typeof state.cooldowns !== "object") {
    state.cooldowns = {};
  }

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  function showToast(msg) {
    const region = $("toast-region");
    if (!region) return;
    clearTimeout(state.toastTimer);
    region.innerHTML = `<div class="toast">${escapeHtml(msg)}</div>`;
    state.toastTimer = setTimeout(() => {
      region.innerHTML = "";
    }, 2800);
  }

  function getAlertConfig(currency) {
    const cfg = state.alertsByCurrency[currency];
    if (!cfg || typeof cfg !== "object") {
      return { enabled: false, target: "", basis: "est_sell" };
    }
    return {
      enabled: Boolean(cfg.enabled),
      target: cfg.target ?? "",
      basis: cfg.basis === "e_rate_sell" ? "e_rate_sell" : "est_sell",
    };
  }

  function saveAlertConfig(currency, partial) {
    const prev = getAlertConfig(currency);
    state.alertsByCurrency[currency] = { ...prev, ...partial };
    lsSet(STORAGE_KEYS.alerts, state.alertsByCurrency);
  }

  function getEffectiveOffset() {
    return getBankMeta(state.bank).hasAppOffset ? state.offsetIdr : 0;
  }

  function getEffectiveSellForAlert(currency) {
    const entry = state.ratesByCurrency.get(currency);
    const tier = getBankMeta(state.bank).primaryTier;
    if (!entry || !entry[tier] || entry[tier].sell === null) return null;
    const cfg = getAlertConfig(currency);
    if (cfg.basis === "e_rate_sell") return entry[tier].sell;
    return entry[tier].sell + getEffectiveOffset();
  }

  function isTargetHit(currency) {
    const cfg = getAlertConfig(currency);
    if (!cfg.enabled) return false;
    const target = Number(cfg.target);
    if (!Number.isFinite(target) || target <= 0) return false;
    const effective = getEffectiveSellForAlert(currency);
    if (effective === null) return false;
    return effective <= target;
  }

  // Theme
  function applyTheme(theme) {
    state.theme = theme === "light" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", state.theme);
    lsSet(STORAGE_KEYS.theme, state.theme);
    renderChart();
  }

  // Audio chime (subtle Web Audio API synth)
  function playChime() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!state.audioCtx) state.audioCtx = new AudioCtx();
      const ctx = state.audioCtx;
      if (ctx.state === "suspended") ctx.resume().catch(() => {});

      const now = ctx.currentTime;
      const notes = [880, 1174.66];
      notes.forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, now + idx * 0.14);
        gain.gain.setValueAtTime(0.001, now + idx * 0.14);
        gain.gain.exponentialRampToValueAtTime(0.11, now + idx * 0.14 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.14 + 0.45);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + idx * 0.14);
        osc.stop(now + idx * 0.14 + 0.48);
      });
    } catch {
      // Audio blocked by browser policy
    }
  }

  function updateNotifyUi() {
    const btn = $("notify-perm-btn");
    const label = $("notify-perm-label");
    if (!("Notification" in window)) {
      btn.disabled = true;
      label.textContent = "Unsupported";
      return;
    }
    const perm = Notification.permission;
    btn.classList.toggle("is-active", perm === "granted");
    if (perm === "granted") {
      label.textContent = "Alerts On";
      btn.disabled = false;
    } else if (perm === "denied") {
      label.textContent = "Blocked";
      btn.disabled = true;
    } else {
      label.textContent = "Notify";
      btn.disabled = false;
    }
  }

  function updateChimeUi() {
    const btn = $("chime-toggle-btn");
    const label = $("chime-toggle-label");
    btn.setAttribute("aria-pressed", String(state.chimeEnabled));
    label.textContent = state.chimeEnabled ? "Chime On" : "Chime Off";
  }

  function updateLivePauseUi() {
    const btn = $("live-pause-btn");
    const label = $("live-pause-label");
    const note = $("footer-poll-note");
    if (!btn || !label) return;
    btn.setAttribute("aria-pressed", String(state.livePaused));
    label.textContent = state.livePaused ? "Resume" : "Pause";
    if (note) {
      note.textContent = state.livePaused
        ? "Auto-refresh paused"
        : "Auto-refreshes every 10s while visible";
    }
  }

  function checkAndTriggerAlert(currency) {
    const cfg = getAlertConfig(currency);
    const target = Number(cfg.target);
    if (!cfg.enabled || !Number.isFinite(target) || target <= 0) return;

    const effective = getEffectiveSellForAlert(currency);
    if (effective === null) return;

    const cooldownKey = `${state.bank}:${currency}:${cfg.basis}:${target}`;
    const lastFired = Number(state.cooldowns[cooldownKey] || 0);
    const now = Date.now();

    if (effective <= target) {
      if (now - lastFired >= ALERT_COOLDOWN_MS) {
        state.cooldowns[cooldownKey] = now;
        lsSet(STORAGE_KEYS.cooldowns, state.cooldowns);

        if (state.chimeEnabled) playChime();
        if ("Notification" in window && Notification.permission === "granted") {
          const basisLabel = cfg.basis === "est_sell"
            ? getBankMeta(state.bank).offsetLabel
            : `${getBankMeta(state.bank).shortName} ${getBankMeta(state.bank).primaryTierLabel} Sell`;
          try {
            new Notification(`TARGET HIT: ${currency} @ ${formatIdrRate(effective)}`, {
              body: `${basisLabel} dropped to or below your target of ${formatIdrRate(target)} IDR.`,
              tag: `kurs-alert-${state.bank}-${currency}`,
            });
          } catch {
            // ignore notification errors on restricted contexts
          }
        }
      }
    } else if (lastFired > 0 && effective > target) {
      delete state.cooldowns[cooldownKey];
      lsSet(STORAGE_KEYS.cooldowns, state.cooldowns);
    }
  }

  // Error banner
  function showError(msg) {
    $("error-banner-text").textContent = msg;
    $("error-banner").classList.remove("hidden");
  }

  function hideError() {
    $("error-banner").classList.add("hidden");
  }

  // Freshness pill
  function renderFreshness(errorMsg = null) {
    const pill = $("freshness-pill");
    const label = $("freshness-label");
    pill.classList.remove("status-loading", "status-fresh", "status-paused", "status-stale", "status-error");

    if (errorMsg) {
      pill.classList.add("status-error");
      label.textContent = "Degraded";
      return;
    }

    if (state.livePaused) {
      pill.classList.add("status-paused");
      label.textContent = "Paused";
      return;
    }

    const bankHealth = state.healthStatus?.banks?.[state.bank];
    if (bankHealth && bankHealth.health && bankHealth.health !== "healthy" && bankHealth.health !== "unknown") {
      pill.classList.add("status-error");
      label.textContent = bankHealth.health === "failing" ? "Failing" : "Degraded";
      return;
    }

    if (state.meta?.stale || bankHealth?.stale) {
      pill.classList.add("status-stale");
      label.textContent = "Stale";
      return;
    }

    if (state.ratesByCurrency.size > 0) {
      const poller = state.healthStatus?.pollers?.[state.bank];
      const intervalSec = poller?.intervalMs ? Math.round(poller.intervalMs / 1000) : null;
      const modeTag = poller?.marketHours === false ? "Off-Hours" : "Live";
      const cadence = intervalSec
        ? intervalSec >= 60
          ? `${Math.round(intervalSec / 60)}m`
          : `${intervalSec}s`
        : "10s";
      pill.classList.add("status-fresh");
      label.textContent = `${modeTag} · ${cadence}`;
      return;
    }

    pill.classList.add("status-loading");
    label.textContent = "Connecting…";
  }

  // Data loading + rate tick diff
  function ingestRatesArray(rows) {
    const primaryTier = getBankMeta(state.bank).primaryTier;
    const prev = state.ratesByCurrency;
    const newDeltas = new Map();
    const map = new Map();

    for (const row of rows) {
      const code = String(row.currency || "").toUpperCase();
      if (!code) continue;
      if (!map.has(code)) {
        map.set(code, {
          currency: code,
          e_rate: { buy: null, sell: null },
          tt_counter: { buy: null, sell: null },
          bank_notes: { buy: null, sell: null },
          source_updated_at: row.source_updated_at || null,
          fetched_at: row.fetched_at || null,
        });
      }
      const entry = map.get(code);
      if (row.rate_type && entry[row.rate_type]) {
        entry[row.rate_type] = {
          buy: row.buy === null || row.buy === undefined ? null : Number(row.buy),
          sell: row.sell === null || row.sell === undefined ? null : Number(row.sell),
        };
      }
      if (row.rate_type === primaryTier && row.source_updated_at) {
        entry.source_updated_at = row.source_updated_at;
      }
      if (row.fetched_at && (!entry.fetched_at || row.fetched_at > entry.fetched_at)) {
        entry.fetched_at = row.fetched_at;
      }
    }

    // Track directional changes since last poll (only when staying on same bank)
    if (prev.size > 0) {
      for (const [code, curr] of map.entries()) {
        const old = prev.get(code);
        const oldSell = old?.[primaryTier]?.sell ?? null;
        const currSell = curr?.[primaryTier]?.sell ?? null;
        if (oldSell !== null && currSell !== null && Math.abs(currSell - oldSell) >= 0.0001) {
          const delta = Math.round((currSell - oldSell) * 100) / 100;
          newDeltas.set(code, { sellDelta: delta, dir: delta > 0 ? "up" : "down" });
        }
      }
    }

    state.prevRatesByCurrency = prev;
    state.ratesByCurrency = map;
    state.tickDeltas = newDeltas;
  }

  async function fetchRatesAndHealth() {
    if (state.isLoading) return;
    state.isLoading = true;
    const refreshBtn = $("refresh-btn");
    refreshBtn.classList.add("is-spinning");
    refreshBtn.disabled = true;

    try {
      const [ratesRes, healthRes, banksRes] = await Promise.all([
        fetch(`/v1/rates?bank=${encodeURIComponent(state.bank)}`, { cache: "no-store" }),
        fetch("/health", { cache: "no-store" }).catch(() => null),
        fetch("/v1/banks", { cache: "no-store" }).catch(() => null),
      ]);

      if (banksRes && banksRes.ok) {
        try {
          const banksJson = await banksRes.json();
          if (banksJson.ok && Array.isArray(banksJson.data)) {
            state.banks = banksJson.data;
          }
        } catch {
          // ignore banks JSON parse error
        }
      }

      if (!ratesRes.ok) {
        throw new Error(`HTTP ${ratesRes.status} from /v1/rates`);
      }

      const ratesJson = await ratesRes.json();
      if (!ratesJson.ok || !Array.isArray(ratesJson.data)) {
        throw new Error(ratesJson.error?.message || "Invalid rates response");
      }

      ingestRatesArray(ratesJson.data);
      state.meta = ratesJson.meta || null;
      state.lastFetchAt = Date.now();

      if (healthRes && healthRes.ok) {
        try {
          state.healthStatus = await healthRes.json();
        } catch {
          // ignore health JSON parse failure
        }
      }

      // Ensure pinned currency exists (mapping aliases when needed)
      if (!state.ratesByCurrency.has(state.pinned)) {
        const mapped = getBankMeta(state.bank).aliasTo[state.pinned];
        if (mapped && state.ratesByCurrency.has(mapped)) {
          state.pinned = mapped;
        } else if (state.ratesByCurrency.has(DEFAULT_CURRENCY)) {
          state.pinned = DEFAULT_CURRENCY;
        } else if (state.ratesByCurrency.has("CNY")) {
          state.pinned = "CNY";
        } else {
          const first = state.ratesByCurrency.keys().next().value;
          if (first) state.pinned = first;
        }
      }

      // Update header time & disclaimer
      const fetchedTime = state.meta?.fetched_at || state.meta?.source_updated_at;
      const sourceTime = state.meta?.source_updated_at;
      const updatedEl = $("last-updated-wib");
      updatedEl.textContent = formatWib(fetchedTime, true);
      if (sourceTime) {
        updatedEl.title = `${getBankMeta(state.bank).shortName} updated: ${formatWib(sourceTime)}`;
      }
      if (state.meta?.disclaimer) {
        $("footer-disclaimer").textContent =
          state.meta.disclaimer + " Local target alerts run in this browser tab.";
      }

      hideError();
      renderBankStrip();
      renderFreshness();
      populateConverterSelects();
      renderQuickStrip();
      renderHero();
      renderBoard();
      renderConverter();

      // Check local target alerts across loaded currencies
      for (const cur of Object.keys(state.alertsByCurrency)) {
        if (state.ratesByCurrency.has(cur)) {
          checkAndTriggerAlert(cur);
        }
      }

      await Promise.all([
        fetchHistory(state.pinned, state.chartRange),
        fetchComparison(state.pinned),
      ]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error";
      renderFreshness(msg);
      if (state.ratesByCurrency.size === 0) {
        $("board-tbody").innerHTML =
          `<tr><td colspan="7" class="table-empty">Failed to load rates (${escapeHtml(msg)}). Click Refresh to retry.</td></tr>`;
      }
      showError(`Refresh failed (${msg}). Showing last known data.`);
    } finally {
      state.isLoading = false;
      refreshBtn.classList.remove("is-spinning");
      refreshBtn.disabled = false;
    }
  }

  async function fetchHistory(currency, range) {
    const meta = getBankMeta(state.bank);
    $("chart-tier-label").textContent = `${meta.primaryTierLabel} Sell`;
    $("chart-currency-label").textContent = currency;
    $("chart-empty-sub").textContent = `We record changes whenever ${meta.shortName} updates published rates.`;

    const skel = $("chart-skeleton");
    if (state.historyPoints.length === 0 && skel) {
      skel.classList.remove("hidden");
    }
    state.historyLoading = true;
    try {
      const res = await fetch(
        `/v1/rates/${encodeURIComponent(state.bank)}/${encodeURIComponent(currency)}/history?type=${encodeURIComponent(meta.primaryTier)}&range=${encodeURIComponent(range)}&limit=500`,
        { cache: "no-store" }
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (!json.ok || !json.data) throw new Error("Invalid history response");
      state.historyPoints = Array.isArray(json.data.points) ? json.data.points : [];
    } catch {
      state.historyPoints = [];
    } finally {
      state.historyLoading = false;
      if (skel) skel.classList.add("hidden");
    }
    renderChart();
  }

  async function fetchComparison(currency) {
    $("compare-currency-label").textContent = currency;
    try {
      const res = await fetch(
        `/v1/compare/${encodeURIComponent(currency)}?type=best`,
        { cache: "no-store" }
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      state.compareData = json.ok ? json.data : null;
    } catch {
      state.compareData = null;
    }
    renderComparison();
    renderHeroBestBankCallout();
  }

  function renderBankStrip() {
    const container = $("bank-selector-pills");
    if (!container) return;
    const banks =
      state.banks.length > 0
        ? state.banks
        : [
            { code: "bca", name: "Bank Central Asia", health: "unknown", currencies: [] },
            { code: "cimb", name: "Bank CIMB Niaga", health: "unknown", currencies: [] },
            { code: "ocbc", name: "Bank OCBC Indonesia", health: "unknown", currencies: [] },
          ];
    container.innerHTML = banks
      .map((b) => {
        const meta = getBankMeta(b.code);
        const active = b.code === state.bank ? "active" : "";
        const h = state.healthStatus?.banks?.[b.code]?.health || b.health || "unknown";
        const dotCls = ["healthy", "degraded", "failing"].includes(h) ? h : "unknown";
        const count = Array.isArray(b.currencies) && b.currencies.length > 0
          ? `<span class="bank-pill-count">${b.currencies.length}</span>`
          : "";
        return `<button type="button" class="bank-pill ${active}" aria-pressed="${b.code === state.bank}" data-bank="${escapeHtml(b.code)}"><span class="bank-health-dot ${dotCls}" title="Status: ${escapeHtml(h)}"></span>${escapeHtml(meta.shortName)}${count}</button>`;
      })
      .join("");
  }

  function renderHeroBestBankCallout() {
    const btn = $("hero-best-bank-pill");
    const txt = $("hero-best-bank-text");
    if (!btn || !txt) return;

    const data = state.compareData;
    const entry = state.ratesByCurrency.get(state.pinned);
    const currentTier = getBankMeta(state.bank).primaryTier;
    const currentSell = entry?.[currentTier]?.sell ?? null;

    if (
      !data ||
      !data.best_sell ||
      data.best_sell.bank_code === state.bank ||
      currentSell === null ||
      data.best_sell.value >= currentSell
    ) {
      btn.classList.add("hidden");
      btn.removeAttribute("data-target-bank");
      return;
    }

    const diff = currentSell - data.best_sell.value;
    const bestMeta = getBankMeta(data.best_sell.bank_code);
    txt.textContent = `Cheapest at ${bestMeta.shortName}: ${formatIdrRate(data.best_sell.value)} (−${formatIdrRate(diff)} IDR)`;
    btn.setAttribute("data-target-bank", data.best_sell.bank_code);
    btn.classList.remove("hidden");
  }

  function renderComparison() {
    const tbody = $("compare-tbody");
    const savingsEl = $("compare-savings-pill");
    if (!tbody) return;
    const data = state.compareData;
    if (!data || !Array.isArray(data.rates) || data.rates.length === 0) {
      tbody.innerHTML = `<tr><td colspan="8" class="table-empty">No cross-bank quotes available for ${escapeHtml(state.pinned)}.</td></tr>`;
      savingsEl.classList.add("hidden");
      return;
    }

    if (data.sell_spread_across_banks !== null && data.sell_spread_across_banks > 0) {
      savingsEl.textContent = `Save up to ${formatIdrRate(data.sell_spread_across_banks)} IDR/unit`;
      savingsEl.classList.remove("hidden");
    } else {
      savingsEl.classList.add("hidden");
    }

    const sells = data.rates.map((r) => r.sell).filter((v) => v !== null && Number.isFinite(v));
    const minSell = sells.length ? Math.min(...sells) : 0;
    const maxSell = sells.length ? Math.max(...sells) : 0;
    const range = maxSell - minSell;

    const bestSellBank = data.best_sell?.bank_code ?? null;
    const bestBuyBank = data.best_buy?.bank_code ?? null;
    const checkSvg = `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`;

    tbody.innerHTML = data.rates
      .map((row) => {
        const isCurrent = row.bank_code === state.bank;
        const isBestSell = row.bank_code === bestSellBank && data.rates.length > 1;
        const isBestBuy = row.bank_code === bestBuyBank && data.rates.length > 1;
        const sellBadge = isBestSell ? `<span class="badge-best-sell">${checkSvg}Best Sell</span>` : "";
        const buyBadge = isBestBuy ? `<span class="badge-best-buy">Best Buy</span>` : "";
        let barPct = 100;
        if (row.sell !== null && range > 0) {
          barPct = 28 + Math.round(((row.sell - minSell) / range) * 72);
        } else if (row.sell !== null && sells.length === 1) {
          barPct = 50;
        }
        return `
          <tr class="${isCurrent ? "is-active-bank" : ""}" data-compare-bank="${escapeHtml(row.bank_code)}" tabindex="0" aria-label="Switch to ${escapeHtml(getBankMeta(row.bank_code).shortName)}">
            <td>
              <div class="compare-bank-cell">
                <span class="compare-bank-name">${escapeHtml(getBankMeta(row.bank_code).shortName)}</span>
                <span class="compare-bank-code">${escapeHtml(row.bank_code)}</span>
              </div>
            </td>
            <td class="mono"><strong>${escapeHtml(row.currency)}</strong></td>
            <td><span class="compare-tier-label">${escapeHtml(getTierLabel(row.rate_type))}</span></td>
            <td class="col-num">${escapeHtml(formatIdrRate(row.buy))}${buyBadge}</td>
            <td class="col-num"><strong>${escapeHtml(formatIdrRate(row.sell))}</strong>${sellBadge}</td>
            <td class="col-bar hide-md">
              <div class="compare-bar-track" title="Relative sell rate">
                <div class="compare-bar-fill ${isBestSell ? "is-best" : ""}" style="width:${barPct}%"></div>
              </div>
            </td>
            <td class="col-num hide-sm">${escapeHtml(formatIdrRate(row.spread))}</td>
            <td class="col-time hide-md">${escapeHtml(formatWib(row.source_updated_at || row.fetched_at))}</td>
          </tr>
        `;
      })
      .join("");
  }

  function switchBank(bankCode) {
    const next = String(bankCode || "bca").toLowerCase();
    if (next === state.bank) return;
    const targetMeta = getBankMeta(next);
    state.bank = next;
    state.ratesByCurrency = new Map();
    state.prevRatesByCurrency = new Map();
    state.tickDeltas = new Map();
    state.historyPoints = [];
    state.chartFocusIdx = -1;
    lsSet(STORAGE_KEYS.bank, next);

    const mapped = targetMeta.aliasTo[state.pinned];
    if (mapped) {
      state.pinned = mapped;
      lsSet(STORAGE_KEYS.pinned, mapped);
    }

    state.convTier = targetMeta.primaryTier;
    const convTierEl = $("conv-tier");
    if (convTierEl) convTierEl.value = targetMeta.primaryTier;

    showToast(`Switched to ${targetMeta.shortName}`);
    renderBankStrip();
    fetchRatesAndHealth();
  }

  // Rendering
  function renderQuickStrip() {
    const container = $("quick-currency-pills");
    const extraAliases = state.ratesByCurrency.has("CNY") && !QUICK_CURRENCIES.includes("CNY") ? ["CNY"] : [];
    const available = [...QUICK_CURRENCIES, ...extraAliases].filter((c) => state.ratesByCurrency.has(c));
    if (!available.includes(state.pinned) && state.ratesByCurrency.has(state.pinned)) {
      available.unshift(state.pinned);
    }

    container.innerHTML = available
      .map((code) => {
        const active = code === state.pinned ? "active" : "";
        const hit = isTargetHit(code) ? '<span class="hit-dot" title="Target hit"></span>' : "";
        return `<button type="button" class="quick-pill ${active}" aria-pressed="${code === state.pinned}" data-currency="${escapeHtml(code)}">${escapeHtml(code)}${hit}</button>`;
      })
      .join("");
  }

  function renderHero() {
    const entry = state.ratesByCurrency.get(state.pinned);
    const bankMeta = getBankMeta(state.bank);
    const primaryTier = bankMeta.primaryTier;
    const effectiveOffset = getEffectiveOffset();
    const name = CURRENCY_NAMES[state.pinned] || state.pinned;

    $("hero-flag").textContent = state.pinned;
    $("hero-currency-heading").textContent = state.pinned;
    $("hero-currency-name").textContent = name;
    $("hero-bank-caption").textContent = `${bankMeta.shortName} ${bankMeta.primaryTierLabel} · Personal Buy Price Tracker`;
    $("hero-primary-label").innerHTML = `${escapeHtml(bankMeta.offsetLabel)} <span class="label-hint">(Your Buy)</span>`;
    $("hero-sell-label").innerHTML = `${escapeHtml(bankMeta.shortName)} ${escapeHtml(bankMeta.primaryTierLabel)} Sell <span class="label-hint">(Website)</span>`;
    $("hero-buy-label").innerHTML = `${escapeHtml(bankMeta.shortName)} ${escapeHtml(bankMeta.primaryTierLabel)} Buy <span class="label-hint">(Bank Buys)</span>`;
    $("hero-offset-sub").innerHTML = bankMeta.hasAppOffset
      ? `Website + <strong id="hero-offset-display" class="mono">${state.offsetIdr > 0 ? `+${state.offsetIdr}` : String(state.offsetIdr)}</strong> IDR`
      : `Direct ${escapeHtml(bankMeta.primaryTierLabel)} quote (no app offset)`;
    $("offset-label-text").textContent = bankMeta.hasAppOffset
      ? "myBCA Est. Offset"
      : `${bankMeta.shortName} Offset`;
    const alertBasisEl = $("alert-basis");
    if (alertBasisEl && alertBasisEl.options.length >= 2) {
      alertBasisEl.options[0].textContent = bankMeta.hasAppOffset
        ? "Est. myBCA Sell"
        : bankMeta.offsetLabel;
      alertBasisEl.options[1].textContent = `${bankMeta.shortName} ${bankMeta.primaryTierLabel} Sell`;
    }
    $("board-bank-title").textContent = bankMeta.shortName;
    $("converter-bank-sub").textContent = `Instant calculation from loaded ${bankMeta.shortName} rates`;
    $("offset-group").classList.toggle("is-muted", !bankMeta.hasAppOffset);

    const cfg = getAlertConfig(state.pinned);
    $("offset-input").value = String(state.offsetIdr);
    $("alert-enabled").checked = cfg.enabled;
    $("alert-target").value = cfg.target === "" ? "" : String(cfg.target);
    $("alert-basis").value = cfg.basis;

    const tickEl = $("hero-tick-badge");
    const tick = state.tickDeltas.get(state.pinned);
    if (tick) {
      tickEl.classList.remove("hidden", "is-up", "is-down");
      tickEl.classList.add(tick.dir === "up" ? "is-up" : "is-down");
      tickEl.textContent = `${tick.dir === "up" ? "▲ +" : "▼ "}${formatIdrRate(tick.sellDelta)}`;
    } else {
      tickEl.classList.add("hidden");
    }

    const heroCard = $("hero-card");
    const hitBadge = $("target-hit-badge");
    const deltaEl = $("hero-target-delta");

    if (!entry) {
      $("hero-est-sell").textContent = "—";
      $("hero-erate-sell").textContent = "—";
      $("hero-erate-buy").textContent = "—";
      $("hero-spread").textContent = "—";
      $("hero-tt-sell").textContent = "—";
      $("hero-bn-sell").textContent = "—";
      $("hero-source-time").textContent = "Source: —";
      heroCard.classList.remove("target-hit");
      hitBadge.classList.add("hidden");
      deltaEl.classList.add("hidden");
      return;
    }

    const eBuy = entry[primaryTier]?.buy ?? null;
    const eSell = entry[primaryTier]?.sell ?? null;
    const estSell = eSell !== null ? eSell + effectiveOffset : null;
    const spread = eBuy !== null && eSell !== null ? eSell - eBuy : null;
    const spreadPct = spread !== null && eBuy > 0 ? (spread / eBuy) * 100 : null;

    $("hero-est-sell").textContent = estSell !== null ? formatIdrRate(estSell) : "—";
    $("hero-erate-sell").textContent = eSell !== null ? formatIdrRate(eSell) : "—";
    $("hero-erate-buy").textContent = eBuy !== null ? formatIdrRate(eBuy) : "—";
    $("hero-spread").textContent =
      spread !== null
        ? `${formatIdrRate(spread)} (${spreadPct !== null ? spreadPct.toFixed(2) : "—"}%)`
        : "—";
    $("hero-tt-sell").textContent = formatIdrRate(entry.tt_counter.sell);
    $("hero-bn-sell").textContent = formatIdrRate(entry.bank_notes.sell);
    $("hero-source-time").textContent = `Source: ${formatWib(entry.source_updated_at || entry.fetched_at)}`;

    const targetNum = Number(cfg.target);
    const effective = getEffectiveSellForAlert(state.pinned);
    const hasValidTarget = cfg.enabled && Number.isFinite(targetNum) && targetNum > 0 && effective !== null;

    if (hasValidTarget) {
      const diff = effective - targetNum;
      deltaEl.classList.remove("hidden", "delta-hit", "delta-above");
      if (diff <= 0) {
        heroCard.classList.add("target-hit");
        hitBadge.classList.remove("hidden");
        deltaEl.classList.add("delta-hit");
        deltaEl.textContent = `${diff === 0 ? "At" : formatIdrRate(Math.abs(diff)) + " below"} target`;
      } else {
        heroCard.classList.remove("target-hit");
        hitBadge.classList.add("hidden");
        deltaEl.classList.add("delta-above");
        deltaEl.textContent = `+${formatIdrRate(diff)} above target`;
      }
    } else {
      heroCard.classList.remove("target-hit");
      hitBadge.classList.add("hidden");
      deltaEl.classList.add("hidden");
    }

    renderHeroBestBankCallout();
  }

  // Inline SVG History Chart with optional Buy overlay + keyboard navigation
  function renderChart() {
    const container = $("chart-container");
    const emptyEl = $("chart-empty");
    const tooltip = $("chart-tooltip");
    const statsEl = $("chart-stats");
    const legendBuy = $("legend-buy");

    const oldSvg = container.querySelector("svg.chart-svg");
    if (oldSvg) oldSvg.remove();
    tooltip.classList.add("hidden");
    if (legendBuy) legendBuy.classList.toggle("hidden", !state.chartShowBuy);

    const points = state.historyPoints.filter(
      (p) => p && p.sell !== null && p.sell !== undefined && Number.isFinite(Number(p.sell))
    );

    if (points.length === 0) {
      emptyEl.classList.remove("hidden", "is-inline-note");
      statsEl.textContent = state.historyLoading
        ? "Loading history…"
        : `No ${getBankMeta(state.bank).shortName} snapshots recorded for ${state.chartRange} yet`;
      return;
    }

    const numeric = points.map((p) => ({
      sell: Number(p.sell),
      buy: p.buy !== null && p.buy !== undefined && Number.isFinite(Number(p.buy)) ? Number(p.buy) : null,
      time: p.source_updated_at || p.recorded_at,
    }));

    const firstVal = numeric[0].sell;
    const lastVal = numeric[numeric.length - 1].sell;
    const sells = numeric.map((p) => p.sell);
    let minVal = Math.min(...sells);
    let maxVal = Math.max(...sells);

    if (state.chartShowBuy) {
      const buys = numeric.map((p) => p.buy).filter((v) => v !== null);
      if (buys.length > 0) {
        minVal = Math.min(minVal, ...buys);
        maxVal = Math.max(maxVal, ...buys);
      }
    }

    const delta = lastVal - firstVal;
    const sign = delta > 0 ? "+" : "";

    if (numeric.length === 1) {
      emptyEl.classList.remove("hidden");
      emptyEl.classList.add("is-inline-note");
      statsEl.textContent = `1 snapshot · Latest Sell: ${formatIdrRate(lastVal)} IDR`;
    } else {
      emptyEl.classList.add("hidden");
      emptyEl.classList.remove("is-inline-note");
      statsEl.textContent =
        `${numeric.length} snapshots · Low ${formatIdrRate(minVal)} · High ${formatIdrRate(maxVal)} · Change ${sign}${formatIdrRate(delta)}`;
    }

    // Target line mapped onto primary sell axis
    const cfg = getAlertConfig(state.pinned);
    const targetRaw = Number(cfg.target);
    let targetPlotYVal = null;
    let targetLabel = "";
    if (cfg.enabled && Number.isFinite(targetRaw) && targetRaw > 0) {
      if (cfg.basis === "est_sell") {
        targetPlotYVal = targetRaw - getEffectiveOffset();
        targetLabel = `Target eq. ${formatIdrRate(targetPlotYVal)}`;
      } else {
        targetPlotYVal = targetRaw;
        targetLabel = `Target ${formatIdrRate(targetPlotYVal)}`;
      }
      const rangeSpan = Math.max(maxVal - minVal, lastVal * 0.005);
      if (Math.abs(targetPlotYVal - lastVal) <= rangeSpan * 8) {
        minVal = Math.min(minVal, targetPlotYVal);
        maxVal = Math.max(maxVal, targetPlotYVal);
      }
    }

    const padSpan = maxVal === minVal ? Math.max(lastVal * 0.002, 2) : (maxVal - minVal) * 0.14;
    const yMin = minVal - padSpan;
    const yMax = maxVal + padSpan;

    const width = Math.max((container.clientWidth || 640) - 12, 280);
    const height = 260;
    const padL = 62;
    const padR = 16;
    const padT = 18;
    const padB = 28;
    const innerW = width - padL - padR;
    const innerH = height - padT - padB;

    const xForIdx = (i) =>
      numeric.length === 1 ? padL + innerW / 2 : padL + (i / (numeric.length - 1)) * innerW;
    const yForVal = (v) => padT + ((yMax - v) / (yMax - yMin)) * innerH;

    // Subtle horizontal grid lines
    const ticks = 4;
    let gridSvg = "";
    for (let t = 0; t <= ticks; t++) {
      const val = yMin + ((yMax - yMin) * t) / ticks;
      const y = yForVal(val);
      gridSvg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${width - padR}" y2="${y.toFixed(1)}" stroke="var(--chart-grid)" stroke-width="1" />`;
      gridSvg += `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--text-muted)" font-family="var(--font-mono)" font-size="10.5">${escapeHtml(formatIdrRate(val, val >= 1000 ? 0 : 1))}</text>`;
    }

    // X-axis labels
    let xLabelsSvg = "";
    const labelCount = Math.min(numeric.length, 4);
    for (let l = 0; l < labelCount; l++) {
      const idx =
        labelCount === 1 ? 0 : Math.round((l / (labelCount - 1)) * (numeric.length - 1));
      const x = xForIdx(idx);
      const anchor = l === 0 ? "start" : l === labelCount - 1 ? "end" : "middle";
      xLabelsSvg += `<text x="${x.toFixed(1)}" y="${height - 8}" text-anchor="${labelCount === 1 ? "middle" : anchor}" fill="var(--text-muted)" font-family="var(--font-mono)" font-size="10.5">${escapeHtml(formatWibAxis(numeric[idx].time, state.chartRange))}</text>`;
    }

    const coords = numeric.map((p, i) => ({ x: xForIdx(i), y: yForVal(p.sell), yBuy: p.buy !== null ? yForVal(p.buy) : null, data: p }));
    let linePath = "";
    let areaPath = "";
    let buyPath = "";
    if (coords.length > 1) {
      linePath = coords.map((c, i) => `${i === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
      areaPath = `${linePath} L${coords[coords.length - 1].x.toFixed(1)},${(padT + innerH).toFixed(1)} L${coords[0].x.toFixed(1)},${(padT + innerH).toFixed(1)} Z`;
      if (state.chartShowBuy) {
        const validBuy = coords.filter((c) => c.yBuy !== null);
        if (validBuy.length > 1) {
          buyPath = validBuy.map((c, i) => `${i === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.yBuy.toFixed(1)}`).join(" ");
        }
      }
    }

    let targetSvg = "";
    if (targetPlotYVal !== null && targetPlotYVal >= yMin && targetPlotYVal <= yMax) {
      const ty = yForVal(targetPlotYVal);
      targetSvg = `
        <line x1="${padL}" y1="${ty.toFixed(1)}" x2="${width - padR}" y2="${ty.toFixed(1)}" stroke="var(--amber)" stroke-width="1.5" stroke-dasharray="5 4" />
        <rect x="${width - padR - 122}" y="${Math.max(ty - 19, 2).toFixed(1)}" width="122" height="17" rx="4" fill="var(--amber)" />
        <text x="${width - padR - 61}" y="${Math.max(ty - 7, 14).toFixed(1)}" text-anchor="middle" fill="#0f172a" font-family="var(--font-mono)" font-size="9.5" font-weight="700">${escapeHtml(targetLabel)}</text>
      `;
    }

    const lastPt = coords[coords.length - 1];
    const dotsSvg =
      coords.length <= 24
        ? coords
            .map(
              (c, i) =>
                `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="${i === coords.length - 1 ? 4 : 2.2}" fill="var(--accent)" stroke="var(--surface)" stroke-width="1.4" />`
            )
            .join("")
        : `<circle cx="${lastPt.x.toFixed(1)}" cy="${lastPt.y.toFixed(1)}" r="4" fill="var(--accent)" stroke="var(--surface)" stroke-width="1.5" />`;

    const svgNs = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNs, "svg");
    svg.setAttribute("class", "chart-svg");
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", `${getBankMeta(state.bank).shortName} ${state.pinned} history chart for ${state.chartRange}. Low ${formatIdrRate(minVal)}, high ${formatIdrRate(maxVal)}, latest ${formatIdrRate(lastVal)}.`);

    svg.innerHTML = `
      <defs>
        <linearGradient id="chartGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="var(--chart-area-top)" />
          <stop offset="100%" stop-color="var(--chart-area-bottom)" />
        </linearGradient>
      </defs>
      ${gridSvg}
      ${areaPath ? `<path d="${areaPath}" fill="url(#chartGrad)" />` : ""}
      ${targetSvg}
      ${buyPath ? `<path d="${buyPath}" fill="none" stroke="var(--sky)" stroke-width="1.6" stroke-dasharray="4 3" stroke-linejoin="round" />` : ""}
      ${linePath ? `<path d="${linePath}" fill="none" stroke="var(--accent)" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" />` : ""}
      ${dotsSvg}
      <line id="chart-crosshair" x1="0" y1="${padT}" x2="0" y2="${padT + innerH}" stroke="var(--text-muted)" stroke-width="1" stroke-dasharray="3 3" visibility="hidden" />
      <circle id="chart-hover-dot" cx="0" cy="0" r="5" fill="var(--accent)" stroke="var(--surface)" stroke-width="2" visibility="hidden" />
      ${xLabelsSvg}
      <rect id="chart-hitbox" x="${padL}" y="${padT}" width="${innerW}" height="${innerH}" fill="transparent" />
    `;

    container.insertBefore(svg, emptyEl);

    const hitbox = svg.querySelector("#chart-hitbox");
    const crosshair = svg.querySelector("#chart-crosshair");
    const hoverDot = svg.querySelector("#chart-hover-dot");

    function showPointTooltip(idx) {
      const nearest = coords[idx];
      if (!nearest) return;
      state.chartFocusIdx = idx;
      const rect = svg.getBoundingClientRect();

      crosshair.setAttribute("x1", nearest.x.toFixed(1));
      crosshair.setAttribute("x2", nearest.x.toFixed(1));
      crosshair.setAttribute("visibility", "visible");
      hoverDot.setAttribute("cx", nearest.x.toFixed(1));
      hoverDot.setAttribute("cy", nearest.y.toFixed(1));
      hoverDot.setAttribute("visibility", "visible");

      const estSell = nearest.data.sell + getEffectiveOffset();
      const bankMeta = getBankMeta(state.bank);
      tooltip.innerHTML = `
        <div class="tooltip-time">${escapeHtml(formatWib(nearest.data.time))}</div>
        <div class="tooltip-row"><span>${escapeHtml(bankMeta.offsetLabel)}</span><strong class="accent">${escapeHtml(formatIdrRate(estSell))}</strong></div>
        <div class="tooltip-row"><span>${escapeHtml(bankMeta.primaryTierLabel)} Sell</span><strong>${escapeHtml(formatIdrRate(nearest.data.sell))}</strong></div>
        <div class="tooltip-row"><span>${escapeHtml(bankMeta.primaryTierLabel)} Buy</span><strong class="sky">${escapeHtml(formatIdrRate(nearest.data.buy))}</strong></div>
      `;
      tooltip.classList.remove("hidden");

      const ttW = tooltip.offsetWidth || 186;
      const pxX = (nearest.x / width) * rect.width + 6;
      const pxY = (nearest.y / height) * rect.height + 6;
      const left = pxX + 14 + ttW > rect.width ? Math.max(8, pxX - ttW - 14) : pxX + 14;
      const top = Math.max(8, Math.min(rect.height - 96, pxY - 40));
      tooltip.style.left = `${left}px`;
      tooltip.style.top = `${top}px`;
    }

    function handlePointer(clientX) {
      const rect = svg.getBoundingClientRect();
      const relX = ((clientX - rect.left) / rect.width) * width;
      let nearestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < coords.length; i++) {
        const d = Math.abs(coords[i].x - relX);
        if (d < bestDist) {
          bestDist = d;
          nearestIdx = i;
        }
      }
      showPointTooltip(nearestIdx);
    }

    function hidePointer() {
      crosshair.setAttribute("visibility", "hidden");
      hoverDot.setAttribute("visibility", "hidden");
      tooltip.classList.add("hidden");
    }

    hitbox.addEventListener("pointermove", (e) => handlePointer(e.clientX));
    hitbox.addEventListener("pointerleave", hidePointer);
    hitbox.addEventListener("pointerdown", (e) => handlePointer(e.clientX));

    // Store keyboard inspector handler on container
    container._chartInspect = (action) => {
      if (coords.length === 0) return;
      if (action === "hide") {
        hidePointer();
        return;
      }
      if (action === "start") showPointTooltip(0);
      else if (action === "end") showPointTooltip(coords.length - 1);
      else if (action === "prev") {
        const next = state.chartFocusIdx <= 0 ? coords.length - 1 : state.chartFocusIdx - 1;
        showPointTooltip(next);
      } else if (action === "next") {
        const next = state.chartFocusIdx < 0 || state.chartFocusIdx >= coords.length - 1 ? 0 : state.chartFocusIdx + 1;
        showPointTooltip(next);
      }
    };
  }

  // Converter
  function populateConverterSelects() {
    const fromSel = $("conv-from");
    const toSel = $("conv-to");
    const codes = ["IDR", ...Array.from(state.ratesByCurrency.keys()).sort()];

    const buildOpts = (selected) =>
      codes
        .map(
          (code) =>
            `<option value="${escapeHtml(code)}"${code === selected ? " selected" : ""}>${escapeHtml(code)}</option>`
        )
        .join("");

    if (!codes.includes(state.convFrom)) state.convFrom = "IDR";
    if (!codes.includes(state.convTo)) {
      state.convTo = codes.includes(state.pinned) ? state.pinned : codes[1] || "IDR";
    }

    fromSel.innerHTML = buildOpts(state.convFrom);
    toSel.innerHTML = buildOpts(state.convTo);
    renderConverterPresets();
  }

  function renderConverterPresets() {
    const container = $("conv-presets");
    const presets =
      state.convFrom === "IDR"
        ? [
            { label: "1M", val: 1_000_000 },
            { label: "5M", val: 5_000_000 },
            { label: "10M", val: 10_000_000 },
            { label: "50M", val: 50_000_000 },
            { label: "100M", val: 100_000_000 },
          ]
        : [
            { label: "100", val: 100 },
            { label: "1K", val: 1_000 },
            { label: "5K", val: 5_000 },
            { label: "10K", val: 10_000 },
          ];
    container.innerHTML = presets
      .map(
        (p) =>
          `<button type="button" class="preset-chip" data-preset="${p.val}">${escapeHtml(p.label)}</button>`
      )
      .join("");
  }

  function parseLooseAmount(str) {
    const cleaned = String(str || "").replace(/,/g, "").trim();
    const num = Number(cleaned);
    return Number.isFinite(num) && num >= 0 ? num : null;
  }

  function renderConverter() {
    const amount = parseLooseAmount(state.convRawAmount);
    const outEl = $("conv-result");
    const infoEl = $("conv-rate-info");
    const from = state.convFrom;
    const to = state.convTo;
    const tier = state.convTier;

    if (amount === null || amount === 0) {
      outEl.textContent = "—";
      infoEl.textContent = "Enter a valid positive amount";
      return;
    }

    if (from === to) {
      outEl.textContent = `${formatAmount(amount, to)} ${to}`;
      infoEl.textContent = "1 : 1 (same currency)";
      return;
    }

    if (from === "IDR") {
      const entry = state.ratesByCurrency.get(to);
      const sell = entry?.[tier]?.sell ?? null;
      if (sell === null || sell <= 0) {
        outEl.textContent = "—";
        infoEl.textContent = `${to} has no quoted ${getTierLabel(tier)} sell rate`;
        return;
      }
      const applyOffset = tier === "e_rate" && getBankMeta(state.bank).hasAppOffset;
      const rateUsed = applyOffset ? sell + getEffectiveOffset() : sell;
      if (rateUsed <= 0) {
        outEl.textContent = "—";
        infoEl.textContent = "Offset makes effective rate non-positive";
        return;
      }
      const result = amount / rateUsed;
      outEl.textContent = `${formatAmount(result, to)} ${to}`;
      infoEl.textContent = applyOffset
        ? `1 ${to} = ${formatIdrRate(rateUsed)} IDR (Sell ${formatIdrRate(sell)} ${state.offsetIdr >= 0 ? "+" : ""}${state.offsetIdr})`
        : `1 ${to} = ${formatIdrRate(rateUsed)} IDR (${getTierLabel(tier)} sell)`;
      return;
    }

    if (to === "IDR") {
      const entry = state.ratesByCurrency.get(from);
      const buy = entry?.[tier]?.buy ?? null;
      if (buy === null || buy <= 0) {
        outEl.textContent = "—";
        infoEl.textContent = `${from} has no quoted ${getTierLabel(tier)} buy rate`;
        return;
      }
      const result = amount * buy;
      outEl.textContent = `${formatAmount(result, "IDR")} IDR`;
      infoEl.textContent = `1 ${from} = ${formatIdrRate(buy)} IDR (${getTierLabel(tier)} buy)`;
      return;
    }

    // FX -> FX cross via IDR
    const fromEntry = state.ratesByCurrency.get(from);
    const toEntry = state.ratesByCurrency.get(to);
    const fromBuy = fromEntry?.[tier]?.buy ?? null;
    const toSellRaw = toEntry?.[tier]?.sell ?? null;
    if (fromBuy === null || toSellRaw === null || fromBuy <= 0 || toSellRaw <= 0) {
      outEl.textContent = "—";
      infoEl.textContent = `Missing ${getTierLabel(tier)} quote for cross conversion`;
      return;
    }
    const applyOffset = tier === "e_rate" && getBankMeta(state.bank).hasAppOffset;
    const toSell = applyOffset ? toSellRaw + getEffectiveOffset() : toSellRaw;
    if (toSell <= 0) {
      outEl.textContent = "—";
      infoEl.textContent = "Offset makes target rate non-positive";
      return;
    }
    const idrAmount = amount * fromBuy;
    const result = idrAmount / toSell;
    const crossRate = fromBuy / toSell;
    outEl.textContent = `${formatAmount(result, to)} ${to}`;
    infoEl.textContent = `Cross via IDR: 1 ${from} ≈ ${crossRate.toFixed(4)} ${to}`;
  }

  // Board table
  function getSortValue(entry, col) {
    switch (col) {
      case "currency": return entry.currency;
      case "e_rate_buy": return entry.e_rate.buy;
      case "e_rate_sell": return entry.e_rate.sell;
      case "tt_counter_buy": return entry.tt_counter.buy;
      case "tt_counter_sell": return entry.tt_counter.sell;
      case "bank_notes_buy": return entry.bank_notes.buy;
      case "bank_notes_sell": return entry.bank_notes.sell;
      default: return entry.currency;
    }
  }

  function renderBoard() {
    const tbody = $("board-tbody");
    const rawQuery = state.search.trim().toUpperCase();
    const aliasQuery = CURRENCY_ALIASES[rawQuery] || null;

    let rows = Array.from(state.ratesByCurrency.values());
    if (rawQuery) {
      const bankAlias = getBankMeta(state.bank).aliasTo[rawQuery] || aliasQuery;
      rows = rows.filter((entry) => {
        const name = (CURRENCY_NAMES[entry.currency] || "").toUpperCase();
        return (
          entry.currency.includes(rawQuery) ||
          name.includes(rawQuery) ||
          (bankAlias !== null && entry.currency === bankAlias)
        );
      });
    }

    rows.sort((a, b) => {
      const va = getSortValue(a, state.sortCol);
      const vb = getSortValue(b, state.sortCol);
      if (va === null && vb === null) return 0;
      if (va === null) return 1;
      if (vb === null) return -1;
      let cmp = 0;
      if (typeof va === "string") cmp = va.localeCompare(vb);
      else cmp = va - vb;
      return state.sortDir === "asc" ? cmp : -cmp;
    });

    $("board-count").textContent = String(rows.length);

    // Update sort indicators & ARIA sort attributes
    document.querySelectorAll(".rates-table th[data-sort-col]").forEach((th) => {
      const col = th.getAttribute("data-sort-col");
      const active = col === state.sortCol;
      th.setAttribute("aria-sort", active ? (state.sortDir === "asc" ? "ascending" : "descending") : "none");
      const btn = th.querySelector(".sort-btn");
      if (btn) {
        btn.classList.toggle("active", active);
        btn.querySelector(".sort-ind").textContent = active ? (state.sortDir === "asc" ? "▲" : "▼") : "";
      }
    });

    if (rows.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="table-empty">No currencies match "${escapeHtml(state.search)}".</td></tr>`;
      return;
    }

    const fmtCell = (val, extraCls = "") => {
      if (val === null || val === undefined) {
        return `<td class="col-num is-null ${extraCls}">—</td>`;
      }
      return `<td class="col-num ${extraCls}">${escapeHtml(formatIdrRate(val))}</td>`;
    };

    tbody.innerHTML = rows
      .map((entry) => {
        const pinned = entry.currency === state.pinned;
        const hit = isTargetHit(entry.currency);
        const tick = state.tickDeltas.get(entry.currency);
        const flashCls = tick ? (tick.dir === "up" ? "flash-up" : "flash-down") : "";
        const cls = [pinned ? "is-pinned" : "", hit ? "is-target-hit" : "", flashCls].filter(Boolean).join(" ");
        const name = CURRENCY_NAMES[entry.currency] || "";
        const hitPill = hit ? `<span class="cur-hit-pill">HIT</span>` : "";
        return `
          <tr class="${cls}" data-currency="${escapeHtml(entry.currency)}" tabindex="0" aria-label="Pin ${escapeHtml(entry.currency)}">
            <td>
              <div class="cur-cell">
                <span class="cur-code">${escapeHtml(entry.currency)}</span>
                <span class="cur-name">${escapeHtml(name)}</span>
                ${hitPill}
              </div>
            </td>
            ${fmtCell(entry.e_rate.buy)}
            ${fmtCell(entry.e_rate.sell, "col-sell")}
            ${fmtCell(entry.tt_counter.buy, "hide-sm")}
            ${fmtCell(entry.tt_counter.sell, "hide-sm col-sell")}
            ${fmtCell(entry.bank_notes.buy, "hide-md")}
            ${fmtCell(entry.bank_notes.sell, "hide-md col-sell")}
          </tr>
        `;
      })
      .join("");
  }

  function pinCurrency(code) {
    const upper = String(code || "").toUpperCase();
    if (!state.ratesByCurrency.has(upper)) return;
    state.pinned = upper;
    state.chartFocusIdx = -1;
    lsSet(STORAGE_KEYS.pinned, upper);

    if (state.convFrom === "IDR") {
      state.convTo = upper;
    } else {
      state.convFrom = upper;
    }
    populateConverterSelects();
    renderConverter();
    renderQuickStrip();
    renderHero();
    renderBoard();
    fetchHistory(upper, state.chartRange);
    fetchComparison(upper);
  }

  // Event bindings
  function bindEvents() {
    $("theme-toggle").addEventListener("click", () => {
      const next = state.theme === "dark" ? "light" : "dark";
      applyTheme(next);
      showToast(`${next === "dark" ? "Dark" : "Light"} theme enabled`);
    });

    $("refresh-btn").addEventListener("click", () => {
      fetchRatesAndHealth();
    });

    $("live-pause-btn").addEventListener("click", () => {
      state.livePaused = !state.livePaused;
      updateLivePauseUi();
      renderFreshness();
      showToast(state.livePaused ? "Live auto-refresh paused" : "Live auto-refresh resumed");
    });

    $("error-dismiss-btn").addEventListener("click", hideError);

    // Hero best-bank arbitrage quick switch
    $("hero-best-bank-pill").addEventListener("click", (e) => {
      const target = e.currentTarget.getAttribute("data-target-bank");
      if (target) switchBank(target);
    });

    // Bank selector clicks
    const bankStrip = $("bank-selector-pills");
    if (bankStrip) {
      bankStrip.addEventListener("click", (e) => {
        const btn = e.target.closest(".bank-pill");
        if (!btn) return;
        switchBank(btn.getAttribute("data-bank"));
      });
    }

    // Comparison row clicks
    const compareTbody = $("compare-tbody");
    if (compareTbody) {
      compareTbody.addEventListener("click", (e) => {
        const tr = e.target.closest("tr[data-compare-bank]");
        if (!tr) return;
        switchBank(tr.getAttribute("data-compare-bank"));
      });
      compareTbody.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        const tr = e.target.closest("tr[data-compare-bank]");
        if (!tr) return;
        e.preventDefault();
        switchBank(tr.getAttribute("data-compare-bank"));
      });
    }

    // Quick strip clicks
    $("quick-currency-pills").addEventListener("click", (e) => {
      const btn = e.target.closest(".quick-pill");
      if (!btn) return;
      pinCurrency(btn.getAttribute("data-currency"));
    });

    // Offset input & steppers
    const updateOffset = (val) => {
      const clamped = clampNumber(val, -500, 500, DEFAULT_OFFSET);
      state.offsetIdr = Math.round(clamped * 100) / 100;
      lsSet(STORAGE_KEYS.offset, state.offsetIdr);
      renderHero();
      renderChart();
      renderConverter();
      renderBoard();
      renderQuickStrip();
      checkAndTriggerAlert(state.pinned);
    };

    $("offset-input").addEventListener("input", (e) => {
      if (e.target.value === "" || e.target.value === "-") return;
      updateOffset(e.target.value);
    });
    $("offset-input").addEventListener("change", (e) => updateOffset(e.target.value));
    $("offset-dec").addEventListener("click", () => updateOffset(state.offsetIdr - 1));
    $("offset-inc").addEventListener("click", () => updateOffset(state.offsetIdr + 1));

    // Alert controls
    $("alert-enabled").addEventListener("change", (e) => {
      saveAlertConfig(state.pinned, { enabled: e.target.checked });
      renderHero();
      renderChart();
      renderBoard();
      renderQuickStrip();
      showToast(e.target.checked ? `Target alert enabled for ${state.pinned}` : `Target alert paused for ${state.pinned}`);
      if (e.target.checked) checkAndTriggerAlert(state.pinned);
    });

    $("alert-target").addEventListener("input", (e) => {
      saveAlertConfig(state.pinned, { target: e.target.value.trim() });
      renderHero();
      renderChart();
      renderBoard();
      renderQuickStrip();
    });
    $("alert-target").addEventListener("change", () => checkAndTriggerAlert(state.pinned));

    $("alert-basis").addEventListener("change", (e) => {
      saveAlertConfig(state.pinned, { basis: e.target.value });
      renderHero();
      renderChart();
      renderBoard();
      renderQuickStrip();
      checkAndTriggerAlert(state.pinned);
    });

    $("notify-perm-btn").addEventListener("click", async () => {
      if (!("Notification" in window)) return;
      if (Notification.permission === "default") {
        try {
          await Notification.requestPermission();
        } catch {
          // ignore
        }
        updateNotifyUi();
      } else if (Notification.permission === "granted") {
        try {
          new Notification("cekkurs.my.id Alerts Active", {
            body: `Browser notifications enabled for ${state.pinned} target alerts.`,
          });
        } catch {
          // ignore
        }
      }
    });

    $("chime-toggle-btn").addEventListener("click", () => {
      state.chimeEnabled = !state.chimeEnabled;
      lsSet(STORAGE_KEYS.chime, state.chimeEnabled);
      updateChimeUi();
      if (state.chimeEnabled) playChime();
    });

    // Chart Buy overlay toggle
    const buyToggle = $("chart-show-buy");
    buyToggle.setAttribute("aria-pressed", String(state.chartShowBuy));
    buyToggle.addEventListener("click", () => {
      state.chartShowBuy = !state.chartShowBuy;
      lsSet(STORAGE_KEYS.chartShowBuy, state.chartShowBuy);
      buyToggle.setAttribute("aria-pressed", String(state.chartShowBuy));
      renderChart();
    });

    // Keyboard chart navigation
    const chartContainer = $("chart-container");
    chartContainer.addEventListener("keydown", (e) => {
      const inspect = chartContainer._chartInspect;
      if (!inspect) return;
      if (e.key === "ArrowLeft") { e.preventDefault(); inspect("prev"); }
      else if (e.key === "ArrowRight") { e.preventDefault(); inspect("next"); }
      else if (e.key === "Home") { e.preventDefault(); inspect("start"); }
      else if (e.key === "End") { e.preventDefault(); inspect("end"); }
      else if (e.key === "Escape") { inspect("hide"); }
    });
    chartContainer.addEventListener("blur", () => {
      if (chartContainer._chartInspect) chartContainer._chartInspect("hide");
    });

    // Chart range tabs
    document.querySelectorAll(".tab-btn[data-range]").forEach((btn) => {
      const range = btn.getAttribute("data-range");
      const active = range === state.chartRange;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));

      btn.addEventListener("click", () => {
        state.chartRange = range;
        state.chartFocusIdx = -1;
        lsSet(STORAGE_KEYS.chartRange, range);
        document.querySelectorAll(".tab-btn[data-range]").forEach((b) => {
          const isAct = b.getAttribute("data-range") === range;
          b.classList.toggle("active", isAct);
          b.setAttribute("aria-selected", String(isAct));
        });
        fetchHistory(state.pinned, range);
      });
    });

    // Converter
    $("conv-amount").addEventListener("input", (e) => {
      state.convRawAmount = e.target.value;
      renderConverter();
    });
    $("conv-from").addEventListener("change", (e) => {
      state.convFrom = e.target.value;
      renderConverterPresets();
      renderConverter();
    });
    $("conv-to").addEventListener("change", (e) => {
      state.convTo = e.target.value;
      renderConverter();
    });
    $("conv-tier").addEventListener("change", (e) => {
      state.convTier = e.target.value;
      renderConverter();
    });
    $("conv-swap-btn").addEventListener("click", () => {
      const tmp = state.convFrom;
      state.convFrom = state.convTo;
      state.convTo = tmp;
      $("conv-from").value = state.convFrom;
      $("conv-to").value = state.convTo;
      renderConverterPresets();
      renderConverter();
    });
    $("conv-presets").addEventListener("click", (e) => {
      const chip = e.target.closest(".preset-chip");
      if (!chip) return;
      const val = Number(chip.getAttribute("data-preset"));
      state.convRawAmount = String(val);
      $("conv-amount").value = new Intl.NumberFormat("en-US").format(val);
      renderConverter();
    });
    $("conv-copy-btn").addEventListener("click", async () => {
      const txt = $("conv-result").textContent;
      if (!txt || txt === "—") return;
      try {
        await navigator.clipboard.writeText(txt);
        const label = $("conv-copy-label");
        label.textContent = "Copied";
        showToast(`Copied ${txt}`);
        setTimeout(() => { label.textContent = "Copy"; }, 1400);
      } catch {
        showToast("Clipboard permission denied");
      }
    });

    // Board search & sort
    $("board-search").addEventListener("input", (e) => {
      state.search = e.target.value;
      renderBoard();
    });

    // Global "/" shortcut to focus search
    document.addEventListener("keydown", (e) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      e.preventDefault();
      $("board-search").focus();
    });

    document.querySelectorAll(".sort-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const col = btn.getAttribute("data-sort");
        if (state.sortCol === col) {
          state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
        } else {
          state.sortCol = col;
          state.sortDir = col === "currency" ? "asc" : "desc";
        }
        renderBoard();
      });
    });

    $("board-tbody").addEventListener("click", (e) => {
      const tr = e.target.closest("tr[data-currency]");
      if (!tr) return;
      pinCurrency(tr.getAttribute("data-currency"));
      window.scrollTo({ top: 0, behavior: "smooth" });
    });

    $("board-tbody").addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const tr = e.target.closest("tr[data-currency]");
      if (!tr) return;
      e.preventDefault();
      pinCurrency(tr.getAttribute("data-currency"));
      window.scrollTo({ top: 0, behavior: "smooth" });
    });

    // Resize redraw for crisp SVG chart
    let resizeTimer = null;
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => renderChart(), 120);
    });

    // Visibility-aware live polling (respects Pause toggle)
    setInterval(() => {
      if (document.visibilityState === "visible" && !state.livePaused) {
        fetchRatesAndHealth();
      }
    }, POLL_INTERVAL_MS);

    document.addEventListener("visibilitychange", () => {
      if (
        document.visibilityState === "visible" &&
        !state.livePaused &&
        Date.now() - state.lastFetchAt >= POLL_INTERVAL_MS
      ) {
        fetchRatesAndHealth();
      }
    });
  }

  // Init
  function init() {
    const meta = getBankMeta(state.bank);
    state.convTier = meta.primaryTier;
    const convTierEl = $("conv-tier");
    if (convTierEl) convTierEl.value = meta.primaryTier;
    renderBankStrip();
    applyTheme(state.theme);
    updateNotifyUi();
    updateChimeUi();
    updateLivePauseUi();
    bindEvents();
    fetchRatesAndHealth();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
