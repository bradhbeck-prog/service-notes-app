-- Run after the mileage migration on projects already using mileage.
begin;

create table public.participant_cle_contact_names (
  participant_id uuid primary key references public.participants(id) on delete cascade,
  printed_name text not null check (char_length(btrim(printed_name)) between 2 and 130),
  cle_email text,
  cle_auth_user_id uuid,
  check (cle_email is not null or cle_auth_user_id is not null)
);
alter table public.participant_cle_contact_names enable row level security;
revoke all on public.participant_cle_contact_names from public, anon, authenticated;
grant select, insert, update, delete on public.participant_cle_contact_names to service_role;

-- Preserve existing defaults only when their CLE is still the current signer.
insert into public.participant_cle_contact_names (participant_id, printed_name, cle_email, cle_auth_user_id)
select p.id, m.cle_printed_name, nullif(lower(btrim(p.cle_email)), ''), p.cle_auth_user_id
from public.mileage_participants m join public.participants p on p.id = m.participant_id
where m.cle_printed_name is not null and m.cle_signer_user_id = p.cle_auth_user_id;

create function public.dreamnote_set_cle_printed_name(
  p_participant_id uuid, p_workspace_id uuid, p_cle_email text, p_cle_auth_user_id uuid, p_name text
) returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  v_email text;
  v_user uuid;
begin
  select nullif(lower(btrim(p.cle_email)), ''), p.cle_auth_user_id into v_email, v_user
  from public.participants p
  where p.id = p_participant_id and p.workspace_id = p_workspace_id and p.active for share;
  if not found or v_email is distinct from nullif(lower(btrim(p_cle_email)), '')
    or v_user is distinct from p_cle_auth_user_id or (v_email is null and v_user is null) then
    return false;
  end if;
  if p_name is null or btrim(p_name) = '' then
    delete from public.participant_cle_contact_names where participant_id = p_participant_id;
  else
    insert into public.participant_cle_contact_names (participant_id, printed_name, cle_email, cle_auth_user_id)
    values (p_participant_id, btrim(p_name), v_email, v_user)
    on conflict (participant_id) do update set printed_name = excluded.printed_name,
      cle_email = excluded.cle_email, cle_auth_user_id = excluded.cle_auth_user_id;
  end if;
  return true;
end;
$$;
revoke all on function public.dreamnote_set_cle_printed_name(uuid, uuid, text, uuid, text) from public, anon, authenticated;
grant execute on function public.dreamnote_set_cle_printed_name(uuid, uuid, text, uuid, text) to service_role;

-- Carry a pending name forward only when that same email is linked for the
-- first time. Never carry an old name to a changed email or replacement CLE.
create function public.dreamnote_bind_cle_printed_name() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if old.cle_auth_user_id is null and new.cle_auth_user_id is not null
    and lower(btrim(old.cle_email)) = lower(btrim(new.cle_email)) then
    update public.participant_cle_contact_names set cle_auth_user_id = new.cle_auth_user_id
    where participant_id = new.id and cle_auth_user_id is null and cle_email = lower(btrim(new.cle_email));
  end if;
  return new;
end;
$$;
revoke all on function public.dreamnote_bind_cle_printed_name() from public, anon, authenticated;
grant execute on function public.dreamnote_bind_cle_printed_name() to service_role;
create trigger dreamnote_bind_cle_printed_name after update of cle_auth_user_id on public.participants
  for each row when (old.cle_auth_user_id is distinct from new.cle_auth_user_id)
  execute function public.dreamnote_bind_cle_printed_name();

commit;
