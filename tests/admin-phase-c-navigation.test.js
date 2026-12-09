// @vitest-environment jsdom
// Phase C — integrated navigation hardening through the real admin.js wiring
// (bindAdminHome + bindAdminShell + navigateTo/switchTab) with an in-memory Supabase double.
import { describe, expect, it, vi } from 'vitest';
import { adminAuthMock, adminClientMock, bootAdmin, deferred, flushAdmin, sidebarItem, uuidSequence, openQuestionRows } from './helpers/admin-app-harness.js';

vi.mock('../src/portal/client.js', async () => (await import('./helpers/admin-app-harness.js')).adminClientMock());
vi.mock('../src/auth.js', async () => (await import('./helpers/admin-app-harness.js')).adminAuthMock());
void adminClientMock; void adminAuthMock;

describe('Phase C — mobile navigation and home-return focus', () => {
  it('moves focus out of the closed mobile drawer to the destination heading after a menu choice', async () => {
    const { byId } = await bootAdmin({ mobile: true });
    byId('adminMenuToggle').click();
    expect(byId('adminSidebar').hasAttribute('inert')).toBe(false);
    const item = sidebarItem('학생 명단');
    item.focus();
    item.click();
    await flushAdmin();
    expect(byId('studentsSection').hidden).toBe(false);
    expect(byId('adminSidebar').hasAttribute('inert')).toBe(true);
    expect(document.activeElement.closest('[inert]')).toBeNull();
    expect(document.activeElement).toBe(byId('adminViewTitle'));
    expect(byId('adminViewTitle').textContent).toBe('학생 명단');
  });

  it('returns to the freshly rendered home launcher by action key after the home refreshes', async () => {
    const { byId } = await bootAdmin({ configure: (fake) => { fake.tables.questions = openQuestionRows(2); } });
    const launcher = document.querySelector('[data-home-action="questions"] button');
    expect(launcher).not.toBeNull();
    launcher.focus();
    launcher.click();
    await flushAdmin();
    expect(byId('questionsSection').hidden).toBe(false);
    byId('adminViewBack').click();
    await flushAdmin();
    const fresh = document.querySelector('[data-home-action="questions"] button');
    expect(fresh).not.toBeNull();
    expect(fresh).not.toBe(launcher);
    expect(document.activeElement).toBe(fresh);
  });

  it('falls back to the home heading when the launcher no longer exists after refresh', async () => {
    const { fake, byId } = await bootAdmin({ configure: (f) => { f.tables.questions = openQuestionRows(2); } });
    document.querySelector('[data-home-action="questions"] button').click();
    await flushAdmin();
    fake.tables.questions = [];
    byId('adminViewBack').click();
    await flushAdmin();
    expect(document.querySelector('[data-home-action="questions"] button')).toBeNull();
    expect(document.activeElement).toBe(byId('adminViewTitle'));
    expect(byId('adminViewTitle').textContent).toBe('전체 지표');
  });
});

const studentRow = (id, name, { school = '', status = 'active', course = '' } = {}) => ({
  id, name, status, grade: '중2', school, is_test_data: false, account_profile_id: null, registered_on: '2026-12-01', note: '',
  guardians: [], enrollments: course ? [{ status: 'active', enrolled_on: '2026-12-01', ended_on: null, courses: { name: course }, class_groups: { name: 'A반' } }] : [],
});
const registryNames = () => [...document.querySelectorAll('#studentRegistryRows .student-registry-name')].map((node) => node.firstChild.textContent.trim());
const topbarSearch = (query) => {
  document.getElementById('adminStudentSearch').value = query;
  document.getElementById('adminStudentSearchForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
};
const seedStudents = (fake) => {
  fake.tables.students.push(
    studentRow('st1', '가나다', { school: '병점중', course: '공통수학' }),
    studentRow('st2', '홍학생', { school: '다른중', course: '중2 수학' }),
  );
};

describe('Phase C — topbar search uses the canonical student registry', () => {
  it('opens 학생 명단 on a freshly loaded registry, finds students without login accounts and focuses the search', async () => {
    const { fake, byId } = await bootAdmin({ configure: seedStudents });
    fake.tables.students.push(studentRow('st3', '늦게등록', { school: '병점고' }));
    const before = fake.queries.length;
    topbarSearch('늦게');
    await flushAdmin();
    expect(byId('studentsSection').hidden).toBe(false);
    expect(byId('manageSection').hidden).toBe(true);
    expect(byId('studentRegistrySearch').value).toBe('늦게');
    expect(registryNames()).toEqual(['늦게등록']);
    expect(document.activeElement).toBe(byId('studentRegistrySearch'));
    const after = fake.queries.slice(before);
    expect(after.some((q) => q.table === 'students')).toBe(true);
    expect(after.some((q) => q.table === 'profiles' || q.table === 'user_roles')).toBe(false);
  });

  it('supports the registry name/school/course filtering', async () => {
    await bootAdmin({ configure: seedStudents });
    topbarSearch('병점중');
    await flushAdmin();
    expect(registryNames()).toEqual(['가나다']);
    topbarSearch('중2 수학');
    await flushAdmin();
    expect(registryNames()).toEqual(['홍학생']);
  });

  it('replaces the previous query and resets the status filter so the match is not hidden', async () => {
    const { byId } = await bootAdmin({ configure: seedStudents });
    topbarSearch('가나다');
    await flushAdmin();
    byId('studentRegistryStatus').value = 'withdrawn';
    byId('studentRegistryStatus').dispatchEvent(new window.Event('change'));
    expect(registryNames()).toEqual([]);
    topbarSearch('홍');
    await flushAdmin();
    expect(byId('studentRegistrySearch').value).toBe('홍');
    expect(byId('studentRegistryStatus').value).toBe('');
    expect(registryNames()).toEqual(['홍학생']);
  });

  it('drops the search continuation when the operator navigated elsewhere before the registry loaded', async () => {
    const gate = deferred();
    const { fake, byId } = await bootAdmin({ configure: seedStudents });
    fake.tableHandlers.students = (q, respond) => gate.promise.then(() => respond(q));
    topbarSearch('가나다');
    await flushAdmin();
    sidebarItem('질문').click();
    gate.resolve();
    await flushAdmin();
    expect(byId('questionsSection').hidden).toBe(false);
    expect(byId('studentRegistrySearch').value).toBe('');
    expect(document.activeElement).not.toBe(byId('studentRegistrySearch'));
  });
});

describe('Phase C — registry freshness, home failure states and reachability', () => {
  it('reloads the canonical registry when entering 학생 명단', async () => {
    const { fake } = await bootAdmin({ configure: seedStudents });
    fake.tables.students.push(studentRow('st9', '새로온학생'));
    sidebarItem('학생 명단').click();
    await flushAdmin();
    expect(registryNames()).toContain('새로온학생');
  });

  it('reloads the registry before computing the home student KPIs on re-entry', async () => {
    const { fake, byId } = await bootAdmin({ configure: seedStudents });
    const enrolled = () => document.querySelector('[data-home-metric="enrolled"] .home-kpi-value').textContent;
    expect(enrolled()).toBe('2');
    fake.tables.students.push(studentRow('st9', '새로온학생'));
    sidebarItem('질문').click();
    await flushAdmin();
    byId('adminViewBack').click();
    await flushAdmin();
    expect(enrolled()).toBe('3');
  });

  it('shows a registry load failure on the home distinctly from an unconnected registry', async () => {
    const failing = await bootAdmin({ configure: (fake) => { fake.tableHandlers.students = () => ({ data: null, error: { message: 'network down' } }); } });
    const card = () => document.querySelector('[data-home-metric="enrolled"]');
    expect(card().dataset.state).toBe('error');
    expect(failing.byId('adminHomeStudentsNote').textContent).toContain('불러오지 못했습니다');
    const missing = await bootAdmin({ configure: (fake) => {
      fake.tableHandlers.students = () => ({ data: null, error: { code: 'PGRST205', message: "Could not find the table 'public.students' in the schema cache" } });
    } });
    expect(card().dataset.state).toBe('unavailable');
    expect(missing.byId('adminHomeStudentsNote').textContent).not.toContain('불러오지 못했습니다');
  });

  // The legacy KPI counts the inbox population itself; a row that cannot prove its account link
  // makes that population unprovable (formerly: a head count that came back null).
  it('shows the open-question KPI as unknown when a question cannot prove its account link', async () => {
    await bootAdmin({ configure: (fake) => {
      fake.tables.questions = openQuestionRows(2).map((row, index) => (index ? { ...row, profiles: { name: row.profiles.name } } : row));
    } });
    expect(document.querySelector('[data-home-metric="questions"]').dataset.state).toBe('invalid');
    expect(document.querySelector('[data-home-action="questions"]').textContent).not.toContain('완료');
  });

  it('keeps 학생별 학습상태 reachable from the home when nothing needs action', async () => {
    const { byId } = await bootAdmin();
    expect(document.querySelector('[data-home-action="students"] button')).toBeNull();
    const link = document.querySelector('#adminDashboard [data-admin-view="manage"][data-admin-target="students"]');
    expect(link).not.toBeNull();
    link.click();
    await flushAdmin();
    expect(byId('manageSection').hidden).toBe(false);
    expect(byId('studentStatusSection').hidden).toBe(false);
    expect(byId('adminViewTitle').textContent).toBe('학생별 학습상태');
  });

  it('keeps 학생별 학습상태 reachable from the home when the summary load fails', async () => {
    const { byId } = await bootAdmin({ configure: (fake) => { fake.tableHandlers.assignments = () => ({ data: null, error: { message: 'boom' } }); } });
    expect(document.querySelector('[data-home-metric="studentsNeedingAction"]').dataset.state).toBe('error');
    const link = document.querySelector('#adminDashboard [data-admin-view="manage"][data-admin-target="students"]');
    link.click();
    await flushAdmin();
    expect(byId('studentStatusSection').hidden).toBe(false);
  });
});

// Learning rows carry the profile UUID and the declared registry link (unlinked here), as
// admin.js selects them; identity is never the display name.
const profileIds = new Map();
const profileIdOf = (name) => {
  if (!profileIds.has(name)) profileIds.set(name, '00000000-0000-4000-8000-' + String(profileIds.size + 1).padStart(12, '0'));
  return profileIds.get(name);
};
// Canonical ids (UUIDs in creation order), keyed by the readable fixture key.
const assignmentUuid = uuidSequence(1);
const submissionUuid = uuidSequence(2);
const submittedAssignment = (id, name, files = ['admin/first.png', 'admin/second.png']) => ({
  id: assignmentUuid(id), title: `${name} 과제`, due_at: null,
  student_id: profileIdOf(name),
  profiles: { name, suspended_at: null, students: null },
  submissions: [{ id: submissionUuid(id), attempt_no: 1, status: 'submitted', body: '풀이', file_paths: files, submitted_at: '2026-12-08T01:00:00Z', reviewed_at: null }],
});
const queueNames = () => [...document.querySelectorAll('#queue .queue-row strong')].map((node) => node.textContent);

describe('Phase C — submission review freshness and lifecycle', () => {
  it('reloads the queue on entry so a submission created after login is visible immediately', async () => {
    const { fake, byId } = await bootAdmin();
    expect(queueNames()).toEqual([]);
    fake.tables.assignments.push(submittedAssignment('as-new', '새학생'));
    sidebarItem('제출 검토').click();
    await flushAdmin();
    expect(byId('reviewSection').hidden).toBe(false);
    expect(queueNames()).toEqual(['새학생']);
    expect(byId('queueEmpty').hidden).toBe(true);
  });

  it('does not publish a queue load that finishes after the operator already left review', async () => {
    const gate = deferred();
    const { fake, byId } = await bootAdmin();
    fake.tables.assignments.push(submittedAssignment('as-late', '늦은학생'));
    fake.tableHandlers.assignments = (q, respond) => gate.promise.then(() => respond(q));
    sidebarItem('제출 검토').click();
    await flushAdmin();
    sidebarItem('질문').click();
    gate.resolve();
    await flushAdmin();
    expect(byId('questionsSection').hidden).toBe(false);
    expect(queueNames()).toEqual([]);
  });

  it('does not publish the post-open queue refresh after the operator leaves review', async () => {
    const gate = deferred();
    const { fake, byId } = await bootAdmin({ configure: (f) => { f.tables.assignments.push(submittedAssignment('as1', '기존학생')); } });
    sidebarItem('제출 검토').click();
    await flushAdmin();
    expect(queueNames()).toEqual(['기존학생']);

    fake.tables.assignments.push(submittedAssignment('as-new', '늦은학생'));
    fake.tableHandlers.assignments = (q, respond) => gate.promise.then(() => respond(q));
    document.querySelector('#queue .queue-row').click();
    await flushAdmin(5);
    sidebarItem('질문').click();
    gate.resolve();
    await flushAdmin();

    expect(byId('questionsSection').hidden).toBe(false);
    expect(queueNames()).toEqual(['기존학생']);
  });

  it('clears the selected submission, drafts and signed URLs synchronously when leaving review', async () => {
    const { fake, byId } = await bootAdmin({ configure: (f) => { f.tables.assignments.push(submittedAssignment('as1', '가학생')); } });
    sidebarItem('제출 검토').click();
    await flushAdmin();
    document.querySelector('#queue .queue-row').click();
    await flushAdmin();
    expect(byId('reviewDetail').hidden).toBe(false);
    expect(byId('adminImage').getAttribute('src')).toContain('https://signed.test/admin/first.png');
    byId('overallComment').value = '총평 초안';
    byId('internalNote').value = '내부 판단';
    byId('problemRef').value = '3번';
    byId('itemComment').value = '항목 코멘트';
    sidebarItem('질문').click();
    // Synchronous: nothing stale may stay in the DOM while the next view loads.
    expect(byId('reviewDetail').hidden).toBe(true);
    expect(byId('adminImage').getAttribute('src') || '').toBe('');
    expect(byId('adminFrame').getAttribute('src') || '').toBe('');
    for (const id of ['overallComment', 'internalNote', 'problemRef', 'itemComment']) expect(byId(id).value, id).toBe('');
    expect(byId('reviewHead').textContent).toBe('');
    expect(byId('attemptBody').textContent).toBe('');
    await flushAdmin();
    sidebarItem('제출 검토').click();
    await flushAdmin();
    expect(byId('reviewDetail').hidden).toBe(true);
    expect(byId('noSelection').hidden).toBe(false);
    expect(document.querySelector('#queue .queue-row.active')).toBeNull();
    expect(fake.signedUrlCalls.length).toBe(1);
  });

  it('rejects a late signed-URL continuation after exit and re-entry', async () => {
    const { fake, byId } = await bootAdmin({ configure: (f) => { f.tables.assignments.push(submittedAssignment('as1', '가학생')); } });
    sidebarItem('제출 검토').click();
    await flushAdmin();
    document.querySelector('#queue .queue-row').click();
    await flushAdmin();
    const late = deferred();
    fake.signedUrl = () => late.promise;
    byId('imgNext').click();
    sidebarItem('질문').click();
    await flushAdmin();
    sidebarItem('제출 검토').click();
    await flushAdmin();
    late.resolve({ data: { signedUrl: 'https://signed.test/admin/second.png' }, error: null });
    await flushAdmin();
    expect(byId('adminImage').getAttribute('src') || '').toBe('');
    expect(byId('adminFrame').getAttribute('src') || '').toBe('');
    expect(byId('adminImage').hidden).toBe(true);
    expect(byId('imgIndex').textContent).toBe('');
    expect(byId('reviewDetail').hidden).toBe(true);
  });
});
