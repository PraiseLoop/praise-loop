-- Remove the third-party posting connection (owner decision 2026-11-27). Owners no
-- longer need an account with that provider: direct Meta publishing is the only
-- automatic route (still gated on verification/App Review, #263), and until then
-- owners share approved drafts from their phone.
--
-- Work still in flight through the removed provider must not be left scheduled
-- forever. Claims that could still be sent end in `error` with
-- error_code='provider_removed'; a scheduled draft is moved to `failed` through
-- the draft_history trigger, with an audit row naming the worker and the reason.
-- Already published (`sent`) and already terminal claims keep their history.
-- Claims with no recorded provider but a selection in the removed provider's tables
-- are also ended, unless the business has a Meta target (Meta won those claims).
SELECT set_config('app.actor_id','worker',true),
       set_config('app.action','posting',true),
       set_config('app.reason','provider_removed',true);

UPDATE posting_slot_claims
   SET state='error', error_code='provider_removed', image_token_hash=NULL,
       external_id=NULL, next_check_at=NULL, updated_at=now()
 WHERE state NOT IN ('sent','error','missed')
   AND (provider='buffer'
        OR (provider IS NULL
            AND business_id IN (SELECT business_id FROM business_buffer_channels)
            AND business_id NOT IN (SELECT business_id FROM business_meta_targets)));

UPDATE draft_posts
   SET status='failed', updated_at=now()
 WHERE status='scheduled'
   AND id IN (SELECT draft_id FROM posting_slot_claims
               WHERE state='error' AND error_code='provider_removed');

SELECT set_config('app.actor_id','',true),
       set_config('app.action','',true),
       set_config('app.reason','',true);

-- The column holds the provider's own status word for any provider; give it a
-- neutral name. Historical values stay readable.
ALTER TABLE posting_slot_claims RENAME COLUMN buffer_status TO provider_status;

-- Keep the provider CHECK as it is: old rows with the removed provider must stay
-- valid. No code path creates a new one (selectPostingProvider returns Meta only).
DROP TABLE business_buffer_channels;
DROP TABLE buffer_oauth_states;
DROP TABLE buffer_connections;
