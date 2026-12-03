-- Hybrid Firebase + Supabase Postgres offload for AI chat sessions, activity logs,
-- and Client Data Vault search index.
-- Auth stays 100% Firebase Auth (single sign-on); Next.js server routes authenticate
-- Firebase ID tokens and talk to Supabase strictly via the server-side service_role key.
-- Every table locks down direct `anon` and `authenticated` access with explicit default-deny RLS.

create schema if not exists extensions;
create extension if not exists pg_trgm with schema extensions;
create extension if not exists vector with schema extensions;

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. Saved AI Chat Sessions & Feedback (Admin + Worker apps)
-- ─────────────────────────────────────────────────────────────────────────────
create table if not exists public.ai_chat_sessions (
  id text primary key,
  app text not null check (app in ('admin', 'worker')),
  owner_uid text not null,
  owner_email text,
  owner_name text,
  role text not null default 'member',
  title text not null default 'AI Session',
  message_count integer not null default 0 check (message_count >= 0),
  flagged_count integer not null default 0 check (flagged_count >= 0),
  last_preview text not null default '',
  messages jsonb not null default '[]'::jsonb check (jsonb_typeof(messages) = 'array'),
  search_text text not null default '',
  search_vector tsvector generated always as (
    to_tsvector(
      'simple',
      coalesce(title, '') || ' ' || coalesce(last_preview, '') || ' ' || coalesce(search_text, '')
    )
  ) stored,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_ai_chat_sessions_owner_updated
  on public.ai_chat_sessions (owner_uid, updated_at desc);

create index if not exists idx_ai_chat_sessions_app_owner_updated
  on public.ai_chat_sessions (app, owner_uid, updated_at desc);

create index if not exists idx_ai_chat_sessions_app_flagged
  on public.ai_chat_sessions (app, flagged_count desc, updated_at desc)
  where flagged_count > 0;

create index if not exists idx_ai_chat_sessions_updated
  on public.ai_chat_sessions (updated_at desc);

create index if not exists idx_ai_chat_sessions_search_vec
  on public.ai_chat_sessions using gin (search_vector);

create index if not exists idx_ai_chat_sessions_search_trgm
  on public.ai_chat_sessions using gin (search_text extensions.gin_trgm_ops);

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. Admin Activity Logs (Audit Trail)
-- ─────────────────────────────────────────────────────────────────────────────
create table if not exists public.activity_logs (
  id text primary key,
  action text not null,
  entity_type text not null,
  entity_id text,
  label text not null,
  detail text,
  actor_email text not null default 'unknown',
  actor_uid text,
  actor_role text,
  created_at timestamptz not null default now()
);

create index if not exists idx_activity_logs_created_at
  on public.activity_logs (created_at desc);

create index if not exists idx_activity_logs_actor_email
  on public.activity_logs (actor_email, created_at desc);

create index if not exists idx_activity_logs_entity
  on public.activity_logs (entity_type, entity_id, created_at desc);

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. Client Data Vault Search Index (Mirrors projects/{id}/vaultItems/{itemId})
-- ─────────────────────────────────────────────────────────────────────────────
create table if not exists public.client_vault_index (
  id text primary key,
  project_id text not null,
  project_name text not null default '',
  client_name text,
  title text not null,
  url text not null,
  platform text not null default 'other',
  platform_label text,
  category text not null default 'general',
  category_label text not null default 'General',
  month_key text not null default 'evergreen',
  month_label text not null default 'Evergreen',
  description text,
  tags text[] not null default '{}'::text[],
  created_by_name text not null default 'Team',
  updated_by_name text not null default 'Team',
  updated_at timestamptz not null default now(),
  search_text text not null default '',
  search_vector tsvector generated always as (
    to_tsvector(
      'simple',
      coalesce(project_name, '') || ' ' ||
      coalesce(client_name, '') || ' ' ||
      coalesce(title, '') || ' ' ||
      coalesce(category_label, '') || ' ' ||
      coalesce(month_label, '') || ' ' ||
      coalesce(description, '') || ' ' ||
      coalesce(search_text, '')
    )
  ) stored,
  embedding extensions.vector(768)
);

create index if not exists idx_client_vault_project_updated
  on public.client_vault_index (project_id, updated_at desc);

create index if not exists idx_client_vault_platform_category
  on public.client_vault_index (platform, category, month_key);

create index if not exists idx_client_vault_search_vec
  on public.client_vault_index using gin (search_vector);

create index if not exists idx_client_vault_search_trgm
  on public.client_vault_index using gin (search_text extensions.gin_trgm_ops);

-- ─────────────────────────────────────────────────────────────────────────────
-- 4. Strict Row-Level Security & Least-Privilege Grants
-- ─────────────────────────────────────────────────────────────────────────────
alter table public.ai_chat_sessions enable row level security;
revoke all on table public.ai_chat_sessions from anon, authenticated;
grant select, insert, update, delete on table public.ai_chat_sessions to service_role;
drop policy if exists deny_public_access on public.ai_chat_sessions;
create policy deny_public_access on public.ai_chat_sessions
  for all to anon, authenticated
  using (false)
  with check (false);

alter table public.activity_logs enable row level security;
revoke all on table public.activity_logs from anon, authenticated;
grant select, insert, update, delete on table public.activity_logs to service_role;
drop policy if exists deny_public_access on public.activity_logs;
create policy deny_public_access on public.activity_logs
  for all to anon, authenticated
  using (false)
  with check (false);

alter table public.client_vault_index enable row level security;
revoke all on table public.client_vault_index from anon, authenticated;
grant select, insert, update, delete on table public.client_vault_index to service_role;
drop policy if exists deny_public_access on public.client_vault_index;
create policy deny_public_access on public.client_vault_index
  for all to anon, authenticated
  using (false)
  with check (false);
