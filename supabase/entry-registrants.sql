-- Apply after common-auth.sql. The existing entry tables have public read access.
begin;
set local lock_timeout = '5s';
lock table public.black_garlic_entries, public.black_garlic_storage_entries in share row exclusive mode;

create table if not exists business_private.black_garlic_entry_registrants (
  entry_id uuid primary key references public.black_garlic_entries(id) on delete cascade,
  registrant_id text not null references public.workers(worker_id)
);

create table if not exists business_private.black_garlic_storage_registrants (
  entry_id uuid primary key references public.black_garlic_storage_entries(id) on delete cascade,
  registrant_id text not null references public.workers(worker_id)
);

alter table business_private.black_garlic_entry_registrants enable row level security;
alter table business_private.black_garlic_storage_registrants enable row level security;

revoke all on business_private.black_garlic_entry_registrants,
  business_private.black_garlic_storage_registrants from public, anon, authenticated;

create index if not exists idx_black_garlic_entry_registrant
  on business_private.black_garlic_entry_registrants(registrant_id);
create index if not exists idx_black_garlic_storage_registrant
  on business_private.black_garlic_storage_registrants(registrant_id);

insert into business_private.black_garlic_entry_registrants (entry_id, registrant_id)
select id, worker_id from public.black_garlic_entries
on conflict (entry_id) do nothing;

insert into business_private.black_garlic_storage_registrants (entry_id, registrant_id)
select id, worker_id from public.black_garlic_storage_entries
on conflict (entry_id) do nothing;

create or replace function business_private.black_garlic_record_registrant()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_registrant text;
  v_role text;
begin
  if TG_OP = 'UPDATE' and new.worker_id is not distinct from old.worker_id then
    return new;
  end if;
  if new.worker_id is null or new.worker_id !~ '[^[:space:]]' then
    raise exception '作業者を選択してください。' using errcode = '23514';
  end if;
  if new.worker_id = 'admin' then
    raise exception 'Administratorは作業者に指定できません。' using errcode = '23514';
  end if;
  if TG_OP = 'UPDATE' then
    return new;
  end if;

  v_registrant := business_private.actor();
  v_role := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'role', '');
  if v_registrant is null then
    if v_role in ('anon', 'authenticated') then
      raise exception 'Common login is required to record the registrant.' using errcode = '42501';
    end if;
    -- Direct database imports do not have a common-login session.
    v_registrant := new.worker_id;
  end if;
  if TG_RELID = 'public.black_garlic_entries'::regclass then
    insert into business_private.black_garlic_entry_registrants (entry_id, registrant_id)
    values (new.id, v_registrant);
  elsif TG_RELID = 'public.black_garlic_storage_entries'::regclass then
    insert into business_private.black_garlic_storage_registrants (entry_id, registrant_id)
    values (new.id, v_registrant);
  else
    raise exception 'Unsupported table for black garlic registrants.';
  end if;
  return new;
end;
$$;

revoke all on function business_private.black_garlic_record_registrant() from public, anon, authenticated;

create or replace trigger business_black_garlic_record_registrant
after insert or update of worker_id on public.black_garlic_entries
for each row execute function business_private.black_garlic_record_registrant();

create or replace trigger business_black_garlic_record_registrant
after insert or update of worker_id on public.black_garlic_storage_entries
for each row execute function business_private.black_garlic_record_registrant();

commit;
