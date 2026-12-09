begin;

-- Do not migrate, rotate or overwrite the original @wonlyglobal token.
create table public.tiktok_account_tokens (
  account_id uuid primary key references public.accounts(id) on delete cascade,
  open_id text not null unique,
  handle text not null,
  access_token text not null,
  refresh_token text not null,
  scope text not null,
  expires_at timestamptz not null,
  refresh_expires_at timestamptz not null,
  updated_at timestamptz not null default now()
);

create table public.tiktok_oauth_states (
  state text primary key,
  account_id uuid not null references public.accounts(id) on delete cascade,
  actor_id uuid not null references public.profiles(id) on delete cascade,
  handle text not null,
  expires_at timestamptz not null
);

alter table public.tiktok_account_tokens enable row level security;
alter table public.tiktok_oauth_states enable row level security;
revoke all on public.tiktok_account_tokens, public.tiktok_oauth_states from public, anon, authenticated;
grant select, insert, update, delete on public.tiktok_account_tokens, public.tiktok_oauth_states to service_role;

commit;
