-- Grouping photos before reading them (docs/parallel-photo-reading.md 2.2): a decision model (Jev, through OpenRouter) is asked, for every
-- pair of photos, whether they are one recipe; the photos are then read once per recipe. Two columns hold what grouping needs to remember:
--   same         Jev's answers for the pairs where this photo is the later one: { "<earlier photo n>": probability they are one recipe }
--   split_from   the user said this photo is NOT the same recipe as these earlier photos (a correction; any pair, not only neighbours)
-- `split_from_prev` (neighbours only) and `recipe` (the old second pass) are no longer written; they stay for rows made before this.
alter table public.photo_reads add column if not exists same jsonb;
alter table public.photo_reads add column if not exists split_from integer[] not null default '{}';
