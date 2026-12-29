-- The country a person without a phone number picked in push-bot (ISO 3166, two letters). Null: never asked.
ALTER TABLE users ADD COLUMN IF NOT EXISTS country text CONSTRAINT users_country_chk CHECK (country ~ '^[A-Z]{2}$');
