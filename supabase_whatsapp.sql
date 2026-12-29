-- Central WhatsApp Oficial
-- Rode este arquivo inteiro no SQL Editor do Supabase.
-- Ele cria tabelas novas com prefixo wa_ e não altera tabelas existentes.

create extension if not exists pgcrypto;

create table if not exists public.wa_users (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  name text,
  role text not null default 'attendant' check (role in ('admin', 'attendant')),
  active boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.wa_contacts (
  id uuid primary key default gen_random_uuid(),
  wa_id text not null unique,
  phone text,
  name text,
  profile_name text,
  assigned_to uuid references public.wa_users(id) on delete set null,
  unread_count integer not null default 0 check (unread_count >= 0),
  last_message_at timestamptz,
  last_inbound_at timestamptz,
  last_message_preview text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.wa_messages (
  id uuid primary key default gen_random_uuid(),
  contact_id uuid not null references public.wa_contacts(id) on delete cascade,
  provider_message_id text unique,
  client_message_id text unique,
  direction text not null check (direction in ('inbound', 'outbound')),
  type text not null default 'text',
  body text,
  caption text,
  media_path text,
  media_mime text,
  media_filename text,
  media_size bigint,
  status text not null default 'received',
  sent_by uuid references public.wa_users(id) on delete set null,
  error_message text,
  raw jsonb,
  message_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.wa_webhook_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  event_id text,
  event_type text,
  payload jsonb not null,
  processed_at timestamptz,
  error_message text,
  created_at timestamptz not null default now(),
  unique (provider, event_id)
);

create index if not exists wa_contacts_last_message_idx
  on public.wa_contacts (last_message_at desc nulls last);
create index if not exists wa_messages_contact_time_idx
  on public.wa_messages (contact_id, message_at desc);
create index if not exists wa_messages_provider_idx
  on public.wa_messages (provider_message_id);
create index if not exists wa_webhook_events_created_idx
  on public.wa_webhook_events (created_at desc);

create or replace function public.wa_touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists wa_users_touch on public.wa_users;
create trigger wa_users_touch
before update on public.wa_users
for each row execute function public.wa_touch_updated_at();

drop trigger if exists wa_contacts_touch on public.wa_contacts;
create trigger wa_contacts_touch
before update on public.wa_contacts
for each row execute function public.wa_touch_updated_at();

drop trigger if exists wa_messages_touch on public.wa_messages;
create trigger wa_messages_touch
before update on public.wa_messages
for each row execute function public.wa_touch_updated_at();

create or replace function public.wa_is_active()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.wa_users
    where id = auth.uid() and active = true
  );
$$;

create or replace function public.wa_is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.wa_users
    where id = auth.uid() and active = true and role = 'admin'
  );
$$;

-- Quando um usuário é criado no Supabase Auth, ele entra desativado.
-- O administrador ativa em Table Editor > wa_users (active = true).
create or replace function public.wa_handle_new_auth_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.wa_users (id, email, name, role, active)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data ->> 'name', split_part(coalesce(new.email, ''), '@', 1)),
    'attendant',
    false
  )
  on conflict (id) do update
    set email = excluded.email,
        updated_at = now();
  return new;
end;
$$;

drop trigger if exists wa_on_auth_user_created on auth.users;
create trigger wa_on_auth_user_created
after insert on auth.users
for each row execute function public.wa_handle_new_auth_user();

-- Inclui usuários que já existiam antes de rodar este SQL.
insert into public.wa_users (id, email, name, role, active)
select
  id,
  email,
  coalesce(raw_user_meta_data ->> 'name', split_part(coalesce(email, ''), '@', 1)),
  'attendant',
  false
from auth.users
on conflict (id) do nothing;

alter table public.wa_users enable row level security;
alter table public.wa_contacts enable row level security;
alter table public.wa_messages enable row level security;
alter table public.wa_webhook_events enable row level security;

drop policy if exists wa_users_select_self_or_admin on public.wa_users;
create policy wa_users_select_self_or_admin
on public.wa_users for select
to authenticated
using (id = auth.uid() or public.wa_is_admin());

drop policy if exists wa_users_admin_update on public.wa_users;
create policy wa_users_admin_update
on public.wa_users for update
to authenticated
using (public.wa_is_admin())
with check (public.wa_is_admin());

drop policy if exists wa_contacts_select_active on public.wa_contacts;
create policy wa_contacts_select_active
on public.wa_contacts for select
to authenticated
using (public.wa_is_active());

drop policy if exists wa_contacts_update_active on public.wa_contacts;
create policy wa_contacts_update_active
on public.wa_contacts for update
to authenticated
using (public.wa_is_active())
with check (public.wa_is_active());

drop policy if exists wa_messages_select_active on public.wa_messages;
create policy wa_messages_select_active
on public.wa_messages for select
to authenticated
using (public.wa_is_active());

-- Mensagens são gravadas somente pelas funções da Vercel com chave de servidor.
-- O navegador não insere nem altera mensagens diretamente.

-- Permissões da Data API. As policies acima continuam limitando cada usuário.
grant select, update on public.wa_users to authenticated;
grant select, update on public.wa_contacts to authenticated;
grant select on public.wa_messages to authenticated;
grant all on public.wa_users, public.wa_contacts, public.wa_messages,
  public.wa_webhook_events to service_role;
grant execute on function public.wa_is_active() to authenticated, service_role;
grant execute on function public.wa_is_admin() to authenticated, service_role;

-- Bucket privado para fotos e áudios.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'wa-media',
  'wa-media',
  false,
  16777216,
  array[
    'image/jpeg', 'image/png', 'image/webp',
    'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr',
    'video/mp4', 'application/pdf'
  ]
)
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists wa_media_select_active on storage.objects;
create policy wa_media_select_active
on storage.objects for select
to authenticated
using (bucket_id = 'wa-media' and public.wa_is_active());

drop policy if exists wa_media_insert_active on storage.objects;
create policy wa_media_insert_active
on storage.objects for insert
to authenticated
with check (
  bucket_id = 'wa-media'
  and public.wa_is_active()
  and (storage.foldername(name))[1] = 'outbound'
  and (storage.foldername(name))[2] = auth.uid()::text
);

drop policy if exists wa_media_delete_own_or_admin on storage.objects;
create policy wa_media_delete_own_or_admin
on storage.objects for delete
to authenticated
using (
  bucket_id = 'wa-media'
  and (
    public.wa_is_admin()
    or (
      public.wa_is_active()
      and (storage.foldername(name))[1] = 'outbound'
      and (storage.foldername(name))[2] = auth.uid()::text
    )
  )
);

-- Realtime para a tela atualizar sem recarregar.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin
      alter publication supabase_realtime add table public.wa_contacts;
    exception when duplicate_object then null;
    end;
    begin
      alter publication supabase_realtime add table public.wa_messages;
    exception when duplicate_object then null;
    end;
  end if;
end;
$$;

-- Depois de criar seu usuário em Authentication > Users, ative o primeiro admin
-- trocando o e-mail abaixo e rodando somente estas duas linhas:
-- update public.wa_users set role = 'admin', active = true where email = 'seu-email@exemplo.com';
