-- Closing (archiving) old assignments: hidden from the student and from the admin's overdue/review
-- queues, but never deleted — submissions and feedback stay, and an admin can restore them.
alter table public.assignments add column archived_at timestamptz, add column archived_by uuid references public.profiles(id);
create index assignments_archived_idx on public.assignments(archived_at) where archived_at is not null;

-- Students no longer see archived assignments; admins still see everything.
do $$
begin
  -- Only where the portal policy exists (hosted); the test harness has no portal RLS policies.
  if exists (select 1 from pg_policy where polrelid='public.assignments'::regclass and polname='students read assigned work') then
    drop policy "students read assigned work" on public.assignments;
    create policy "students read assigned work" on public.assignments for select to authenticated
      using ((student_id = auth.uid() and archived_at is null and public.is_active_user()) or public.is_admin());
  end if;
end $$;

-- Archive/restore specific assignments.
create function public.admin_set_assignments_archived(p_ids uuid[], p_archived boolean)
returns integer language plpgsql security definer set search_path='' as $$
declare v_count integer;
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode='42501'; end if;
  if p_ids is null or coalesce(array_length(p_ids,1),0)=0 or array_length(p_ids,1)>200 or p_archived is null then
    raise exception 'invalid request' using errcode='22023'; end if;
  update public.assignments set archived_at = case when p_archived then now() else null end,
    archived_by = case when p_archived then auth.uid() else null end
  where id = any(p_ids) and (archived_at is null) = p_archived;
  get diagnostics v_count = row_count;
  return v_count;
end $$;

-- Archive every never-submitted assignment whose due date is before the given day (KST).
create function public.admin_archive_unsubmitted_before(p_before date)
returns integer language plpgsql security definer set search_path='' as $$
declare v_count integer;
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode='42501'; end if;
  if p_before is null or p_before > private.kst_today() then raise exception 'invalid date' using errcode='22023'; end if;
  update public.assignments a set archived_at = now(), archived_by = auth.uid()
  where a.archived_at is null and a.due_at is not null and a.due_at < (p_before::timestamp at time zone 'Asia/Seoul')
    and not exists (select 1 from public.submissions s where s.assignment_id = a.id);
  get diagnostics v_count = row_count;
  return v_count;
end $$;

revoke all on function public.admin_set_assignments_archived(uuid[],boolean) from public,anon,authenticated,service_role;
grant execute on function public.admin_set_assignments_archived(uuid[],boolean) to authenticated;
revoke all on function public.admin_archive_unsubmitted_before(date) from public,anon,authenticated,service_role;
grant execute on function public.admin_archive_unsubmitted_before(date) to authenticated;
