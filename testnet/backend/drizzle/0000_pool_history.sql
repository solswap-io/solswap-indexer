CREATE TABLE pool_history (
  pool TEXT NOT NULL,
  scanned INTEGER NOT NULL,
  signature TEXT NOT NULL,
  slot INTEGER NOT NULL,
  trades TEXT NOT NULL,
  synced_at INTEGER NOT NULL,
  PRIMARY KEY (pool, scanned)
);
