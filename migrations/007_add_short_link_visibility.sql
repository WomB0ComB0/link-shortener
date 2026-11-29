-- Per-link visibility for the public feed (/api/links/public, the home page and
-- public link health). Links are private unless their owner opts in, and existing
-- links become private too: owners list them again with the Public switch on their
-- dashboard cards, or in bulk with
--   UPDATE short_links SET is_public = true WHERE id IN (...);
ALTER TABLE short_links
    ADD COLUMN IF NOT EXISTS is_public BOOLEAN NOT NULL DEFAULT false;

-- Public feed lookup: newest active, public links
CREATE INDEX IF NOT EXISTS idx_short_links_public_feed
    ON short_links (created_at DESC)
    WHERE is_active AND is_public;
