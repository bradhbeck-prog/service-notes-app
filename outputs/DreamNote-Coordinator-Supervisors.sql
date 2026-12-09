begin;

-- Permissions are granted for one participant, never for an organization.
-- Existing assignments keep the same access to submitted service notes.
alter table public.support_coordinator_participants
  add column assignment_role text not null default 'coordinator'
    check (assignment_role in ('coordinator', 'supervisor')),
  add column can_view_mileage boolean not null default false;

commit;
