-- Apply after DreamNote-Continuous-Service-Notes.sql and before the app release.
-- Replaces only the transactional note+mileage submission function.
begin;

create or replace function public.dreamnote_submit_note_with_mileage(
  p_note_id uuid, p_participant_id uuid, p_worker_id uuid, p_user_id uuid,
  p_completed date, p_signed_at timestamptz, p_late_reason text,
  p_signature text, p_trips jsonb
) returns table (id uuid, date_completed date, signed_at timestamptz)
language plpgsql security invoker set search_path = '' as $$
declare
  v_note public.service_notes%rowtype;
  v_participant public.mileage_participants%rowtype;
  v_worker public.mileage_workers%rowtype;
  v_dates date[];
  v_first_trip date;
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
     or v_note.shift_date is null or v_note.shift_end_date is null
     or v_note.time_in is null or v_note.time_out is null
     or v_note.shift_end_date - v_note.shift_date not between 0 and 1
     or v_note.shift_end_date + v_note.time_out::time <= v_note.shift_date + v_note.time_in::time
     or v_note.shift_end_date + v_note.time_out::time - (v_note.shift_date + v_note.time_in::time) > interval '24 hours'
     or p_completed is distinct from (p_signed_at at time zone 'America/New_York')::date
     or (v_note.service_segments is not null and not exists (
       select 1 from public.participants p where p.id = p_participant_id and p.continuous_notes_enabled
     ))
     or not exists (select 1 from public.worker_participants a
        join public.workers w on w.id = a.worker_id
        join public.participants p on p.id = a.participant_id
        where a.worker_id = p_worker_id and a.participant_id = p_participant_id
          and w.auth_user_id = p_user_id and w.active and p.active)
     or jsonb_typeof(p_trips) is distinct from 'array'
     or jsonb_array_length(p_trips) not between 1 and 8 then
    raise exception 'Mileage no longer matches the signed draft';
  end if;
  -- Restrict each trip date to a calendar day that actually contains service
  -- eligible for mileage. The end instant is exclusive (midnight is a boundary).
  select array_agg(distinct days.date) into v_dates
  from jsonb_to_recordset(coalesce(v_note.service_segments, jsonb_build_array(jsonb_build_object(
    'service', v_note.service, 'startDate', v_note.shift_date, 'startTime', v_note.time_in,
    'endDate', v_note.shift_end_date, 'endTime', v_note.time_out
  )))) as block(service text, "startDate" date, "startTime" time, "endDate" date, "endTime" time)
  cross join (values (v_note.shift_date), (v_note.shift_end_date)) as days(date)
  where block.service in ('In-Home and Community Supports', 'In-Home and Community Supports Enhanced',
      'Day Respite', '15-Minute Respite')
    and days.date >= block."startDate" and days.date::timestamp < block."endDate" + block."endTime"
    and days.date <= p_completed;

  if v_dates is null or exists (
    select 1 from jsonb_array_elements(p_trips) t(trip)
    where not exists (
      select 1 from unnest(v_dates) d(date)
      where case
        when t.trip ? 'serviceDate' then t.trip->>'serviceDate' = to_char(d.date, 'YYYY-MM-DD')
        when v_note.shift_date = v_note.shift_end_date then d.date = v_note.shift_date
        else false
      end
    )
  ) then
    raise exception 'A trip date does not match an eligible service date';
  end if;

  select min(coalesce(t.trip->>'serviceDate', to_char(v_note.shift_date, 'YYYY-MM-DD')))::date
    into v_first_trip from jsonb_array_elements(p_trips) t(trip);
  insert into public.mileage_logs
    (note_id, participant_id, worker_id, service_date, worker_identity,
     participant_identity, trips, worker_signature, worker_signed_at, worker_signed_by)
  values (p_note_id, p_participant_id, p_worker_id, v_first_trip,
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

commit;
