// @vitest-environment jsdom
// Phase D — review mutation lifecycle and dismiss-view focus through the real admin.js wiring.
import { describe, expect, it, vi } from 'vitest';
import { adminAuthMock, adminClientMock, bootAdmin, deferred, flushAdmin, sidebarItem, uuidSequence } from './helpers/admin-app-harness.js';

vi.mock('../src/portal/client.js', async () => (await import('./helpers/admin-app-harness.js')).adminClientMock());
vi.mock('../src/auth.js', async () => (await import('./helpers/admin-app-harness.js')).adminAuthMock());
void adminClientMock; void adminAuthMock;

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
const submittedAssignment = (id, name, files = ['admin/first.png']) => ({
  id: assignmentUuid(id), title: `${name} 과제`, due_at: null,
  student_id: profileIdOf(name),
  profiles: { name, suspended_at: null, students: null },
  submissions: [{ id: submissionUuid(id), attempt_no: 1, status: 'submitted', body: '풀이', file_paths: files, submitted_at: '2026-12-08T01:00:00Z', reviewed_at: null }],
});
const queueNames = () => [...document.querySelectorAll('#queue .queue-row strong')].map((node) => node.textContent);
const openRow = (name) => [...document.querySelectorAll('#queue .queue-row')].find((row) => row.querySelector('strong').textContent === name).click();
const seedTwo = (fake) => { fake.tables.assignments.push(submittedAssignment('as1', '가학생'), submittedAssignment('as2', '나학생')); };

async function openReviewOf(name) {
  openRow(name);
  await flushAdmin();
}
async function leaveAndReenter(byId, reopen) {
  sidebarItem('질문').click();
  await flushAdmin();
  sidebarItem('제출 검토').click();
  await flushAdmin();
  expect(byId('reviewDetail').hidden).toBe(true);
  await openReviewOf(reopen);
  expect(byId('reviewHead').textContent).toContain(reopen);
}
const decisionButtons = (byId) => [byId('decideRevision'), byId('decideComplete')];
const decideComplete = (byId) => {
  byId('overallComment').value = '잘 풀었습니다.';
  byId('decideComplete').click();
};
const reviewCalls = (fake) => fake.rpcCalls.filter(([name]) => name === 'review_submission_v2');

const assertReachableFocus = () => {
  const active = document.activeElement;
  expect(active).not.toBe(document.body);
  expect(active.isConnected).toBe(true);
  expect(active.closest('[hidden]')).toBeNull();
  expect(active.closest('[inert]')).toBeNull();
};

describe('Phase D — dismiss-view focus', () => {
  it('returns focus to the freshly rendered home launcher after dismissing 학생별 현재 상태', async () => {
    const { byId } = await bootAdmin();
    const homeLink = () => document.querySelector('#adminDashboard [data-admin-view="manage"][data-admin-target="students"]');
    homeLink().focus();
    homeLink().click();
    await flushAdmin();
    const dismiss = byId('studentStatusSection').querySelector('[data-admin-dismiss-view]');
    dismiss.focus();
    dismiss.click();
    await flushAdmin();
    expect(byId('adminDashboard').hidden).toBe(false);
    expect(byId('manageSection').hidden).toBe(true);
    expect(document.activeElement).toBe(homeLink());
    assertReachableFocus();
  });

  it('returns focus to the remembered sidebar launcher after dismissing 오늘 후속 확인', async () => {
    const { byId } = await bootAdmin();
    const launcher = document.querySelector('#adminSidebar [data-admin-view="manage"][data-admin-target="action"]');
    launcher.focus();
    launcher.click();
    await flushAdmin();
    expect(byId('actionSection').hidden).toBe(false);
    const dismiss = byId('actionSection').querySelector('[data-admin-dismiss-view]');
    dismiss.focus();
    dismiss.click();
    await flushAdmin();
    expect(document.activeElement).toBe(launcher);
    assertReachableFocus();
  });

  it('falls back to the visible home heading when the launcher is unreachable (mobile drawer)', async () => {
    const { byId } = await bootAdmin({ mobile: true });
    byId('adminMenuToggle').click();
    document.querySelector('#adminSidebar [data-admin-view="manage"][data-admin-target="action"]').click();
    await flushAdmin();
    const dismiss = byId('actionSection').querySelector('[data-admin-dismiss-view]');
    dismiss.focus();
    dismiss.click();
    await flushAdmin();
    expect(document.activeElement).toBe(byId('adminViewTitle'));
    expect(byId('adminViewTitle').textContent).toBe('전체 지표');
    assertReachableFocus();
  });
});

describe('Phase D — internal-note save lifecycle', () => {
  for (const reopen of ['가학생', '나학생']) {
    for (const [label, outcome] of [
      ['success', { data: null, error: null }],
      ['failure', { data: null, error: { message: '메모 저장 실패 원문' } }],
    ]) {
      it(`never publishes a stale note ${label} after exit and re-entry to ${reopen}`, async () => {
        const { fake, byId } = await bootAdmin({ configure: seedTwo });
        sidebarItem('제출 검토').click();
        await flushAdmin();
        await openReviewOf('가학생');
        const stale = deferred();
        fake.rpcHandlers.upsert_review_internal_note = () => stale.promise;
        byId('internalNote').value = '이전 메모';
        byId('saveInternalNote').click();
        await flushAdmin(3);
        expect(byId('saveInternalNote').disabled).toBe(true);

        await leaveAndReenter(byId, reopen);
        // The new workspace is not stuck behind the old in-flight save.
        expect(byId('saveInternalNote').disabled).toBe(false);
        // A new save in the new workspace owns the button now.
        const fresh = deferred();
        fake.rpcHandlers.upsert_review_internal_note = () => fresh.promise;
        byId('internalNote').value = '새 메모';
        byId('saveInternalNote').click();
        await flushAdmin(3);
        expect(byId('saveInternalNote').disabled).toBe(true);

        stale.resolve(outcome);
        await flushAdmin();
        expect(byId('internalNoteStatus').textContent).toBe('');
        expect(byId('reviewError').textContent).toBe('');
        expect(byId('saveInternalNote').disabled).toBe(true);
        expect(byId('internalNote').value).toBe('새 메모');
        expect(byId('reviewHead').textContent).toContain(reopen);

        fresh.resolve({ data: null, error: null });
        await flushAdmin();
        expect(byId('internalNoteStatus').textContent).toBe('메모를 저장했습니다.');
        expect(byId('saveInternalNote').disabled).toBe(false);
      });
    }
  }

  it('does not publish a note result after leaving review without re-entering', async () => {
    const { fake, byId } = await bootAdmin({ configure: seedTwo });
    sidebarItem('제출 검토').click();
    await flushAdmin();
    await openReviewOf('가학생');
    const stale = deferred();
    fake.rpcHandlers.upsert_review_internal_note = () => stale.promise;
    byId('internalNote').value = '이전 메모';
    byId('saveInternalNote').click();
    await flushAdmin(3);
    sidebarItem('질문').click();
    await flushAdmin();
    stale.resolve({ data: null, error: { message: '메모 저장 실패 원문' } });
    await flushAdmin();
    expect(byId('reviewError').textContent).toBe('');
    expect(byId('internalNoteStatus').textContent).toBe('');
  });
});

describe('Phase D — review decision lifecycle', () => {
  for (const reopen of ['가학생', '나학생']) {
    for (const [label, outcome] of [
      ['success', { data: null, error: null }],
      ['failure', { data: null, error: { message: '확정 실패 원문' } }],
      ['already reviewed', { data: null, error: { message: 'submission not reviewable' } }],
    ]) {
      it(`never lets a stale decision ${label} alter the re-entered ${reopen} workspace`, async () => {
        const { fake, byId } = await bootAdmin({ configure: seedTwo });
        sidebarItem('제출 검토').click();
        await flushAdmin();
        await openReviewOf('가학생');
        const stale = deferred();
        fake.rpcHandlers.review_submission_v2 = () => stale.promise;
        decideComplete(byId);
        await flushAdmin(5);
        expect(reviewCalls(fake)).toHaveLength(1);
        for (const button of decisionButtons(byId)) expect(button.disabled).toBe(true);

        await leaveAndReenter(byId, reopen);
        // processing/disabled state is not stuck for the new workspace.
        for (const button of decisionButtons(byId)) expect(button.disabled).toBe(false);
        // A new decision in the new workspace owns the buttons now.
        const fresh = deferred();
        fake.rpcHandlers.review_submission_v2 = () => fresh.promise;
        decideComplete(byId);
        await flushAdmin(5);
        expect(reviewCalls(fake)).toHaveLength(2);
        for (const button of decisionButtons(byId)) expect(button.disabled).toBe(true);
        const signedBefore = fake.signedUrlCalls.length;
        const queueBefore = queueNames();

        stale.resolve(outcome);
        await flushAdmin();
        expect(byId('reviewDetail').hidden).toBe(false);
        expect(byId('reviewHead').textContent).toContain(reopen);
        expect(byId('reviewError').textContent).toBe('');
        expect(byId('adminError').textContent).toBe('');
        for (const button of decisionButtons(byId)) expect(button.disabled).toBe(true);
        expect(fake.signedUrlCalls.length).toBe(signedBefore);
        expect(queueNames()).toEqual(queueBefore);
      });
    }
  }

  it('does not refresh the queue or open the next item for a decision that settles after leaving review', async () => {
    const { fake, byId } = await bootAdmin({ configure: seedTwo });
    sidebarItem('제출 검토').click();
    await flushAdmin();
    await openReviewOf('가학생');
    const stale = deferred();
    fake.rpcHandlers.review_submission_v2 = () => stale.promise;
    decideComplete(byId);
    await flushAdmin(5);
    sidebarItem('질문').click();
    await flushAdmin();
    fake.tables.assignments.push(submittedAssignment('as3', '늦은학생'));
    const queueBefore = queueNames();
    const signedBefore = fake.signedUrlCalls.length;
    stale.resolve({ data: null, error: null });
    await flushAdmin();
    expect(byId('questionsSection').hidden).toBe(false);
    expect(queueNames()).toEqual(queueBefore);
    expect(fake.signedUrlCalls.length).toBe(signedBefore);
    expect(byId('reviewDetail').hidden).toBe(true);
    expect(byId('reviewError').textContent).toBe('');
  });

  it('does not publish a Notion sync failure that lands after the operator left review', async () => {
    const { fake, byId } = await bootAdmin({ configure: seedTwo });
    sidebarItem('제출 검토').click();
    await flushAdmin();
    await openReviewOf('가학생');
    const sync = deferred();
    fake.invoke = (name) => (name === 'notion-learning-sync' ? sync.promise : Promise.resolve({}));
    decideComplete(byId);
    await flushAdmin(5);
    sidebarItem('질문').click();
    await flushAdmin();
    sync.reject(new Error('notion down'));
    await flushAdmin();
    expect(byId('adminError').textContent).toBe('');
  });

  it('still reports a Notion sync failure for the decision that owns the workspace', async () => {
    const { fake, byId } = await bootAdmin({ configure: seedTwo });
    sidebarItem('제출 검토').click();
    await flushAdmin();
    await openReviewOf('가학생');
    fake.invoke = (name) => (name === 'notion-learning-sync' ? Promise.reject(new Error('notion down')) : Promise.resolve({}));
    decideComplete(byId);
    await flushAdmin();
    expect(byId('adminError').textContent).toContain('Notion 학습기록 동기화는 실패했습니다');
  });

  it('still completes the current decision, refreshes the queue and opens the next item', async () => {
    const { fake, byId } = await bootAdmin({ configure: seedTwo });
    sidebarItem('제출 검토').click();
    await flushAdmin();
    await openReviewOf('가학생');
    fake.rpcHandlers.review_submission_v2 = () => {
      fake.tables.assignments.splice(0, 1);
      return { data: null, error: null };
    };
    decideComplete(byId);
    await flushAdmin();
    expect(byId('reviewHead').textContent).toContain('나학생');
    expect(queueNames()).toEqual(['나학생']);
    for (const button of decisionButtons(byId)) expect(button.disabled).toBe(false);
  });
});
