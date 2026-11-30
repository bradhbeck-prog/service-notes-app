begin;

-- Billing identifiers, addresses and signatures are intentionally not on
-- the shared participant, worker, or service-note tables.
create table public.mileage_pilot_participants (
  participant_id uuid primary key references public.participants(id) on delete cascade
);
alter table public.mileage_pilot_participants enable row level security;
revoke all on public.mileage_pilot_participants from public, anon, authenticated;
grant select on public.mileage_pilot_participants to service_role;

create table public.mileage_participants (
  participant_id uuid primary key references public.participants(id) on delete cascade,
  first_name text not null,
  last_name text not null,
  ppl_id text not null,
  home_address text not null,
  enabled boolean not null default false,
  cle_printed_name text,
  cle_signer_user_id uuid,
  constraint mileage_cle_signing_name_pair check (
    (cle_printed_name is null and cle_signer_user_id is null)
    or (cle_printed_name is not null and cle_signer_user_id is not null
      and char_length(btrim(cle_printed_name)) between 2 and 130)
  )
);
create table public.mileage_workers (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  worker_id uuid not null references public.workers(id) on delete cascade,
  first_name text not null,
  last_name text not null,
  ppl_id text not null,
  primary key (workspace_id, worker_id)
);
create table public.mileage_drafts (
  note_id uuid primary key references public.service_notes(id) on delete cascade,
  trips jsonb not null
);
create table public.mileage_saved_routes (
  id uuid primary key default gen_random_uuid(),
  participant_id uuid not null references public.participants(id) on delete cascade,
  origin text not null,
  destination text not null,
  origin_key text not null,
  destination_key text not null,
  label text not null default '',
  distance text not null,
  unique (participant_id, origin_key, destination_key)
);
create table public.mileage_logs (
  note_id uuid primary key references public.service_notes(id),
  participant_id uuid not null references public.participants(id),
  worker_id uuid not null references public.workers(id),
  service_date date not null,
  worker_identity jsonb not null,
  participant_identity jsonb not null,
  trips jsonb not null,
  worker_signature text not null,
  worker_signed_at timestamptz not null,
  worker_signed_by uuid not null,
  cle_name text,
  cle_signature text,
  cle_signed_at timestamptz,
  cle_signed_by uuid,
  cle_delivery_email text,
  signed_pdf text,
  delivery_status text not null default 'not_sent'
    check (delivery_status in ('not_sent', 'sending', 'sent')),
  delivery_started_at timestamptz,
  delivered_at timestamptz,
  delivery_id text
);
create index mileage_logs_participant on public.mileage_logs(participant_id, worker_signed_at desc);
create index mileage_approved_routes on public.mileage_logs(participant_id, service_date desc, cle_signed_at desc)
  where cle_signed_at is not null;
alter table public.mileage_participants enable row level security;
alter table public.mileage_workers enable row level security;
alter table public.mileage_drafts enable row level security;
alter table public.mileage_saved_routes enable row level security;
alter table public.mileage_logs enable row level security;
revoke all on public.mileage_participants, public.mileage_workers, public.mileage_drafts, public.mileage_logs from public, anon, authenticated;
grant select, insert, update, delete on public.mileage_participants, public.mileage_workers, public.mileage_drafts, public.mileage_logs to service_role;
revoke all on public.mileage_saved_routes from public, anon, authenticated;
grant select, insert, update, delete on public.mileage_saved_routes to service_role;

-- Return only an address and worker-entered distance for an approved route.
-- Keep each direction separate, never reveal who recorded it or its purpose.
create function public.dreamnote_mileage_route_suggestions(
  p_participant_id uuid, p_worker_id uuid, p_user_id uuid, p_origin text, p_destination text
) returns table (destination text, distance text, matches_destination boolean, saved boolean, label text, from_approved_log boolean)
language sql stable security invoker set search_path = '' as $$
  with allowed as (
    select p.id from public.participants p
    join public.mileage_participants mp on mp.participant_id = p.id and mp.enabled
    join public.worker_participants a on a.participant_id = p.id and a.worker_id = p_worker_id
    join public.workers w on w.id = a.worker_id and w.active and w.auth_user_id = p_user_id
    join public.mileage_workers mw on mw.workspace_id = p.workspace_id and mw.worker_id = w.id
    where p.id = p_participant_id and p.active
  ), ranked as (
    select distinct on (dest_key)
      t.trip->>'destination' as address,
      coalesce(t.trip->>'reportedDistance', nullif(t.trip->>'miles', '0')) as reported_distance,
      dest_key, l.service_date, l.cle_signed_at, l.note_id, t.position
    from public.mileage_logs l
    cross join lateral jsonb_array_elements(l.trips) with ordinality as t(trip, position)
    cross join lateral (
      select lower(btrim(regexp_replace(t.trip->>'destination', '[[:space:]]+', ' ', 'g'))) as dest_key
    ) normalized
    where l.participant_id in (select id from allowed)
      and l.cle_signed_at is not null
      and dest_key <> ''
      and lower(btrim(regexp_replace(t.trip->>'origin', '[[:space:]]+', ' ', 'g')))
        = lower(btrim(regexp_replace(p_origin, '[[:space:]]+', ' ', 'g')))
    order by dest_key, l.service_date desc, l.cle_signed_at desc, l.note_id, t.position desc
  ), recent as (
    select * from ranked order by service_date desc, cle_signed_at desc, note_id, position desc limit 10
  ), result as (
    select r.*, false as behind_recent from recent r
    union all
    select r.*, true as behind_recent from ranked r
      where r.dest_key = lower(btrim(regexp_replace(p_destination, '[[:space:]]+', ' ', 'g')))
        and not exists (select 1 from recent newer where newer.dest_key = r.dest_key)
  ), options as (
    select r.address, r.reported_distance as distance, r.dest_key, false as saved, '' as label,
      true as from_approved_log, r.behind_recent, r.service_date, r.cle_signed_at, r.note_id, r.position
    from result r
    union all
    select s.destination, coalesce(r.reported_distance, s.distance), s.destination_key, true, s.label,
      r.reported_distance is not null, false, null, null, null, null
    from public.mileage_saved_routes s
    left join ranked r on s.destination_key = r.dest_key
    where s.participant_id in (select id from allowed)
      and s.origin_key = lower(btrim(regexp_replace(p_origin, '[[:space:]]+', ' ', 'g')))
  )
  select o.address, o.distance, o.dest_key = lower(btrim(regexp_replace(p_destination, '[[:space:]]+', ' ', 'g'))),
    o.saved, o.label, o.from_approved_log
    from options o order by o.saved, o.behind_recent, o.service_date desc, o.cle_signed_at desc, o.note_id, o.position desc, o.label, o.address;
$$;
revoke all on function public.dreamnote_mileage_route_suggestions(uuid, uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.dreamnote_mileage_route_suggestions(uuid, uuid, uuid, text, text) to service_role;

create function public.dreamnote_save_mileage_draft(
  p_note_id uuid, p_participant_id uuid, p_worker_id uuid, p_trips jsonb
) returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  perform 1 from public.service_notes n where n.id = p_note_id and n.status = 'draft'
    and n.worker_id = p_worker_id and n.participant_id = p_participant_id for update;
  if not found or jsonb_typeof(p_trips) is distinct from 'array' or jsonb_array_length(p_trips) > 8 then
    return false;
  end if;
  if jsonb_array_length(p_trips) = 0 then
    delete from public.mileage_drafts where note_id = p_note_id;
  else
    insert into public.mileage_drafts(note_id, trips) values (p_note_id, p_trips)
      on conflict (note_id) do update set trips = excluded.trips;
  end if;
  return true;
end;
$$;
revoke all on function public.dreamnote_save_mileage_draft(uuid, uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.dreamnote_save_mileage_draft(uuid, uuid, uuid, jsonb) to service_role;

create function public.dreamnote_submit_note_with_mileage(
  p_note_id uuid, p_participant_id uuid, p_worker_id uuid, p_user_id uuid,
  p_completed date, p_signed_at timestamptz, p_late_reason text,
  p_signature text, p_trips jsonb
) returns table (id uuid, date_completed date, signed_at timestamptz)
language plpgsql security invoker set search_path = '' as $$
declare
  v_note public.service_notes%rowtype;
  v_participant public.mileage_participants%rowtype;
  v_worker public.mileage_workers%rowtype;
begin
  select * into strict v_participant from public.mileage_participants
    where participant_id = p_participant_id and enabled for share;
  select mw.* into strict v_worker from public.mileage_workers mw
    join public.participants p on p.workspace_id = mw.workspace_id
    where mw.worker_id = p_worker_id and p.id = p_participant_id for share of mw;
  select n.* into strict v_note from public.service_notes n
    where n.id = p_note_id and n.status = 'draft'
      and n.worker_id = p_worker_id and n.participant_id = p_participant_id for update;
  if v_note.worker_signature_mode is distinct from 'draw'
     or v_note.worker_drawn_signature is distinct from p_signature
     or v_note.shift_date is distinct from v_note.shift_end_date
     or v_note.service is null or v_note.service not in ('In-Home and Community Supports',
        'In-Home and Community Supports Enhanced', 'Day Respite', '15-Minute Respite')
     or not exists (select 1 from public.worker_participants a
        join public.workers w on w.id = a.worker_id
        join public.participants p on p.id = a.participant_id
        where a.worker_id = p_worker_id and a.participant_id = p_participant_id
          and w.auth_user_id = p_user_id and w.active and p.active)
     or jsonb_typeof(p_trips) is distinct from 'array'
     or jsonb_array_length(p_trips) not between 1 and 8 then
    raise exception 'Mileage no longer matches the signed draft';
  end if;
  insert into public.mileage_logs
    (note_id, participant_id, worker_id, service_date, worker_identity,
     participant_identity, trips, worker_signature, worker_signed_at, worker_signed_by)
  values (p_note_id, p_participant_id, p_worker_id, v_note.shift_date,
    jsonb_build_object('first_name', v_worker.first_name, 'last_name', v_worker.last_name, 'ppl_id', v_worker.ppl_id),
    jsonb_build_object('first_name', v_participant.first_name, 'last_name', v_participant.last_name, 'ppl_id', v_participant.ppl_id),
    p_trips, p_signature, p_signed_at, p_user_id);
  return query update public.service_notes n
    set status = 'submitted', date_completed = p_completed, signed_at = p_signed_at,
        signed_by_user_id = p_user_id, signature_attested = true, late_submission_reason = p_late_reason
    where n.id = p_note_id returning n.id, n.date_completed, n.signed_at;
end;
$$;
revoke all on function public.dreamnote_submit_note_with_mileage(uuid, uuid, uuid, uuid, date, timestamptz, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.dreamnote_submit_note_with_mileage(uuid, uuid, uuid, uuid, date, timestamptz, text, text, jsonb) to service_role;

create function public.dreamnote_cleanup_mileage_draft() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.mileage_drafts where note_id = new.id;
  return new;
end;
$$;
revoke all on function public.dreamnote_cleanup_mileage_draft() from public, anon, authenticated;
grant execute on function public.dreamnote_cleanup_mileage_draft() to service_role;
create trigger dreamnote_cleanup_mileage_draft after update of status on public.service_notes
  for each row when (old.status = 'draft' and new.status = 'submitted')
  execute function public.dreamnote_cleanup_mileage_draft();

commit;
