-- R2 operations made through the API, per month and class (A = writes and lists, B = reads), for the cost estimate.
CREATE TABLE ops (
  month TEXT NOT NULL,
  class TEXT NOT NULL CHECK (class IN ('A', 'B')),
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (month, class)
);

-- Last bucket scan, so the usage page doesn't list the whole bucket on every view.
CREATE TABLE usage_cache (
  id   INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL,
  at   TEXT NOT NULL
);
