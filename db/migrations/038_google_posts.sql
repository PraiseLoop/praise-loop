-- Posts to the owner's Google Business Profile (#312 part 2). One row per draft:
-- the owner's click queues it, the worker sends it and reads its state back.
-- This is separate from posting_slot_claims on purpose: a Google post is not tied
-- to a posting slot and does not change the draft's status, so the same approved
-- post can still be shared to Instagram or Facebook.
CREATE TABLE google_posts (
  draft_id bigint PRIMARY KEY REFERENCES draft_posts(id) ON DELETE CASCADE,
  business_id bigint NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued','submitting','processing','live','rejected','error','unknown','drafted')),
  -- What the owner asked to publish. A later edit cancels an unsent post.
  caption_text text NOT NULL,
  image_path text NOT NULL,
  location_name text NOT NULL,
  post_name text,
  search_url text,
  image_token_hash text UNIQUE,          -- SHA-256 of the public image link; NULL once revoked
  image_expires_at timestamptz,
  error_code text,                       -- sanitized code only, never provider text
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  requested_at timestamptz NOT NULL DEFAULT now(),
  submitted_at timestamptz,
  posted_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX google_posts_due ON google_posts (state, next_attempt_at);
CREATE INDEX google_posts_business ON google_posts (business_id);
