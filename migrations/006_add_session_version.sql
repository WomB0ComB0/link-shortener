-- Server-side session revocation.
-- Every session token carries the user's session_version at sign-in, and each
-- authenticated request checks it against this column. Bumping it (logout)
-- revokes all of that user's outstanding tokens; deleting the user does too.
-- Tokens issued before this migration carry no version and stop working, so
-- every user signs in again once.
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 0;
