-- Additive per-chat persistent memory columns on public.ai_chat_sessions
alter table public.ai_chat_sessions
  add column if not exists memory_summary text not null default '',
  add column if not exists memory jsonb not null default '{}'::jsonb;
