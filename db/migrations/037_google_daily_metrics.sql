-- Google Business Profile performance metrics (#323 part 2). The worker stores one
-- row per business, calendar day and metric; a stored zero means Google reported
-- zero, not that we failed to fetch it. Rows follow the business, so deleting a
-- business (or its owner) removes them with the account.
CREATE TABLE google_daily_metrics (
  business_id bigint NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  day date NOT NULL,
  metric text NOT NULL CHECK (metric IN ('views', 'calls', 'websiteClicks', 'directions')),
  value integer NOT NULL CHECK (value >= 0),
  fetched_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, day, metric)
);

-- Separate from the review sync's last_attempt_at: a connection can be due for
-- reviews and metrics independently. NULL means never fetched: no rows yet fetch
-- the last 90 days, otherwise a short overlap lets Google's late corrections land.
ALTER TABLE google_connections ADD COLUMN last_metrics_attempt_at timestamptz;
