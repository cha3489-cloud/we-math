-- Number-only kiosk transition. Explicit check_in/check_out remain supported for admin and
-- compatibility callers; the public kiosk uses auto. An active check-in can only auto-check-out
-- from 30 minutes before its own scheduled end through the existing six-hour post-session window.
create or replace function private.kiosk_attendance_at(
  p_device_token text,
  p_action text,
  p_code_verifier text,
  p_now timestamptz,
  p_ip text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_device_id uuid;
  v_ip_key text := case when coalesce(p_ip, '') = '' then null else 'ip:' || private.token_hash(p_ip) end;
  v_keys text[];
  v_student public.students%rowtype;
  v_record public.attendance_records%rowtype;
  v_session public.class_sessions%rowtype;
  v_status text;
  v_candidate_count integer;
begin
  if p_action not in ('auto', 'check_in', 'check_out') then
    return jsonb_build_object('result', 'not_found');
  end if;

  select id into v_device_id from public.academy_devices
    where token_hash = private.token_hash(p_device_token) and status = 'active' and device_kind = 'kiosk';
  if v_device_id is null then
    if v_ip_key is not null then
      if private.kiosk_is_limited(array[v_ip_key], p_now) then return jsonb_build_object('result', 'rate_limited'); end if;
      perform private.kiosk_note_failure(array[v_ip_key], p_now);
    end if;
    return jsonb_build_object('result', 'device_not_registered');
  end if;

  v_keys := array_remove(array['device:' || v_device_id::text, v_ip_key], null);
  if private.kiosk_is_limited(v_keys, p_now) then
    return jsonb_build_object('result', 'rate_limited');
  end if;
  update public.academy_devices set last_seen_at = p_now where id = v_device_id;

  if coalesce(p_code_verifier, '') !~ '^[0-9a-f]{64}$' then
    perform private.kiosk_note_failure(v_keys, p_now);
    return jsonb_build_object('result', 'not_found');
  end if;

  v_keys := array_append(v_keys, 'code:' || p_code_verifier);
  if private.kiosk_is_limited(v_keys, p_now) then
    return jsonb_build_object('result', 'rate_limited');
  end if;

  select st.* into v_student
    from public.student_attendance_codes c
    join public.students st on st.id = c.student_id
    where c.code_verifier = p_code_verifier and c.active and st.status in ('active', 'returning');
  if v_student.id is null then
    perform private.kiosk_note_failure(v_keys, p_now);
    return jsonb_build_object('result', 'not_found');
  end if;

  -- Serialize kiosk transitions for one student without taking a student row lock before the
  -- established attendance -> student trigger order. The transaction advisory lock makes duplicate
  -- kiosk requests converge without participating in that row-lock cycle.
  perform pg_advisory_xact_lock(hashtextextended(v_student.id::text, 20261209));
  perform private.begin_trusted('kiosk', v_device_id);

  if p_action = 'auto' then
    select count(*) into v_candidate_count
      from public.attendance_records r
      join public.class_sessions s on s.id = r.class_session_id
      where r.student_id = v_student.id
        and r.status in ('present', 'late')
        and r.checked_in_at is not null
        and r.checked_out_at is null
        and s.status = 'scheduled'
        and p_now between s.starts_at - interval '90 minutes' and s.ends_at + interval '6 hours';
    if v_candidate_count > 1 then
      perform private.end_trusted();
      return jsonb_build_object('result', 'needs_staff');
    end if;
    -- Lock the most recent still-active attendance before considering any new session. This makes
    -- retries idempotent and prevents overlapping same-day sessions from turning a repeat into a
    -- second check-in. The session window is the existing checkout window.
    select r.* into v_record
      from public.attendance_records r
      join public.class_sessions s on s.id = r.class_session_id
      where r.student_id = v_student.id
        and r.status in ('present', 'late')
        and r.checked_in_at is not null
        and r.checked_out_at is null
        and s.status = 'scheduled'
        and p_now between s.starts_at - interval '90 minutes' and s.ends_at + interval '6 hours'
      order by s.starts_at desc, r.id
      limit 1
      for update of r;
    if v_record.id is not null then
      select * into v_session from public.class_sessions where id = v_record.class_session_id;
      if p_now < v_session.ends_at - interval '30 minutes' then
        perform private.end_trusted();
        return jsonb_build_object('result', 'already_checked_in', 'status', v_record.status,
          'student_label', public.kiosk_mask_name(v_student.name), 'at', v_record.checked_in_at);
      end if;
      update public.attendance_records
        set checked_out_at = greatest(p_now, v_record.checked_in_at), checkout_source = 'kiosk'
        where id = v_record.id and checked_out_at is null;
      perform private.end_trusted();
      return jsonb_build_object('result', 'checked_out',
        'student_label', public.kiosk_mask_name(v_student.name), 'at', greatest(p_now, v_record.checked_in_at));
    end if;

    -- Treat the first two minutes after a successful checkout as the same physical tap/retry.
    -- Without this terminal-response window, a second class inside the 90-minute early-arrival
    -- window can consume the retry and check the student in far too early. The window is short so
    -- a genuinely separate same-day class remains available immediately afterwards.
    select r.* into v_record
      from public.attendance_records r
      join public.class_sessions s on s.id = r.class_session_id
      where r.student_id = v_student.id
        and r.status in ('present', 'late')
        and r.checked_out_at is not null
        and r.checked_out_at between p_now - interval '2 minutes' and p_now
        and s.status = 'scheduled'
      order by r.checked_out_at desc, s.starts_at desc, r.id
      limit 1;
    if v_record.id is not null then
      perform private.end_trusted();
      return jsonb_build_object('result', 'already_checked_out',
        'student_label', public.kiosk_mask_name(v_student.name), 'at', v_record.checked_out_at);
    end if;

    -- No active attendance: choose only an untouched scheduled record. Checked-out records from an
    -- earlier same-day class cannot be selected again. Multiple current candidates are ambiguous
    -- (for example, late for one class versus early for the next), so staff must decide.
    select count(*) into v_candidate_count
      from public.attendance_records r
      join public.class_sessions s on s.id = r.class_session_id
      where r.student_id = v_student.id
        and r.status = 'scheduled'
        and r.checked_in_at is null
        and r.checked_out_at is null
        and s.status = 'scheduled'
        and p_now between s.starts_at and s.ends_at;
    if v_candidate_count > 1 then
      perform private.end_trusted();
      return jsonb_build_object('result', 'needs_staff');
    end if;
    if v_candidate_count = 0 then
      select count(*) into v_candidate_count
        from public.attendance_records r
        join public.class_sessions s on s.id = r.class_session_id
        where r.student_id = v_student.id
          and r.status = 'scheduled'
          and r.checked_in_at is null
          and r.checked_out_at is null
          and s.status = 'scheduled'
          and p_now between s.starts_at - interval '90 minutes' and s.ends_at;
      if v_candidate_count > 1 then
        perform private.end_trusted();
        return jsonb_build_object('result', 'needs_staff');
      end if;
    end if;
    select r.* into v_record
      from public.attendance_records r
      join public.class_sessions s on s.id = r.class_session_id
      where r.student_id = v_student.id
        and r.status = 'scheduled'
        and r.checked_in_at is null
        and r.checked_out_at is null
        and s.status = 'scheduled'
        and p_now between s.starts_at - interval '90 minutes' and s.ends_at
      order by case when p_now between s.starts_at and s.ends_at then 0 else 1 end,
        abs(extract(epoch from (s.starts_at - p_now))), s.starts_at, r.id
      limit 1
      for update of r;
    if v_record.id is null then
      -- A retry after a committed checkout must return the prior checkout, but only after proving
      -- there is no untouched current session to check into.
      select r.* into v_record
        from public.attendance_records r
        join public.class_sessions s on s.id = r.class_session_id
        where r.student_id = v_student.id
          and r.status in ('present', 'late')
          and r.checked_out_at is not null
          and s.status = 'scheduled'
          and p_now between s.starts_at - interval '90 minutes' and s.ends_at + interval '6 hours'
        order by r.checked_out_at desc, s.starts_at desc, r.id
        limit 1;
      if v_record.id is not null then
        perform private.end_trusted();
        return jsonb_build_object('result', 'already_checked_out',
          'student_label', public.kiosk_mask_name(v_student.name), 'at', v_record.checked_out_at);
      end if;
      perform private.end_trusted();
      return jsonb_build_object('result', 'not_found');
    end if;
    select * into v_session from public.class_sessions where id = v_record.class_session_id;
    v_status := case when p_now <= v_session.starts_at then 'present' else 'late' end;
    update public.attendance_records
      set status = v_status, checked_in_at = p_now, check_in_source = 'kiosk', check_in_device_id = v_device_id
      where id = v_record.id and status = 'scheduled' and checked_in_at is null;
    perform private.end_trusted();
    return jsonb_build_object('result', 'checked_in', 'status', v_status,
      'student_label', public.kiosk_mask_name(v_student.name), 'at', p_now);
  end if;

  if p_action = 'check_in' then
    select r.* into v_record
      from public.attendance_records r
      join public.class_sessions s on s.id = r.class_session_id
      where r.student_id = v_student.id
        and s.status = 'scheduled'
        and p_now between s.starts_at - interval '90 minutes' and s.ends_at
      order by abs(extract(epoch from (s.starts_at - p_now)))
      limit 1
      for update of r;
    if v_record.id is null then
      perform private.end_trusted();
      return jsonb_build_object('result', 'not_found');
    end if;
    if v_record.status in ('present', 'late') then
      perform private.end_trusted();
      return jsonb_build_object('result', 'already_checked_in', 'status', v_record.status,
        'student_label', public.kiosk_mask_name(v_student.name), 'at', v_record.checked_in_at);
    end if;
    if v_record.status <> 'scheduled' then
      perform private.end_trusted();
      return jsonb_build_object('result', 'needs_staff');
    end if;
    select * into v_session from public.class_sessions where id = v_record.class_session_id;
    v_status := case when p_now <= v_session.starts_at then 'present' else 'late' end;
    update public.attendance_records
      set status = v_status, checked_in_at = p_now, check_in_source = 'kiosk', check_in_device_id = v_device_id
      where id = v_record.id and status = 'scheduled';
    perform private.end_trusted();
    return jsonb_build_object('result', 'checked_in', 'status', v_status,
      'student_label', public.kiosk_mask_name(v_student.name), 'at', p_now);
  end if;

  select r.* into v_record
    from public.attendance_records r
    join public.class_sessions s on s.id = r.class_session_id
    where r.student_id = v_student.id
      and r.status in ('present', 'late')
      and p_now between s.starts_at - interval '90 minutes' and s.ends_at + interval '6 hours'
    order by (r.checked_out_at is null) desc, s.starts_at desc
    limit 1
    for update of r;
  if v_record.id is null then
    perform private.end_trusted();
    if exists (
      select 1 from public.attendance_records r
      join public.class_sessions s on s.id = r.class_session_id
      where r.student_id = v_student.id and s.status = 'scheduled'
        and p_now between s.starts_at - interval '90 minutes' and s.ends_at + interval '6 hours'
    ) then
      return jsonb_build_object('result', 'not_checked_in');
    end if;
    return jsonb_build_object('result', 'not_found');
  end if;
  if v_record.checked_out_at is not null then
    perform private.end_trusted();
    return jsonb_build_object('result', 'already_checked_out',
      'student_label', public.kiosk_mask_name(v_student.name), 'at', v_record.checked_out_at);
  end if;
  update public.attendance_records
    set checked_out_at = greatest(p_now, v_record.checked_in_at), checkout_source = 'kiosk'
    where id = v_record.id and checked_out_at is null;
  perform private.end_trusted();
  return jsonb_build_object('result', 'checked_out',
    'student_label', public.kiosk_mask_name(v_student.name), 'at', greatest(p_now, v_record.checked_in_at));
end;
$$;

revoke all on function private.kiosk_attendance_at(text, text, text, timestamptz, text) from public, anon, authenticated, service_role;
