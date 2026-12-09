-- Apply after the worker mileage and delivery failsafe migrations.
begin;

alter table public.mileage_participants add column ppl_auto_send boolean not null default false;

alter table public.mileage_worker_claims
  add column cle_delivery_email text,
  add column delivery_status text not null default 'not_sent' check (delivery_status in ('not_sent','sending','sent')),
  add column delivery_started_at timestamptz,
  add column delivered_at timestamptz,
  add column delivery_id text;
alter table public.mileage_cle_logs
  add column signed_pdf_seal text check (signed_pdf_seal ~ '^[0-9a-f]{64}$'),
  add column cle_delivery_email text,
  add column delivery_status text not null default 'not_sent' check (delivery_status in ('not_sent','sending','sent')),
  add column delivery_started_at timestamptz,
  add column delivered_at timestamptz,
  add column delivery_id text;
grant update (cle_delivery_email, delivery_status, delivery_started_at, delivered_at, delivery_id)
  on public.mileage_worker_claims to service_role;
grant update (signed_pdf_seal, cle_delivery_email, delivery_status, delivery_started_at, delivered_at, delivery_id)
  on public.mileage_cle_logs to service_role;

create function public.dreamnote_approve_worker_mileage_for_delivery(
  p_id uuid, p_participant_id uuid, p_user_id uuid, p_name text, p_signature text,
  p_signed_at timestamptz, p_pdf text, p_seal text, p_email text
) returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  if not public.dreamnote_approve_worker_mileage_claim(p_id,p_participant_id,p_user_id,p_name,p_signature,p_signed_at,p_pdf,p_seal)
    then return false; end if;
  update public.mileage_worker_claims set cle_delivery_email = p_email
    where id = p_id and participant_id = p_participant_id;
  return found;
end;
$$;

create function public.dreamnote_create_cle_mileage_for_delivery(
  p_id uuid, p_participant_id uuid, p_user_id uuid, p_service_date date, p_name text, p_ppl_id text,
  p_participant_identity jsonb, p_trips jsonb, p_signature text, p_signed_at timestamptz, p_pdf text, p_seal text, p_email text
) returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  if not public.dreamnote_create_cle_mileage(p_id,p_participant_id,p_user_id,p_service_date,p_name,p_ppl_id,
    p_participant_identity,p_trips,p_signature,p_signed_at,p_pdf) then return false; end if;
  update public.mileage_cle_logs set cle_delivery_email = p_email, signed_pdf_seal = p_seal
    where id = p_id and participant_id = p_participant_id;
  return found;
end;
$$;
revoke all on function public.dreamnote_approve_worker_mileage_for_delivery(uuid,uuid,uuid,text,text,timestamptz,text,text,text),
  public.dreamnote_create_cle_mileage_for_delivery(uuid,uuid,uuid,date,text,text,jsonb,jsonb,text,timestamptz,text,text,text)
  from public, anon, authenticated;
grant execute on function public.dreamnote_approve_worker_mileage_for_delivery(uuid,uuid,uuid,text,text,timestamptz,text,text,text),
  public.dreamnote_create_cle_mileage_for_delivery(uuid,uuid,uuid,date,text,text,jsonb,jsonb,text,timestamptz,text,text,text)
  to service_role;

create or replace view public.mileage_signed_history with (security_invoker = true) as
  select note_id, participant_id, 'worker'::text as source, service_date,
    concat_ws(' ', worker_identity->>'first_name', worker_identity->>'last_name') as claimant_name,
    trips, cle_signed_at, delivery_status, cle_signed_by
  from public.mileage_logs where cle_signed_at is not null
  union all
  select id, participant_id, 'cle'::text, service_date, claimant_name, trips, cle_signed_at, delivery_status, cle_signed_by
  from public.mileage_cle_logs
  union all
  select id, participant_id, 'worker-standalone'::text, service_date,
    concat_ws(' ', worker_identity->>'first_name', worker_identity->>'last_name'),
    trips, cle_signed_at, delivery_status, cle_signed_by
  from public.mileage_worker_claims where cle_signed_at is not null;

commit;
