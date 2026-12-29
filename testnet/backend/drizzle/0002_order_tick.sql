CREATE TABLE order_tick (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  next_check INTEGER NOT NULL,
  turn INTEGER NOT NULL
);
