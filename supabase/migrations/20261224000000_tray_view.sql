-- The tray as it was last worked out, so opening it again doesn't mean a dry run of the whole tray (docs/chatbot-design.md 7.1, "The saved tray").
--   view   { label, view }: the drawn tray, and what it was worked out from (the row's version, the head commit of main, the backend release).
--          Shown only while the label still matches; Save never reads it. null until it has been worked out once.
-- The server works without this column too (it then works the tray out on every open), so it can be added before or after the deploy.
alter table public.trays add column if not exists view jsonb;
