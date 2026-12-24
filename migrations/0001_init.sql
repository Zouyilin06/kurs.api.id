-- kurs.api.id initial D1 schema

CREATE TABLE IF NOT EXISTS banks (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source_url TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  health TEXT NOT NULL DEFAULT 'unknown',
  last_checked_at TEXT,
  last_ok_at TEXT,
  last_changed_at TEXT,
  last_payload_hash TEXT,
  last_source_updated_at TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS current_rates (
  bank_code TEXT NOT NULL,
  currency TEXT NOT NULL,
  rate_type TEXT NOT NULL,
  buy REAL,
  sell REAL,
  source_updated_at TEXT,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (bank_code, currency, rate_type),
  FOREIGN KEY (bank_code) REFERENCES banks(code)
);

CREATE TABLE IF NOT EXISTS rate_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bank_code TEXT NOT NULL,
  currency TEXT NOT NULL,
  rate_type TEXT NOT NULL,
  buy REAL,
  sell REAL,
  source_updated_at TEXT,
  recorded_at TEXT NOT NULL,
  FOREIGN KEY (bank_code) REFERENCES banks(code)
);

CREATE INDEX IF NOT EXISTS idx_snapshots_lookup
  ON rate_snapshots (bank_code, currency, rate_type, recorded_at);

CREATE TABLE IF NOT EXISTS scrape_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bank_code TEXT NOT NULL,
  trigger_source TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  status TEXT NOT NULL,
  http_status INTEGER,
  rates_count INTEGER NOT NULL DEFAULT 0,
  payload_hash TEXT,
  error_reason TEXT,
  error_message TEXT,
  FOREIGN KEY (bank_code) REFERENCES banks(code)
);

CREATE INDEX IF NOT EXISTS idx_scrape_runs_bank_time
  ON scrape_runs (bank_code, started_at);

-- Future-ready tables (alerts & API keys)

CREATE TABLE IF NOT EXISTS alert_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bank_code TEXT NOT NULL,
  currency TEXT NOT NULL,
  rate_type TEXT NOT NULL DEFAULT 'e_rate',
  metric TEXT NOT NULL DEFAULT 'sell',
  operator TEXT NOT NULL DEFAULT 'lte',
  threshold REAL NOT NULL,
  offset_idr REAL NOT NULL DEFAULT 0,
  channel TEXT NOT NULL,
  destination TEXT NOT NULL,
  cooldown_minutes INTEGER NOT NULL DEFAULT 60,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_triggered_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (bank_code) REFERENCES banks(code)
);

CREATE TABLE IF NOT EXISTS alert_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id INTEGER NOT NULL,
  bank_code TEXT NOT NULL,
  currency TEXT NOT NULL,
  observed_value REAL NOT NULL,
  threshold REAL NOT NULL,
  triggered_at TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT,
  FOREIGN KEY (rule_id) REFERENCES alert_rules(id)
);

CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'free',
  rate_limit_per_min INTEGER NOT NULL DEFAULT 60,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

-- Seed Bank Central Asia
INSERT OR IGNORE INTO banks (code, name, source_url, enabled, health)
VALUES ('bca', 'Bank Central Asia', 'https://www.bca.co.id/en/informasi/kurs', 1, 'unknown');
