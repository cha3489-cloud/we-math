-- Admin-only retrieval of the current six-digit kiosk attendance number.
--
-- At-rest tradeoff: verification remains HMAC-only in public.student_attendance_codes, but the
-- current plaintext must be reversible for the academy owner. It is therefore kept only in this
-- private-schema table, outside PostgREST exposure, with every API-role privilege explicitly
-- revoked. A narrow active-admin SECURITY DEFINER RPC is the sole read path. Rotation replaces the
-- private value in the same transaction that revokes the old verifier and inserts the new one.

create table private.student_attendance_code_values (
  student_id uuid primary key references public.students(id) on delete restrict,
  attendance_code_id uuid not null unique references public.student_attendance_codes(id) on delete cascade,
  code_value text not null check (code_value ~ '^[0-9]{6}$'),
  stored_at timestamptz not null default now()
);

revoke all on table private.student_attendance_code_values from public, anon, authenticated, service_role;

-- Transaction-scoped attribution handoff. API roles cannot write this table; the sole writer is the
-- service-only SECURITY DEFINER function below. The row is removed before return and rolls back on
-- every exception, while txid_current() prevents attribution crossing concurrent transactions.
create table private.attendance_code_write_context (
  transaction_id bigint primary key,
  actor_id uuid not null references public.profiles(id) on delete restrict
);
revoke all on table private.attendance_code_write_context from public, anon, authenticated, service_role;

create or replace function private.prepare_attendance_code()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid;
begin
  select actor_id into v_actor
    from private.attendance_code_write_context
   where transaction_id = txid_current();
  if v_actor is null and private.actor_kind() = 'admin' then v_actor := auth.uid(); end if;
  if tg_op = 'INSERT' then
    new.id := gen_random_uuid();
    new.issued_at := now();
    new.created_by := v_actor;
  else
    if new.student_id is distinct from old.student_id or new.code_verifier is distinct from old.code_verifier
       or new.issued_at is distinct from old.issued_at or new.created_by is distinct from old.created_by then
      raise exception 'attendance code identity is immutable' using errcode = '42501';
    end if;
    if not old.active and new.active then
      raise exception 'revoked attendance code cannot be reactivated' using errcode = '23514';
    end if;
  end if;
  new.updated_by := v_actor;
  new.updated_at := now();
  return new;
end;
$$;

create function private.audit_attendance_code_row()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid;
begin
  select actor_id into v_actor
    from private.attendance_code_write_context
   where transaction_id = txid_current();
  if v_actor is null and private.actor_kind() = 'admin' then v_actor := auth.uid(); end if;
  insert into public.operations_audit (
    entity, entity_id, action, before_data, after_data, actor_id, actor_kind, device_id, occurred_at
  ) values (
    tg_table_name, new.id, tg_op,
    case when tg_op = 'UPDATE' then private.redact_audit(to_jsonb(old)) else null end,
    private.redact_audit(to_jsonb(new)), v_actor,
    case when v_actor is not null then 'admin' else private.actor_kind() end,
    private.trusted_device(), now()
  );
  return new;
end;
$$;
revoke all on function private.audit_attendance_code_row() from public, anon, authenticated, service_role;
drop trigger audit_student_attendance_codes on public.student_attendance_codes;
create trigger audit_student_attendance_codes after insert or update on public.student_attendance_codes
  for each row execute function private.audit_attendance_code_row();

create function public.service_issue_attendance_code(
  p_actor_id uuid,
  p_student_id uuid,
  p_code_verifier text,
  p_code text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rotating boolean;
  v_code_id uuid;
  v_issued_at timestamptz;
begin
  if not exists (
    select 1
      from public.user_roles role
      join public.profiles profile on profile.id = role.user_id
     where role.user_id = p_actor_id
       and role.role::text = 'admin'
       and profile.suspended_at is null
       and not profile.must_change_pin
  ) then
    raise exception 'admin required' using errcode = '42501';
  end if;
  if coalesce(p_code_verifier, '') !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid attendance code verifier' using errcode = '22023';
  end if;
  if coalesce(p_code, '') !~ '^[0-9]{6}$' then
    raise exception 'invalid attendance code' using errcode = '22023';
  end if;

  insert into private.attendance_code_write_context (transaction_id, actor_id)
  values (txid_current(), p_actor_id);

  perform 1 from public.students where id = p_student_id and status <> 'withdrawn' for update;
  if not found then raise exception 'student not found' using errcode = '23503'; end if;

  -- Check before mutation so a collision leaves both the verifier and retrievable value unchanged.
  if exists (select 1 from public.student_attendance_codes where code_verifier = p_code_verifier) then
    raise exception 'attendance code verifier already used' using errcode = '23505';
  end if;

  v_rotating := exists (
    select 1 from public.student_attendance_codes where student_id = p_student_id and active
  );
  update public.student_attendance_codes
     set active = false, revoked_at = now(), revoke_reason = 'rotated'
   where student_id = p_student_id and active;

  insert into public.student_attendance_codes (student_id, code_verifier, issue_kind)
  values (p_student_id, p_code_verifier, case when v_rotating then 'rotated' else 'issued' end)
  returning id, issued_at into v_code_id, v_issued_at;

  insert into private.student_attendance_code_values (
    student_id, attendance_code_id, code_value, stored_at
  ) values (p_student_id, v_code_id, p_code, now())
  on conflict (student_id) do update
    set attendance_code_id = excluded.attendance_code_id,
        code_value = excluded.code_value,
        stored_at = excluded.stored_at;

  delete from private.attendance_code_write_context where transaction_id = txid_current();

  return jsonb_build_object(
    'issue_kind', case when v_rotating then 'rotated' else 'issued' end,
    'issued_at', v_issued_at
  );
end;
$$;

create function public.admin_read_attendance_code(p_student_id uuid)
returns jsonb
language plpgsql
security definer
stable
set search_path = ''
as $$
declare
  v_code_id uuid;
  v_code text;
begin
  if auth.uid() is null or not public.is_admin() then
    raise exception 'admin required' using errcode = '42501';
  end if;

  select code.id, value.code_value into v_code_id, v_code
    from public.student_attendance_codes code
    left join private.student_attendance_code_values value
      on value.attendance_code_id = code.id
     and value.student_id = code.student_id
   where code.student_id = p_student_id
     and code.active;
  if v_code_id is null then return jsonb_build_object('state', 'none'); end if;
  if v_code is null then return jsonb_build_object('state', 'legacy_unavailable'); end if;
  return jsonb_build_object('state', 'retrievable', 'code', v_code);
end;
$$;

-- Revocation removes the only reversible copy in the same transaction.
create or replace function public.admin_revoke_attendance_code(p_student_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or not public.is_admin() then
    raise exception 'admin required' using errcode = '42501';
  end if;
  -- Match issuance lock ordering so concurrent issue/revoke operations serialize per student.
  -- Withdrawn and unknown students intentionally share the same not-found boundary.
  perform 1 from public.students where id = p_student_id and status <> 'withdrawn' for update;
  if not found then raise exception 'student not found' using errcode = '23503'; end if;
  update public.student_attendance_codes
     set active = false, revoked_at = now(), revoke_reason = 'revoked'
   where student_id = p_student_id and active;
  if not found then raise exception 'no active attendance code' using errcode = '40001'; end if;
  delete from private.student_attendance_code_values where student_id = p_student_id;
end;
$$;

-- Retire the verifier-only browser path: otherwise a current verifier could be changed without
-- atomically replacing its retrievable value. It remains callable only by the database owner.
revoke all on function public.admin_store_attendance_code_verifier(uuid, text)
  from public, anon, authenticated, service_role;

drop function if exists public.admin_issue_attendance_code(uuid, text, text);
revoke all on function public.service_issue_attendance_code(uuid, uuid, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.service_issue_attendance_code(uuid, uuid, text, text) to service_role;

revoke all on function public.admin_read_attendance_code(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.admin_read_attendance_code(uuid) to authenticated;

revoke all on function public.admin_revoke_attendance_code(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.admin_revoke_attendance_code(uuid) to authenticated;
