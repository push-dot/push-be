-- locale_chosen: the person picked the language in the settings, so the language of the phone no longer changes it.
-- Until now only the settings wrote 'en', so every 'en' was picked.
ALTER TABLE users ADD COLUMN IF NOT EXISTS locale_chosen boolean NOT NULL DEFAULT false;
UPDATE users SET locale_chosen = true WHERE locale LIKE 'en%' AND NOT locale_chosen;
-- IANA name from the app, for example America/New_York. Null: not known, counted as Asia/Seoul.
ALTER TABLE users ADD COLUMN IF NOT EXISTS time_zone text;
