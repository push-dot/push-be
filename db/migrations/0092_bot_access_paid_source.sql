-- Two more ways in, neither taking an open seat: a live paid plan (PAID) and the BOT_ACCESS_OPEN switch (PUBLIC).
ALTER TABLE bot_access DROP CONSTRAINT bot_access_source_chk;
ALTER TABLE bot_access ADD CONSTRAINT bot_access_source_chk CHECK (source IN ('OPEN', 'INVITE', 'STAFF', 'PAID', 'PUBLIC'));
