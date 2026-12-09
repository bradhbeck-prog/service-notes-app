begin;

alter table public.mileage_saved_routes
  add column created_by_worker_id uuid references public.workers(id) on delete set null;
create index mileage_saved_routes_worker on public.mileage_saved_routes(participant_id, created_by_worker_id)
  where created_by_worker_id is not null;

-- No backfill: older private routes may contain addresses saved with different expectations.
-- Recheck eligibility in the same transaction as any shared-route write.
create function public.dreamnote_worker_shared_mileage_route(
  p_participant_id uuid, p_worker_id uuid, p_user_id uuid, p_action text, p_route_id uuid, p_route jsonb
) returns text language plpgsql security invoker set search_path = '' as $$
declare
  legacy public.mileage_worker_saved_routes%rowtype;
begin
  perform 1 from public.participants p
    join public.mileage_pilot_participants pilot on pilot.participant_id = p.id
    join public.mileage_participants mp on mp.participant_id = p.id and mp.enabled
    join public.worker_participants a on a.participant_id = p.id and a.worker_id = p_worker_id
    join public.workers w on w.id = a.worker_id and w.active and w.auth_user_id = p_user_id
    join public.mileage_workers mw on mw.workspace_id = p.workspace_id and mw.worker_id = w.id
  where p.id = p_participant_id and p.active for share of p, mp, a, w, mw;
  if not found then return 'not_allowed'; end if;

  if p_action = 'share' then
    select * into legacy from public.mileage_worker_saved_routes
      where id = p_route_id and participant_id = p_participant_id and worker_id = p_worker_id for update;
    if not found then return 'missing'; end if;
    insert into public.mileage_saved_routes (id, participant_id, created_by_worker_id, origin, destination, origin_key, destination_key, label, distance)
      values (legacy.id, p_participant_id, p_worker_id, legacy.origin, legacy.destination, legacy.origin_key, legacy.destination_key, legacy.label, legacy.distance);
    delete from public.mileage_worker_saved_routes where id = legacy.id and participant_id = p_participant_id and worker_id = p_worker_id;
    return 'shared';
  elsif p_action = 'save' then
    if p_route_id is null then
      insert into public.mileage_saved_routes (participant_id, created_by_worker_id, origin, destination, origin_key, destination_key, label, distance)
        values (p_participant_id, p_worker_id, p_route->>'origin', p_route->>'destination', p_route->>'origin_key', p_route->>'destination_key', p_route->>'label', p_route->>'distance');
      return 'saved';
    end if;
    update public.mileage_saved_routes set origin = p_route->>'origin', destination = p_route->>'destination',
      origin_key = p_route->>'origin_key', destination_key = p_route->>'destination_key', label = p_route->>'label', distance = p_route->>'distance'
      where id = p_route_id and participant_id = p_participant_id and created_by_worker_id = p_worker_id;
    return case when found then 'saved' else 'missing' end;
  elsif p_action = 'remove' then
    delete from public.mileage_saved_routes where id = p_route_id and participant_id = p_participant_id and created_by_worker_id = p_worker_id;
    return case when found then 'removed' else 'missing' end;
  end if;
  return 'not_allowed';
end;
$$;

revoke all on function public.dreamnote_worker_shared_mileage_route(uuid, uuid, uuid, text, uuid, jsonb)
  from public, anon, authenticated;
grant execute on function public.dreamnote_worker_shared_mileage_route(uuid, uuid, uuid, text, uuid, jsonb) to service_role;
commit;
