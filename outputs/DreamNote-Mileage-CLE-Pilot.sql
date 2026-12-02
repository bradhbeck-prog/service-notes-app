-- Apply after DreamNote-Transportation-Mileage.sql and DreamNote-CLE-Account-Names.sql.
begin;

alter table public.participant_cle_contact_names
  add column ppl_id text check (ppl_id ~ '^[a-zA-Z0-9-]{1,30}$');

create function public.dreamnote_set_cle_mileage_contact(
  p_participant_id uuid, p_workspace_id uuid, p_cle_email text, p_cle_auth_user_id uuid, p_name text, p_ppl_id text
) returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  if not public.dreamnote_set_cle_printed_name(p_participant_id, p_workspace_id, p_cle_email, p_cle_auth_user_id, p_name) then
    return false;
  end if;
  update public.participant_cle_contact_names set ppl_id = p_ppl_id where participant_id = p_participant_id;
  return true;
end;
$$;

-- Enrollment and worker activation succeed together; turning worker
-- entry off keeps the roster and previously saved logs available.
grant insert on public.mileage_pilot_participants to service_role;
create function public.dreamnote_admin_set_mileage(p_participant_id uuid, p_admin_id uuid, p_enabled boolean)
returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  perform 1 from public.participants p
    join public.workspace_memberships m on m.workspace_id = p.workspace_id
    where p.id = p_participant_id and p.active and m.user_id = p_admin_id and m.active
      and m.role in ('owner', 'admin') for share of p, m;
  if not found then return false; end if;
  if p_enabled is null then
    perform 1 from public.mileage_participants where participant_id = p_participant_id for share;
  else
    update public.mileage_participants set enabled = p_enabled where participant_id = p_participant_id;
  end if;
  if not found then return false; end if;
  if p_enabled is not false then
    insert into public.mileage_pilot_participants (participant_id) values (p_participant_id) on conflict do nothing;
  end if;
  return true;
end;
$$;

create table public.mileage_cle_logs (
  id uuid primary key,
  participant_id uuid not null references public.participants(id),
  service_date date not null,
  claimant_name text not null,
  claimant_ppl_id text not null,
  participant_identity jsonb not null,
  trips jsonb not null check (jsonb_array_length(trips) between 1 and 8),
  cle_signature text not null,
  cle_signed_at timestamptz not null,
  cle_signed_by uuid not null,
  signed_pdf text not null
);
create index mileage_cle_logs_history on public.mileage_cle_logs(participant_id, cle_signed_at desc, id);
alter table public.mileage_cle_logs enable row level security;
revoke all on public.mileage_cle_logs from public, anon, authenticated;
grant select, insert on public.mileage_cle_logs to service_role;

-- No fake worker, service note, or worker signature is created.
-- Recheck the linked CLE, verified profile, and roster when writing the
-- immutable claim. Return whether this request ID was inserted.
create function public.dreamnote_create_cle_mileage(
  p_id uuid, p_participant_id uuid, p_user_id uuid, p_service_date date,
  p_name text, p_ppl_id text, p_participant_identity jsonb, p_trips jsonb,
  p_signature text, p_signed_at timestamptz, p_pdf text
) returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  perform 1 from public.participants p
    join public.mileage_pilot_participants r on r.participant_id = p.id
    join public.mileage_participants setup on setup.participant_id = p.id
    join public.participant_cle_contact_names c on c.participant_id = p.id
    where p.id = p_participant_id and p.active and p.cle_auth_user_id = p_user_id
      and c.cle_auth_user_id = p_user_id
      and c.cle_email is not distinct from nullif(lower(btrim(p.cle_email)), '')
      and c.printed_name = p_name and c.ppl_id = p_ppl_id
      and jsonb_build_object('first_name', setup.first_name, 'last_name', setup.last_name, 'ppl_id', setup.ppl_id) = p_participant_identity
      and p_service_date <= (now() at time zone 'America/New_York')::date
    for share of p, setup, c;
  if not found then return false; end if;
  insert into public.mileage_cle_logs(id, participant_id, service_date, claimant_name, claimant_ppl_id,
    participant_identity, trips, cle_signature, cle_signed_at, cle_signed_by, signed_pdf)
  values (p_id, p_participant_id, p_service_date, p_name, p_ppl_id, p_participant_identity, p_trips,
    p_signature, p_signed_at, p_user_id, p_pdf)
  on conflict (id) do nothing;
  return found;
end;
$$;

create view public.mileage_signed_history with (security_invoker = true) as
  select note_id, participant_id, 'worker'::text as source, service_date,
    concat_ws(' ', worker_identity->>'first_name', worker_identity->>'last_name') as claimant_name,
    trips, cle_signed_at, delivery_status, cle_signed_by
  from public.mileage_logs where cle_signed_at is not null
  union all
  select id, participant_id, 'cle'::text, service_date, claimant_name, trips, cle_signed_at, 'not_sent'::text, cle_signed_by
  from public.mileage_cle_logs;
revoke all on public.mileage_signed_history from public, anon, authenticated;
grant select on public.mileage_signed_history to service_role;

-- Only the authenticated participant's CLE route calls this private lookup.
create function public.dreamnote_cle_mileage_route_suggestions(p_participant_id uuid, p_user_id uuid, p_origin text, p_destination text)
returns table (destination text, distance text, matches_destination boolean, saved boolean, label text, from_history boolean)
language sql stable security invoker set search_path = '' as $$
  with keys as (
    select lower(btrim(regexp_replace(p_origin, '[[:space:]]+', ' ', 'g'))) as pickup,
      lower(btrim(regexp_replace(p_destination, '[[:space:]]+', ' ', 'g'))) as dropoff
  ), ranked as (
    select distinct on (dest_key) t.trip->>'destination' as address,
      coalesce(t.trip->>'reportedDistance', nullif(t.trip->>'miles', '0')) as distance, dest_key, h.service_date, h.cle_signed_at
    from public.mileage_signed_history h
    cross join lateral jsonb_array_elements(h.trips) with ordinality as t(trip, position)
    cross join lateral (select lower(btrim(regexp_replace(t.trip->>'destination', '[[:space:]]+', ' ', 'g'))) as dest_key) k
    where h.participant_id = p_participant_id and (h.source = 'worker' or h.cle_signed_by = p_user_id) and dest_key <> ''
      and lower(btrim(regexp_replace(t.trip->>'origin', '[[:space:]]+', ' ', 'g'))) = (select pickup from keys)
    order by dest_key, h.service_date desc, h.cle_signed_at desc, h.note_id, t.position desc
  ), recent as (
    select * from ranked order by service_date desc, cle_signed_at desc, dest_key limit 10
  ), choices as (
    select r.address, r.distance, r.dest_key, false as saved, '' as label, true as from_history,
      r.service_date, r.cle_signed_at, false as outside_recent from recent r
    union all
    select r.address, r.distance, r.dest_key, false, '', true, r.service_date, r.cle_signed_at, true
      from ranked r where r.dest_key = (select dropoff from keys) and not exists (select 1 from recent a where a.dest_key = r.dest_key)
    union all
    select s.destination, coalesce(r.distance, s.distance), s.destination_key, true, s.label, r.distance is not null, null, null, false
      from public.mileage_saved_routes s left join ranked r on r.dest_key = s.destination_key
      where s.participant_id = p_participant_id and s.origin_key = (select pickup from keys)
  )
  select c.address, c.distance, c.dest_key = (select dropoff from keys), c.saved, c.label, c.from_history
    from choices c order by c.saved, c.outside_recent, c.service_date desc, c.cle_signed_at desc, c.label, c.dest_key;
$$;

revoke all on function public.dreamnote_set_cle_mileage_contact(uuid, uuid, text, uuid, text, text),
  public.dreamnote_admin_set_mileage(uuid, uuid, boolean),
  public.dreamnote_cle_mileage_route_suggestions(uuid, uuid, text, text),
  public.dreamnote_create_cle_mileage(uuid, uuid, uuid, date, text, text, jsonb, jsonb, text, timestamptz, text)
  from public, anon, authenticated;
grant execute on function public.dreamnote_set_cle_mileage_contact(uuid, uuid, text, uuid, text, text),
  public.dreamnote_admin_set_mileage(uuid, uuid, boolean),
  public.dreamnote_cle_mileage_route_suggestions(uuid, uuid, text, text),
  public.dreamnote_create_cle_mileage(uuid, uuid, uuid, date, text, text, jsonb, jsonb, text, timestamptz, text)
  to service_role;

commit;
