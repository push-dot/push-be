-- One row per mail to an address somebody types, counted for the hourly and daily limits. owner is who asked (a company,
-- an account or the keyed hash of a caller's IP) and is empty for a password reset. address_hash is the keyed hash of the
-- address; the address itself is not stored. Rows go after 48 hours, so deleting an account or a company needs no step of
-- its own. push_server takes its rights from the default privileges of 0179.
-- Revert (refresh_grants may stay as it is):
--   DROP TABLE mail_sends;

CREATE TABLE IF NOT EXISTS mail_sends (
  id uuid PRIMARY KEY,
  kind text NOT NULL,
  owner text,
  address_hash text NOT NULL,
  sent_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS mail_sends_address_sent_idx ON mail_sends (address_hash, sent_at);
CREATE INDEX IF NOT EXISTS mail_sends_owner_sent_idx ON mail_sends (owner, sent_at);

SELECT access.refresh_grants();
