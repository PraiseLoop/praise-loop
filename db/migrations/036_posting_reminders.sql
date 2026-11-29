-- Posting-day reminders (#310). One plain email on an owner's posting day when a
-- draft is approved and waiting to be shared from the phone. Nothing is posted
-- by this feature. On by default, like the weekly email; demo owners on the dev
-- stack are switched off by the seeder because their addresses are .invalid.
ALTER TABLE auth_users ADD COLUMN posting_reminder_enabled boolean NOT NULL DEFAULT true;

-- At most one reminder attempt per business per local day. The row is claimed
-- before the transport is called and is never released, so a restart, a second
-- worker or two concurrent ticks cannot send twice. `state='failed'` records a
-- best-effort attempt the provider rejected. Rows follow the business, so account
-- and business deletion removes them; deleting the linked draft keeps the claim.
CREATE TABLE posting_reminders (
  business_id bigint NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  local_date date NOT NULL,
  draft_id bigint REFERENCES draft_posts(id) ON DELETE SET NULL,
  state text NOT NULL DEFAULT 'sending' CHECK (state IN ('sending','sent','failed')),
  sent_at timestamptz,
  PRIMARY KEY (business_id, local_date)
);
