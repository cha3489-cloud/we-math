-- SOLAPI Kakao AlimTalk adapter support for the parent-message outbox. Additive; the live provider
-- stays disabled unless every Edge Function gate passes (see docs/solapi-alimtalk.md).
--
-- Boundary:
--   * SOLAPI has no verified provider idempotency key. A live attempt whose outcome is ambiguous is
--     never re-sent: outcome 'unknown' and an expired live lease both close the message as
--     status 'failed' / failure_code 'manual_reconcile' (visible in the existing manual follow-up queue).
--   * Live selection claims ONLY queued daily_report rows of the exact internal template version 1,
--     whose template is approved at that version, whose approved revision/body hash still match, whose
--     canonical student name and lesson date exist, and whose frozen recipient is on the caller's
--     allowlist. Every other queued row (attendance, makeup, other versions, non-allowlisted
--     recipients) is left queued, unclaimed and unmodified for its own dispatcher path.
--   * A guardian share token is issued in the same transaction as the claim, only for a claimed row.
--     Admin-issued shares are never revoked here; only an earlier, provably unsent dispatcher share of
--     the same message is revoked on a re-claim.
--   * The generic claim no longer accepts the live provider name.
--   * Delivery receipts are matched by the provider message id persisted at acceptance, are
--     duplicate-safe, and never regress a terminal attempt.
--   * No credentials, phone numbers, names, bodies or tokens are written to audit rows.

-- ── provider message ids are unique per live provider ───────────────────────
create unique index message_delivery_attempts_live_provider_request_key
  on public.message_delivery_attempts (provider_request_id)
  where provider = 'kakao_alimtalk' and provider_request_id is not null;

-- ── dispatcher-owned share links ────────────────────────────────────────────
alter table private.daily_report_shares
  add column issued_via text not null default 'admin' check (issued_via in ('admin', 'dispatcher'));
alter table private.daily_report_shares alter column created_by drop not null;
alter table private.daily_report_shares
  add constraint daily_report_shares_issuer_check check ((issued_via = 'admin') = (created_by is not null));

-- Same rules as 20261208000000, with the issuer included in the immutable identity.
create or replace function private.guard_daily_report_share()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_message public.parent_messages%rowtype;
begin
  if tg_op in ('DELETE', 'TRUNCATE') then
    raise exception 'daily report share history is immutable' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    select * into v_message from public.parent_messages where id = new.message_id;
    if v_message.id is null or v_message.message_type <> 'daily_report'
       or v_message.status not in ('approved', 'queued', 'sent', 'delivered', 'failed')
       or v_message.approved_at is null
       or v_message.daily_report_revision is distinct from new.revision
       or v_message.daily_report_body_hash is distinct from new.body_hash then
      raise exception 'approved daily report revision required' using errcode = '23514';
    end if;
    new.revoked_at := null;
    new.use_count := 0;
    new.first_used_at := null;
    new.last_used_at := null;
    return new;
  end if;
  if (new.id, new.message_id, new.revision, new.body_hash, new.token_hash, new.expires_at, new.created_by, new.created_at, new.issued_via)
     is distinct from (old.id, old.message_id, old.revision, old.body_hash, old.token_hash, old.expires_at, old.created_by, old.created_at, old.issued_via) then
    raise exception 'daily report share identity is immutable' using errcode = '42501';
  end if;
  if old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at then
    raise exception 'daily report share revocation is final' using errcode = '23514';
  end if;
  if new.use_count < old.use_count then
    raise exception 'daily report share use count cannot go backwards' using errcode = '23514';
  end if;
  return new;
end;
$$;

-- ── manual reconciliation helper ────────────────────────────────────────────
-- Closes every open requested attempt of a message whose live provider outcome is unknown.
create function private.mark_manual_reconcile_at(p_message_id uuid, p_result_code text, p_now timestamptz)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.message_delivery_attempts
    set status = 'failed', result_code = p_result_code, completed_at = p_now
    where message_id = p_message_id and status = 'requested';
  update public.parent_messages
    set status = 'failed', failed_at = p_now, failure_code = 'manual_reconcile', dispatch_locked_until = null
    where id = p_message_id and status = 'queued';
end;
$$;

-- ── generic (dry-run) claim ─────────────────────────────────────────────────
-- Same as 20261115010000 except: only the dry_run provider may use it, and a message whose expired
-- open attempt belongs to a live provider goes to manual reconciliation instead of being re-claimed.
create or replace function private.claim_parent_messages_at(p_provider text, p_limit integer, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_message public.parent_messages%rowtype;
  v_attempt integer;
  v_body text;
  v_link text;
  v_phone text;
  v_nonce text;
  v_lease timestamptz := p_now + interval '5 minutes';
  v_claims jsonb := '[]'::jsonb;
begin
  if p_provider is distinct from 'dry_run' then raise exception 'invalid provider' using errcode = '22023'; end if;
  perform private.begin_trusted('service');
  for v_message in
    select m.* from public.parent_messages m
    where m.status = 'queued' and (m.dispatch_locked_until is null or m.dispatch_locked_until < p_now)
    order by queued_at, id
    limit least(greatest(coalesce(p_limit, 20), 1), 100)
    for update skip locked
  loop
    if exists (select 1 from public.message_delivery_attempts
               where message_id = v_message.id and status = 'requested' and provider <> 'dry_run') then
      perform private.mark_manual_reconcile_at(v_message.id, 'lease_expired_unknown', p_now);
      continue;
    end if;
    update public.message_delivery_attempts
      set status = 'failed', result_code = 'lease_expired', completed_at = p_now
      where message_id = v_message.id and status = 'requested';
    select coalesce(max(attempt_no), 0) + 1 into v_attempt from public.message_delivery_attempts where message_id = v_message.id;
    if v_attempt > 3 then
      update public.parent_messages set status = 'failed', failed_at = p_now, failure_code = 'retry_exhausted', dispatch_locked_until = null where id = v_message.id;
      continue;
    end if;
    v_body := v_message.rendered_body;
    if v_message.message_type = 'makeup_offer' then
      v_link := private.makeup_selection_url(v_message.makeup_offer_batch_id);
      if v_link is null then
        update public.parent_messages set status = 'cancelled', cancelled_at = p_now, dispatch_locked_until = null where id = v_message.id;
        continue;
      end if;
      v_body := replace(v_body, '#{선택링크}', v_link);
    end if;
    v_nonce := private.random_token();
    insert into public.message_delivery_attempts (message_id, provider, attempt_no, requested_at, lease_expires_at)
      values (v_message.id, p_provider, v_attempt, p_now, v_lease);
    insert into private.parent_message_claims (message_id, attempt_no, nonce_hash, lease_expires_at)
      values (v_message.id, v_attempt, private.token_hash(v_nonce), v_lease);
    update public.parent_messages set dispatch_locked_until = v_lease where id = v_message.id;
    select phone into v_phone from private.parent_message_recipients where message_id = v_message.id;
    v_claims := v_claims || jsonb_build_array(jsonb_build_object(
      'message_id', v_message.id, 'attempt_no', v_attempt, 'claim_nonce', v_nonce, 'lease_expires_at', v_lease,
      'template_code', v_message.template_code, 'template_version', v_message.template_version,
      'body', v_body, 'recipient_phone', v_phone, 'idempotency_key', v_message.idempotency_key
    ));
  end loop;
  perform private.end_trusted();
  return v_claims;
end;
$$;

-- ── live daily report claim ─────────────────────────────────────────────────
create function private.claim_solapi_daily_reports_at(
  p_template_code text, p_template_version integer, p_allowlist text[], p_limit integer, p_now timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_allow text[];
  v_message public.parent_messages%rowtype;
  v_attempt integer;
  v_phone text;
  v_name text;
  v_lesson date;
  v_nonce text;
  v_token text;
  v_revoked integer;
  v_lease timestamptz := p_now + interval '5 minutes';
  v_expires timestamptz := p_now + interval '14 days';
  v_claims jsonb := '[]'::jsonb;
begin
  -- The first release maps exactly one internal template/version to the approved Kakao template.
  if p_template_code is distinct from 'daily_report' or p_template_version is distinct from 1 then
    raise exception 'unsupported template mapping' using errcode = '22023';
  end if;
  if p_now is null then raise exception 'time required' using errcode = '22023'; end if;
  select coalesce(array_agg(distinct d), '{}'::text[]) into v_allow
    from (select regexp_replace(x, '[^0-9]', '', 'g') d from unnest(coalesce(p_allowlist, '{}'::text[])) x) s
    where d ~ '^01[016789][0-9]{7,8}$';
  if cardinality(v_allow) = 0 then return '[]'::jsonb; end if;

  perform private.begin_trusted('service');
  for v_message in
    select m.* from public.parent_messages m
      join public.message_templates t on t.template_code = m.template_code
      join private.parent_message_recipients r on r.message_id = m.id
      join public.session_checkins c on c.id = m.session_checkin_id
      join public.students st on st.id = m.student_id
    where m.status = 'queued'
      and (m.dispatch_locked_until is null or m.dispatch_locked_until < p_now)
      and m.message_type = 'daily_report'
      and m.template_code = p_template_code
      and m.template_version = p_template_version
      and t.approved and t.template_version = m.template_version
      and m.approved_at is not null
      and m.daily_report_body_hash = private.daily_report_hash(m.rendered_body)
      and regexp_replace(r.phone, '[^0-9]', '', 'g') = any(v_allow)
      and c.student_id = m.student_id
      and c.lesson_date is not null
      and btrim(coalesce(st.name, '')) <> ''
    order by m.queued_at, m.id
    limit least(greatest(coalesce(p_limit, 10), 1), 50)
    for update of m skip locked
  loop
    if exists (select 1 from public.message_delivery_attempts
               where message_id = v_message.id and status = 'requested' and provider <> 'dry_run') then
      -- The previous live owner may have been accepted by the provider without a recorded result.
      perform private.mark_manual_reconcile_at(v_message.id, 'lease_expired_unknown', p_now);
      continue;
    end if;
    update public.message_delivery_attempts
      set status = 'failed', result_code = 'lease_expired', completed_at = p_now
      where message_id = v_message.id and status = 'requested';
    select coalesce(max(attempt_no), 0) + 1 into v_attempt from public.message_delivery_attempts where message_id = v_message.id;
    if v_attempt > 3 then
      update public.parent_messages set status = 'failed', failed_at = p_now, failure_code = 'retry_exhausted', dispatch_locked_until = null where id = v_message.id;
      continue;
    end if;

    v_nonce := private.random_token();
    insert into public.message_delivery_attempts (message_id, provider, attempt_no, requested_at, lease_expires_at)
      values (v_message.id, 'kakao_alimtalk', v_attempt, p_now, v_lease);
    insert into private.parent_message_claims (message_id, attempt_no, nonce_hash, lease_expires_at)
      values (v_message.id, v_attempt, private.token_hash(v_nonce), v_lease);
    update public.parent_messages set dispatch_locked_until = v_lease where id = v_message.id;

    -- Earlier dispatcher tokens of this message were never delivered (a re-claim only follows a
    -- provably-not-accepted result). Admin-issued shares are left untouched.
    update private.daily_report_shares set revoked_at = p_now
      where message_id = v_message.id and issued_via = 'dispatcher' and revoked_at is null;
    get diagnostics v_revoked = row_count;
    v_token := private.daily_report_share_new_token();
    if not private.daily_report_share_token_valid(v_token) then
      raise exception 'share token generation failed' using errcode = 'XX000';
    end if;
    insert into private.daily_report_shares (message_id, revision, body_hash, token_hash, expires_at, created_by, created_at, issued_via)
      values (v_message.id, v_message.daily_report_revision, v_message.daily_report_body_hash,
              private.daily_report_share_token_hash(v_token), v_expires, null, p_now, 'dispatcher');
    insert into public.operations_audit (entity, entity_id, action, before_data, after_data, actor_id, actor_kind, occurred_at)
    values ('daily_report_share', v_message.id, 'INSERT', null, jsonb_build_object(
      'event', 'share_issued_for_dispatch', 'revision', v_message.daily_report_revision,
      'body_hash', v_message.daily_report_body_hash, 'expires_at', v_expires, 'attempt_no', v_attempt,
      'revoked_previous_dispatch', v_revoked
    ), null, 'service', p_now);

    select r.phone into v_phone from private.parent_message_recipients r where r.message_id = v_message.id;
    select st.name, c.lesson_date into v_name, v_lesson
      from public.students st, public.session_checkins c
      where st.id = v_message.student_id and c.id = v_message.session_checkin_id;
    v_claims := v_claims || jsonb_build_array(jsonb_build_object(
      'message_id', v_message.id, 'attempt_no', v_attempt, 'claim_nonce', v_nonce, 'lease_expires_at', v_lease,
      'template_code', v_message.template_code, 'template_version', v_message.template_version,
      'recipient_phone', v_phone, 'student_name', v_name, 'lesson_date', v_lesson, 'report_token', v_token
    ));
  end loop;
  perform private.end_trusted();
  return v_claims;
end;
$$;

create function public.service_claim_solapi_daily_reports(
  p_template_code text, p_template_version integer, p_allowlist text[], p_limit integer default 10
)
returns jsonb
language sql
security definer
set search_path = ''
as $$ select private.claim_solapi_daily_reports_at(p_template_code, p_template_version, p_allowlist, p_limit, now()) $$;

-- ── delivery result recording ───────────────────────────────────────────────
-- Same as 20261115010000 plus outcome 'unknown': the provider may have accepted the message, so the
-- attempt is closed (keeping a provider id if one is known) and the message goes to manual
-- reconciliation. It is never re-claimed.
create or replace function private.record_delivery_result_at(
  p_message_id uuid,
  p_attempt_no integer,
  p_claim_nonce text,
  p_outcome text,
  p_result_code text,
  p_provider_request_id text,
  p_dry_run boolean,
  p_now timestamptz
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_message public.parent_messages%rowtype;
  v_attempt public.message_delivery_attempts%rowtype;
  v_claim private.parent_message_claims%rowtype;
  v_target text;
  v_code text := left(p_result_code, 80);
  v_request text := left(p_provider_request_id, 120);
  v_status text;
begin
  if p_outcome not in ('sent', 'delivered', 'failed', 'retryable', 'unknown') then raise exception 'invalid outcome' using errcode = '22023'; end if;
  if coalesce(p_claim_nonce, '') !~ '^[0-9a-f]{64}$' then
    raise exception 'delivery attempt ownership changed' using errcode = '40001';
  end if;
  select * into v_message from public.parent_messages where id = p_message_id for update;
  select * into v_claim from private.parent_message_claims where message_id = p_message_id and attempt_no = p_attempt_no;
  if v_message.id is null or v_claim.message_id is null or v_claim.nonce_hash <> private.token_hash(p_claim_nonce) then
    raise exception 'delivery attempt ownership changed' using errcode = '40001';
  end if;
  if exists (select 1 from public.message_delivery_attempts where message_id = p_message_id and attempt_no > p_attempt_no) then
    raise exception 'delivery attempt ownership changed' using errcode = '40001';
  end if;
  select * into v_attempt from public.message_delivery_attempts where message_id = p_message_id and attempt_no = p_attempt_no for update;
  v_target := case p_outcome when 'sent' then 'accepted' when 'delivered' then 'delivered' else 'failed' end;
  if v_attempt.status <> 'requested' then
    if v_attempt.status = v_target and v_attempt.provider_request_id is not distinct from v_request
       and v_attempt.result_code is not distinct from v_code then
      return v_message.status;
    end if;
    raise exception 'delivery attempt state changed' using errcode = '40001';
  end if;
  if p_now > v_claim.lease_expires_at then
    raise exception 'delivery lease expired' using errcode = '40001';
  end if;
  if v_target = 'accepted' and v_request is null then
    raise exception 'provider request id required for an accepted send' using errcode = '22023';
  end if;
  if p_outcome in ('failed', 'retryable') then
    v_request := null;
  end if;

  perform private.begin_trusted('service');
  update public.message_delivery_attempts
    set status = v_target, result_code = v_code, provider_request_id = v_request,
        accepted_at = case when v_target in ('accepted', 'delivered') then p_now else null end,
        completed_at = case when v_target in ('delivered', 'failed') then p_now else null end
    where id = v_attempt.id;

  if p_outcome = 'sent' and v_message.status = 'queued' then
    update public.parent_messages set status = 'sent', sent_at = p_now, dry_run = coalesce(p_dry_run, false), dispatch_locked_until = null where id = p_message_id;
  elsif p_outcome = 'delivered' and v_message.status in ('queued', 'sent') then
    if v_message.status = 'queued' then
      update public.parent_messages set status = 'sent', sent_at = p_now, dry_run = coalesce(p_dry_run, false) where id = p_message_id;
    end if;
    update public.parent_messages set status = 'delivered', delivered_at = p_now, dispatch_locked_until = null where id = p_message_id;
  elsif p_outcome = 'failed' and v_message.status in ('queued', 'sent') then
    update public.parent_messages set status = 'failed', failed_at = p_now, failure_code = coalesce(v_code, 'provider_failed'), dispatch_locked_until = null where id = p_message_id;
  elsif p_outcome = 'unknown' and v_message.status = 'queued' then
    update public.parent_messages set status = 'failed', failed_at = p_now, failure_code = 'manual_reconcile', dispatch_locked_until = null where id = p_message_id;
  elsif p_outcome = 'retryable' and v_message.status = 'queued' then
    if p_attempt_no >= 3 then
      update public.parent_messages set status = 'failed', failed_at = p_now, failure_code = 'retry_exhausted', dispatch_locked_until = null where id = p_message_id;
    else
      update public.parent_messages set dispatch_locked_until = null where id = p_message_id;
    end if;
  end if;
  select status into v_status from public.parent_messages where id = p_message_id;
  perform private.end_trusted();
  return v_status;
end;
$$;

-- ── delivery receipts (SOLAPI webhook) ──────────────────────────────────────
-- Returns a fixed code: 'recorded' | 'duplicate' | 'ignored_terminal' | 'unmatched'.
create function private.record_solapi_receipt_at(p_provider_message_id text, p_outcome text, p_result_code text, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_attempt_id uuid;
  v_message_id uuid;
  v_message public.parent_messages%rowtype;
  v_attempt public.message_delivery_attempts%rowtype;
  v_code text := case when p_result_code ~ '^[A-Za-z0-9_]{1,40}$' then p_result_code else null end;
begin
  if p_outcome is null or p_outcome not in ('delivered', 'failed') then raise exception 'invalid receipt outcome' using errcode = '22023'; end if;
  if coalesce(p_provider_message_id, '') !~ '^[A-Za-z0-9_-]{1,120}$' then return 'unmatched'; end if;
  select id, message_id into v_attempt_id, v_message_id from public.message_delivery_attempts
    where provider = 'kakao_alimtalk' and provider_request_id = p_provider_message_id;
  if v_attempt_id is null then return 'unmatched'; end if;
  -- Lock order matches record_delivery_result_at: message first, then attempt.
  select * into v_message from public.parent_messages where id = v_message_id for update;
  select * into v_attempt from public.message_delivery_attempts where id = v_attempt_id for update;
  if v_attempt.status in ('delivered', 'failed') then
    if v_attempt.status = p_outcome and v_attempt.accepted_at is not null then return 'duplicate'; end if;
    return 'ignored_terminal';
  end if;
  if v_attempt.status <> 'accepted' then return 'ignored_terminal'; end if;

  perform private.begin_trusted('service');
  update public.message_delivery_attempts
    set status = p_outcome, completed_at = p_now, result_code = coalesce(v_code, result_code)
    where id = v_attempt.id;
  if v_message.status = 'sent' and p_outcome = 'delivered' then
    update public.parent_messages set status = 'delivered', delivered_at = p_now where id = v_message.id;
  elsif v_message.status = 'sent' and p_outcome = 'failed' then
    update public.parent_messages set status = 'failed', failed_at = p_now, failure_code = coalesce(v_code, 'provider_failed') where id = v_message.id;
  end if;
  perform private.end_trusted();
  return 'recorded';
end;
$$;

create function public.service_record_solapi_receipt(p_provider_message_id text, p_outcome text, p_result_code text default null)
returns text
language sql
security definer
set search_path = ''
as $$ select private.record_solapi_receipt_at(p_provider_message_id, p_outcome, p_result_code, now()) $$;

-- ── privileges ──────────────────────────────────────────────────────────────
-- service_role only for the two new service RPCs; every private helper is unreachable.
do $$
declare
  fn text;
  r text;
begin
  foreach fn in array array[
    'public.service_claim_solapi_daily_reports(text, integer, text[], integer)',
    'public.service_record_solapi_receipt(text, text, text)'
  ] loop
    execute 'revoke all on function ' || fn || ' from public';
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute 'revoke all on function ' || fn || ' from ' || r; end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute 'grant execute on function ' || fn || ' to service_role';
    end if;
  end loop;
  for fn in
    select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'private'
  loop
    execute 'revoke all on function ' || fn || ' from public';
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute 'revoke all on function ' || fn || ' from ' || r; end if;
    end loop;
  end loop;
end;
$$;
