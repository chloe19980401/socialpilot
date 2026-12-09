-- Keep previously stored values; record whether each metric was actually read.
alter table public.posts add column if not exists metric_status jsonb;
