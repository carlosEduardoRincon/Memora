-- =====================================================================
-- Memora: esquema do banco no Supabase.
-- Execute UMA vez: Supabase → SQL Editor → New query → cole tudo → Run.
-- É seguro rodar de novo (usa IF NOT EXISTS / OR REPLACE).
--
-- Segurança: todas as tabelas têm RLS (Row Level Security). Cada usuário só
-- enxerga e altera as linhas em que user_id = o seu próprio id de login.
-- =====================================================================

-- ---------- tabelas ----------

create table if not exists public.meta (
  user_id       uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  rev           bigint not null default 0,          -- sobe a cada gravação (detecta mudanças de outro aparelho)
  version       int    not null default 1,
  created       bigint not null default 0,
  next_position bigint not null default 1,
  settings      jsonb,
  extra_limits  jsonb  not null default '[]'::jsonb
);

create table if not exists public.decks (
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id          text not null,
  name        text not null,
  preset_id   text not null,
  description text not null default '',
  collapsed   boolean not null default false,
  primary key (user_id, id)
);

create table if not exists public.presets (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id      text not null,
  name    text not null,
  data    jsonb not null,
  primary key (user_id, id)
);

create table if not exists public.note_types (
  user_id   uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id        text not null,
  name      text not null,
  kind      text not null,
  fields    jsonb not null,
  templates jsonb not null,
  css       text not null default '',
  primary key (user_id, id)
);

create table if not exists public.notes (
  user_id      uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id           text not null,
  note_type_id text not null,
  fields       jsonb not null,
  tags         jsonb not null,
  created      bigint not null,
  modified     bigint not null,
  primary key (user_id, id)
);

create table if not exists public.cards (
  user_id      uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id           text not null,
  note_id      text not null,
  deck_id      text not null,
  ord          int  not null,
  type         text not null,
  due          bigint not null,
  interval     double precision not null,
  ease         double precision not null,
  step         int  not null,
  reps         int  not null,
  lapses       int  not null,
  position     bigint not null,
  suspended    boolean not null,
  buried_until bigint not null,
  flag         int  not null,
  stability    double precision not null,
  difficulty   double precision not null,
  last_review  bigint not null,
  primary key (user_id, id)
);
create index if not exists cards_user_deck_idx on public.cards (user_id, deck_id);
create index if not exists cards_user_note_idx on public.cards (user_id, note_id);

create table if not exists public.revlog (
  user_id       uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id            text not null,
  card_id       text not null,
  deck_id       text not null,
  time          bigint not null,
  rating        int  not null,
  kind          text not null,
  interval      double precision not null,
  last_interval double precision not null,
  ease          double precision not null,
  duration_ms   int  not null,
  primary key (user_id, id)
);
create index if not exists revlog_user_time_idx on public.revlog (user_id, time);

-- ---------- segurança por linha (RLS) ----------

do $$
declare t text;
begin
  foreach t in array array['meta','decks','presets','note_types','notes','cards','revlog'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "dono" on public.%I', t);
    execute format(
      'create policy "dono" on public.%I for all to authenticated
         using (user_id = (select auth.uid()))
         with check (user_id = (select auth.uid()))', t);
  end loop;
end $$;

-- Quem não está logado não acessa nada
revoke all on public.meta, public.decks, public.presets, public.note_types,
              public.notes, public.cards, public.revlog from anon;

-- ---------- função de sincronização ----------
-- Abre uma gravação: sobe a revisão, informa se outro aparelho gravou antes
-- (behind) e, de forma atômica, atualiza os metadados. SECURITY INVOKER: respeita a RLS.

create or replace function public.memora_sync_begin(base bigint, new_meta jsonb default null, new_extra jsonb default null)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  uid uuid := auth.uid();
  old_rev bigint;
begin
  if uid is null then
    raise exception 'não autenticado' using errcode = '28000';
  end if;
  insert into public.meta (user_id) values (uid) on conflict (user_id) do nothing;
  select rev into old_rev from public.meta where user_id = uid for update;
  update public.meta set
    rev           = old_rev + 1,
    version       = coalesce((new_meta->>'version')::int, version),
    created       = coalesce((new_meta->>'created')::bigint, created),
    next_position = coalesce((new_meta->>'nextPosition')::bigint, next_position),
    settings      = coalesce(new_meta->'settings', settings),
    extra_limits  = coalesce(new_extra, extra_limits)
  where user_id = uid;
  return jsonb_build_object('rev', old_rev + 1, 'behind', base is not null and base <> old_rev);
end $$;

revoke all on function public.memora_sync_begin(bigint, jsonb, jsonb) from public, anon;
grant execute on function public.memora_sync_begin(bigint, jsonb, jsonb) to authenticated;

-- ---------- armazenamento de mídia (imagens e áudio) ----------

insert into storage.buckets (id, name, public, file_size_limit)
values ('media', 'media', false, 52428800)  -- privado, 50 MB por arquivo
on conflict (id) do update set public = false, file_size_limit = 52428800;

do $$
declare cmd text;
begin
  for cmd in select unnest(array['select','insert','update','delete']) loop
    execute format('drop policy if exists "memora media %s" on storage.objects', cmd);
  end loop;
end $$;

create policy "memora media select" on storage.objects for select to authenticated
  using (bucket_id = 'media' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "memora media insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'media' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "memora media update" on storage.objects for update to authenticated
  using (bucket_id = 'media' and (storage.foldername(name))[1] = (select auth.uid())::text)
  with check (bucket_id = 'media' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "memora media delete" on storage.objects for delete to authenticated
  using (bucket_id = 'media' and (storage.foldername(name))[1] = (select auth.uid())::text);
