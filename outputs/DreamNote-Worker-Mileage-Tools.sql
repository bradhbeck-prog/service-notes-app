begin;

create table public.mileage_worker_claims (
  id uuid primary key,
  participant_id uuid not null references public.participants(id),
  worker_id uuid not null references public.workers(id),
  service_date date not null,
  worker_identity jsonb not null,
  participant_identity jsonb not null,
  trips jsonb not null check (jsonb_typeof(trips) = 'array' and jsonb_array_length(trips) between 1 and 8),
  worker_signature text not null,
  worker_signed_at timestamptz not null,
  worker_signed_by uuid not null,
  cle_name text,
  cle_signature text,
  cle_signed_at timestamptz,
  cle_signed_by uuid,
  signed_pdf text,
  signed_pdf_seal text,
  check (
    (cle_signed_at is null and cle_signed_by is null and cle_name is null and cle_signature is null
      and signed_pdf is null and signed_pdf_seal is null)
    or (cle_signed_at is not null and cle_signed_at >= worker_signed_at and cle_signed_by is not null and cle_name is not null and cle_signature is not null
      and signed_pdf is not null and signed_pdf_seal is not null and signed_pdf_seal ~ '^[0-9a-f]{64}$')
  )
);
create index mileage_worker_claims_pending on public.mileage_worker_claims(participant_id, service_date desc) where cle_signed_at is null;
create index mileage_worker_claims_signed on public.mileage_worker_claims(participant_id, cle_signed_at desc, id) where cle_signed_at is not null;

create table public.mileage_worker_saved_routes (
  id uuid primary key default gen_random_uuid(),
  participant_id uuid not null references public.participants(id) on delete cascade,
  worker_id uuid not null references public.workers(id) on delete cascade,
  origin text not null,
  destination text not null,
  origin_key text not null,
  destination_key text not null,
  label text not null default '',
  distance text not null,
  unique (participant_id, worker_id, origin_key, destination_key)
);
alter table public.mileage_worker_claims enable row level security;
alter table public.mileage_worker_saved_routes enable row level security;
revoke all on public.mileage_worker_claims, public.mileage_worker_saved_routes from public, anon, authenticated;
grant select, insert on public.mileage_worker_claims to service_role;
grant update (cle_name, cle_signature, cle_signed_at, cle_signed_by, signed_pdf, signed_pdf_seal)
  on public.mileage_worker_claims to service_role;
grant select, insert, update, delete on public.mileage_worker_saved_routes to service_role;

-- Recheck enrollment, current assignment and billing setup at the time of the write.
create function public.dreamnote_create_worker_mileage_claim(
  p_id uuid, p_participant_id uuid, p_worker_id uuid, p_user_id uuid, p_service_date date,
  p_trips jsonb, p_signature text, p_signed_at timestamptz
) returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  worker_info jsonb;
  participant_info jsonb;
begin
  select jsonb_build_object('first_name', mw.first_name, 'last_name', mw.last_name, 'ppl_id', mw.ppl_id),
    jsonb_build_object('first_name', mp.first_name, 'last_name', mp.last_name, 'ppl_id', mp.ppl_id)
  into worker_info, participant_info
  from public.participants p
    join public.mileage_pilot_participants pilot on pilot.participant_id = p.id
    join public.mileage_participants mp on mp.participant_id = p.id and mp.enabled
    join public.worker_participants a on a.participant_id = p.id and a.worker_id = p_worker_id
    join public.workers w on w.id = a.worker_id and w.active and w.auth_user_id = p_user_id
    join public.mileage_workers mw on mw.workspace_id = p.workspace_id and mw.worker_id = w.id
  where p.id = p_participant_id and p.active
    and p_service_date <= (p_signed_at at time zone 'America/New_York')::date
  for share of p, mp, a, w, mw;
  if not found then return false; end if;
  insert into public.mileage_worker_claims(id, participant_id, worker_id, service_date,
    worker_identity, participant_identity, trips, worker_signature, worker_signed_at, worker_signed_by)
  values (p_id, p_participant_id, p_worker_id, p_service_date, worker_info, participant_info,
    p_trips, p_signature, p_signed_at, p_user_id)
  on conflict (id) do nothing;
  return found;
end;
$$;

-- A signed worker claim cannot be signed a second time or moved to another participant.
create function public.dreamnote_approve_worker_mileage_claim(
  p_id uuid, p_participant_id uuid, p_user_id uuid, p_name text, p_signature text,
  p_signed_at timestamptz, p_pdf text, p_seal text
) returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  perform 1 from public.participants p join public.mileage_pilot_participants pilot on pilot.participant_id = p.id
  where p.id = p_participant_id and p.active and p.cle_auth_user_id = p_user_id for share of p;
  if not found then return false; end if;
  update public.mileage_worker_claims set
    cle_name = p_name, cle_signature = p_signature, cle_signed_by = p_user_id, cle_signed_at = p_signed_at,
    signed_pdf = p_pdf, signed_pdf_seal = p_seal
  where id = p_id and participant_id = p_participant_id and cle_signed_at is null;
  return found;
end;
$$;
revoke all on function public.dreamnote_create_worker_mileage_claim(uuid, uuid, uuid, uuid, date, jsonb, text, timestamptz),
  public.dreamnote_approve_worker_mileage_claim(uuid, uuid, uuid, text, text, timestamptz, text, text)
  from public, anon, authenticated;
grant execute on function public.dreamnote_create_worker_mileage_claim(uuid, uuid, uuid, uuid, date, jsonb, text, timestamptz),
  public.dreamnote_approve_worker_mileage_claim(uuid, uuid, uuid, text, text, timestamptz, text, text) to service_role;

create or replace view public.mileage_signed_history with (security_invoker = true) as
  select note_id, participant_id, 'worker'::text as source, service_date,
    concat_ws(' ', worker_identity->>'first_name', worker_identity->>'last_name') as claimant_name,
    trips, cle_signed_at, delivery_status, cle_signed_by
  from public.mileage_logs where cle_signed_at is not null
  union all
  select id, participant_id, 'cle'::text, service_date, claimant_name, trips, cle_signed_at, 'not_sent'::text, cle_signed_by
  from public.mileage_cle_logs
  union all
  select id, participant_id, 'worker-standalone'::text, service_date,
    concat_ws(' ', worker_identity->>'first_name', worker_identity->>'last_name'),
    trips, cle_signed_at, 'not_sent'::text, cle_signed_by
  from public.mileage_worker_claims where cle_signed_at is not null;
revoke all on public.mileage_signed_history from public, anon, authenticated;
grant select on public.mileage_signed_history to service_role;
commit;
