CREATE TABLE report_receipts (
  product_id TEXT NOT NULL,
  day TEXT NOT NULL,
  report_id TEXT NOT NULL,
  PRIMARY KEY (product_id, day, report_id)
) WITHOUT ROWID;

CREATE TABLE product_daily (
  product_id TEXT NOT NULL,
  day TEXT NOT NULL,
  active INTEGER NOT NULL,
  activated INTEGER NOT NULL,
  existing INTEGER NOT NULL,
  unknown INTEGER NOT NULL,
  week_first INTEGER NOT NULL,
  month_first INTEGER NOT NULL,
  retained_1 INTEGER NOT NULL,
  retained_7 INTEGER NOT NULL,
  retained_30 INTEGER NOT NULL,
  comparable INTEGER NOT NULL,
  upgrades INTEGER NOT NULL,
  downgrades INTEGER NOT NULL,
  PRIMARY KEY (product_id, day)
) WITHOUT ROWID;

CREATE TABLE platform_daily (
  product_id TEXT NOT NULL,
  day TEXT NOT NULL,
  platform TEXT NOT NULL,
  arch TEXT NOT NULL,
  active INTEGER NOT NULL,
  activated INTEGER NOT NULL,
  week_first INTEGER NOT NULL,
  month_first INTEGER NOT NULL,
  PRIMARY KEY (product_id, day, platform, arch)
) WITHOUT ROWID;

CREATE TABLE entry_daily (
  product_id TEXT NOT NULL,
  day TEXT NOT NULL,
  entry TEXT NOT NULL,
  version TEXT NOT NULL,
  active INTEGER NOT NULL,
  comparable INTEGER NOT NULL,
  upgrades INTEGER NOT NULL,
  downgrades INTEGER NOT NULL,
  PRIMARY KEY (product_id, day, entry, version)
) WITHOUT ROWID;
