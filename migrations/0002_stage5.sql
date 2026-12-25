-- kurs.api.id stage 5: multi-bank support (CIMB Niaga + OCBC Indonesia)

INSERT OR IGNORE INTO banks (code, name, source_url, enabled, health)
VALUES ('cimb', 'Bank CIMB Niaga', 'https://www.cimbniaga.co.id/id/personal/treasury/kurs-valas', 1, 'unknown');

INSERT OR IGNORE INTO banks (code, name, source_url, enabled, health)
VALUES ('ocbc', 'Bank OCBC Indonesia', 'https://www.ocbc.id/en/kurs', 1, 'unknown');

CREATE TABLE IF NOT EXISTS health_alert_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bank_code TEXT NOT NULL,
  health TEXT NOT NULL,
  consecutive_failures INTEGER NOT NULL,
  channel TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT,
  triggered_at TEXT NOT NULL,
  FOREIGN KEY (bank_code) REFERENCES banks(code)
);

CREATE INDEX IF NOT EXISTS idx_alert_rules_bank_enabled
  ON alert_rules (bank_code, enabled);

CREATE INDEX IF NOT EXISTS idx_alert_events_triggered
  ON alert_events (triggered_at);

CREATE INDEX IF NOT EXISTS idx_health_alert_events_bank_time
  ON health_alert_events (bank_code, triggered_at);

CREATE INDEX IF NOT EXISTS idx_api_keys_hash
  ON api_keys (key_hash);
