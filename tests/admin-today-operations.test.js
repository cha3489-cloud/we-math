import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { bindTodayOperations } from '../src/portal/kiosk-operations.js';

const root = resolve(import.meta.dirname, '..');
const adminHtml = readFileSync(resolve(root, 'admin/index.html'), 'utf8');
const kioskOperationsJs = readFileSync(resolve(root, 'src/portal/kiosk-operations.js'), 'utf8');
const NOW = new Date('2099-11-16T07:30:00.000Z');
const flush = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };

const snapshot = () => ({
  sessions: [
    { attendance_id: 'r1', student_id: 's1', student_name: '<i>가나다</i>', grade: '중2', class_name: '반A', starts_at: '2099-11-16T07:00:00.000Z', ends_at: '2099-11-16T08:30:00.000Z', session_status: 'scheduled', missing_after_minutes: 15, status: 'scheduled', checked_in_at: null, checked_out_at: null, open_followups: ['missing'], exception: null, plan_status: null, messages: [] },
    { attendance_id: 'r2', student_id: 's2', student_name: '라마바', grade: '중1', class_name: '반A', starts_at: '2099-11-16T07:00:00.000Z', ends_at: '2099-11-16T08:30:00.000Z', session_status: 'scheduled', missing_after_minutes: 15, status: 'late', checked_in_at: '2099-11-16T07:05:00.000Z', checked_out_at: null, open_followups: [], exception: null, plan_status: 'published', messages: [{ type: 'late', status: 'sent', dry_run: true }] },
    { attendance_id: 'r3', student_id: 's3', student_name: '사아자', grade: '중3', class_name: '반A', starts_at: '2099-11-16T07:00:00.000Z', ends_at: '2099-11-16T08:30:00.000Z', session_status: 'scheduled', missing_after_minutes: 15, status: 'scheduled', checked_in_at: null, checked_out_at: null, open_followups: [], exception: { id: 'e1', type: 'planned_absence', status: 'active' }, plan_status: null, messages: [] },
  ],
  failed_messages: [{ id: 'm1', student_name: '차카타', message_type: 'absent', failure_code: 'retry_exhausted', manual_followup_at: null }],
  makeup_drafts: [{ batch_id: 'b1', student_name: '사아자', origin: 'planned_absence', status: 'draft', options: [1, 2, 3].map((n) => ({ id: 'o' + n, starts_at: `2099-11-1${6 + n}T07:00:00.000Z`, ends_at: `2099-11-1${6 + n}T08:00:00.000Z`, sort_order: n })) }],
});

function setup({ rpc = {}, issueAttendanceCode, readAttendanceCode, copyText, students = [], snapshotAsOf } = {}) {
  const dom = new JSDOM(adminHtml, { pretendToBeVisual: true });
  const { document } = dom.window;
  const calls = [];
  const responses = {
    admin_run_attendance_followups: { data: {}, error: null },
    admin_today_operations: { data: snapshot(), error: null },
    ...rpc,
  };
  const client = {
    rpc: vi.fn(async (name, args) => {
      calls.push([name, args]);
      const r = responses[name];
      return typeof r === 'function' ? r(args) : (r ?? { data: null, error: null });
    }),
    from: vi.fn((table) => {
      const builder = { select: () => builder, eq: () => builder, order: () => builder, then: (resolveFn) => resolveFn({ data: table === 'students' ? students : [], error: null }) };
      return builder;
    }),
  };
  const ops = bindTodayOperations(document, { client, issueAttendanceCode, readAttendanceCode, copyText, isCurrent: () => true, now: () => NOW, snapshotAsOf: snapshotAsOf || (() => null) });
  return { document, client, calls, ops, responses };
}
const $ = (d, id) => d.getElementById(id);
const countOf = (d, key) => d.querySelector(`[data-bucket="${key}"] .today-ops-count`).textContent;
const cardButton = (d, label) => [...d.querySelectorAll('#todayOpsList button')].find((b) => b.textContent === label);
// The six-digit number may only ever appear in #todayOpsSecret.
const noRawCode = (d, code) => {
  for (const id of ['todayOpsResult', 'todayOpsError', 'todayOpsList', 'todayOpsCounts', 'todayOpsCodeCopy', 'todayOpsCodeIssue', 'adminError']) {
    expect(($(d, id)?.textContent) ?? '').not.toContain(code);
  }
};

describe('admin today operations', () => {
  it('creates one individual attendance session from a student selection without asking for a class', async () => {
    const { document, client, calls } = setup({
      students: [
        { id: 's-active', name: '김개별', grade: '중2', status: 'active' },
        { id: 's-returning', name: '박복귀', grade: '중3', status: 'returning' },
        { id: 's-paused', name: '이휴원', grade: '중1', status: 'paused' },
      ],
      rpc: { admin_create_individual_class_session: { data: 'session-1', error: null } },
    });
    await flush();
    const setupPanel = $(document, 'todayOpsSetup');
    setupPanel.open = true;
    setupPanel.dispatchEvent(new document.defaultView.Event('toggle'));
    await flush();

    expect(client.from).toHaveBeenCalledWith('students');
    expect([...$(document, 'todayOpsSessionStudent').options].map((option) => option.textContent)).toEqual([
      '김개별 · 중2',
      '박복귀 · 중3',
    ]);
    expect(document.getElementById('todayOpsSessionGroup')).toBeNull();

    $(document, 'todayOpsSessionStudent').value = 's-active';
    $(document, 'todayOpsSessionStart').value = '2099-11-16T16:00';
    $(document, 'todayOpsSessionEnd').value = '2099-11-16T18:00';
    $(document, 'todayOpsSessionForm').dispatchEvent(new document.defaultView.Event('submit', { cancelable: true }));
    await flush();

    expect(calls.find(([name]) => name === 'admin_create_individual_class_session')).toEqual([
      'admin_create_individual_class_session',
      { p_student_id: 's-active', p_starts_at: '2099-11-16T07:00:00.000Z', p_ends_at: '2099-11-16T09:00:00.000Z' },
    ]);
    expect($(document, 'todayOpsResult').textContent).toBe('김개별 학생의 수업 회차와 출결 예정을 만들었습니다.');
  });

  it('runs the follow-up scan and renders counts that match their lists', async () => {
    const { document, calls } = setup();
    await flush();
    expect(calls.map((c) => c[0]).slice(0, 2)).toEqual(['admin_run_attendance_followups', 'admin_today_operations']);
    expect(countOf(document, 'missing')).toBe('1');
    expect(countOf(document, 'late')).toBe('1');
    expect(countOf(document, 'planned_exceptions')).toBe('1');
    expect(countOf(document, 'message_failed')).toBe('1');
    expect(countOf(document, 'planned_absence_drafts')).toBe('1');
    document.querySelector('[data-bucket="missing"]').click();
    expect(document.querySelector('[data-bucket="missing"]').getAttribute('aria-pressed')).toBe('true');
    const cards = document.querySelectorAll('#todayOpsList article');
    expect(cards).toHaveLength(1);
    expect(cards[0].querySelector('h4').textContent).toBe('<i>가나다</i>');
    expect(document.querySelector('#todayOpsList i')).toBeNull();
    document.querySelector('[data-bucket="planned_exceptions"]').click();
    expect(document.querySelector('#todayOpsList article').textContent).toContain('사전 결석');
    expect(document.querySelector('#todayOpsList article').textContent).toContain('자동 알림 제외');
  });

  // Same population as the Home 출석 미확인 / 하원 확인 필요 counts: test-data rows never sit in an
  // operational bucket; they stay usable in their own 가상 테스트 bucket.
  it('keeps 가상 테스트 rows out of the operational buckets and lists them, still actionable, in their own bucket', async () => {
    const flagged = snapshot();
    flagged.sessions = flagged.sessions.map((row) => ({ ...row, is_test_data: false }));
    flagged.sessions.push({ ...flagged.sessions[0], attendance_id: 'rt', student_id: 'st', student_name: '가상 학생', is_test_data: true });
    flagged.unresolved_sessions = [];
    const split = { total: 0, missing: 0, planned_exceptions: 0, present: 0, late: 0, absent: 0, checkout_needed: 0, plan_missing: 0 };
    flagged.queues = { unresolved_sessions: { ...split, excluded_test: split, has_more: false, next_cursor: null } };
    const { document } = setup({ rpc: { admin_today_operations: { data: flagged, error: null } } });
    await flush();
    expect(countOf(document, 'missing')).toBe('1');
    expect(countOf(document, 'test_data')).toBe('1');
    expect(document.querySelector('[data-bucket="test_data"]').textContent).toContain('가상 테스트');
    document.querySelector('[data-bucket="missing"]').click();
    expect([...document.querySelectorAll('#todayOpsList article h4')].map((h) => h.textContent)).toEqual(['<i>가나다</i>']);
    document.querySelector('[data-bucket="test_data"]').click();
    const cards = document.querySelectorAll('#todayOpsList article');
    expect([...cards].map((card) => card.querySelector('h4').textContent)).toEqual(['가상 학생']);
    expect(cardButton(document, '수동 등원')).toBeTruthy();
    expect($(document, 'todayOpsError').textContent).toBe('');
  });

  it('shows no attendance bucket number when the test-data split is partial or malformed', async () => {
    const broken = snapshot();
    broken.sessions = broken.sessions.map((row, index) => (index === 0 ? row : { ...row, is_test_data: false }));
    const { document } = setup({ rpc: { admin_today_operations: { data: broken, error: null } } });
    await flush();
    for (const key of ['missing', 'late', 'planned_exceptions']) expect(countOf(document, key), key).toBe('—');
    document.querySelector('[data-bucket="missing"]').click();
    expect(document.querySelectorAll('#todayOpsList article')).toHaveLength(0);
    expect($(document, 'todayOpsError').textContent).toContain('가상 테스트 구분');
    // Messages are not split by population and keep working.
    expect(countOf(document, 'message_failed')).toBe('1');
  });

  it('keeps the old population and no 가상 테스트 bucket for a backend before the split', async () => {
    const { document } = setup();
    await flush();
    expect(document.querySelector('[data-bucket="test_data"]')).toBeNull();
    expect(countOf(document, 'missing')).toBe('1');
  });

  it('labels a failed daily report in the failed-message queue without exposing body or edit controls', async () => {
    const { document } = setup({ rpc: { admin_today_operations: { data: { ...snapshot(), failed_messages: [{ id: 'm9', student_name: '김하나', message_type: 'daily_report', failure_code: 'retry_exhausted', manual_followup_at: null }] }, error: null } } });
    await flush();
    document.querySelector('[data-bucket="message_failed"]').click();
    const card = document.querySelector('#todayOpsList article');
    expect(card.textContent).toContain('데일리 리포트 알림 실패');
    expect([...card.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['수동 연락 완료']);
  });

  it('records manual arrival with actual time and reason, then refreshes', async () => {
    const { document, calls } = setup({ rpc: { admin_record_manual_arrival: { data: { status: 'late' }, error: null } } });
    await flush();
    document.querySelector('[data-bucket="missing"]').click();
    const trigger = [...document.querySelectorAll('#todayOpsList button')].find((b) => b.textContent === '수동 등원');
    trigger.click();
    expect($(document, 'todayOpsActionForm').hidden).toBe(false);
    expect(document.activeElement).toBe($(document, 'todayOpsTime'));
    $(document, 'todayOpsTime').value = '2099-11-16T16:20';
    $(document, 'todayOpsReason').value = '';
    $(document, 'todayOpsActionForm').dispatchEvent(new document.defaultView.Event('submit', { cancelable: true }));
    await flush();
    expect($(document, 'todayOpsResult').textContent).toBe('사유를 입력해 주세요.');
    $(document, 'todayOpsReason').value = '태블릿 네트워크 장애';
    $(document, 'todayOpsActionForm').dispatchEvent(new document.defaultView.Event('submit', { cancelable: true }));
    await flush();
    const call = calls.find((c) => c[0] === 'admin_record_manual_arrival');
    expect(call[1]).toEqual({ p_attendance_id: 'r1', p_arrived_at: '2099-11-16T07:20:00.000Z', p_reason: '태블릿 네트워크 장애' });
    expect(calls.filter((c) => c[0] === 'admin_today_operations')).toHaveLength(2);
    expect($(document, 'todayOpsResult').textContent).toBe('수동 등원을 기록했습니다.');
    expect($(document, 'todayOpsActionForm').hidden).toBe(true);
  });

  it('reads and fills datetime-local fields as Asia/Seoul regardless of the browser time zone', async () => {
    const previousTz = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      const { document, calls } = setup({ rpc: { admin_record_manual_arrival: { data: { status: 'late' }, error: null } } });
      await flush();
      document.querySelector('[data-bucket="missing"]').click();
      [...document.querySelectorAll('#todayOpsList button')].find((b) => b.textContent === '수동 등원').click();
      expect($(document, 'todayOpsTime').value).toBe('2099-11-16T16:30');
      $(document, 'todayOpsTime').value = '2099-11-16T16:20';
      $(document, 'todayOpsReason').value = '태블릿 네트워크 장애';
      $(document, 'todayOpsActionForm').dispatchEvent(new document.defaultView.Event('submit', { cancelable: true }));
      await flush();
      expect(calls.find((c) => c[0] === 'admin_record_manual_arrival')[1].p_arrived_at).toBe('2099-11-16T07:20:00.000Z');
    } finally {
      if (previousTz === undefined) delete process.env.TZ; else process.env.TZ = previousTz;
    }
  });

  it('restores focus to the trigger when the action form is cancelled with Escape', async () => {
    const { document } = setup();
    await flush();
    document.querySelector('[data-bucket="missing"]').click();
    const trigger = [...document.querySelectorAll('#todayOpsList button')].find((b) => b.textContent === '사전 지각');
    trigger.click();
    $(document, 'todayOpsActionForm').dispatchEvent(new document.defaultView.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect($(document, 'todayOpsActionForm').hidden).toBe(true);
    expect(document.activeElement.textContent).toBe('사전 지각');
  });

  it('reports a CAS conflict truthfully and distinguishes refresh failure after a committed mutation', async () => {
    let loads = 0;
    const { document } = setup({ rpc: {
      admin_cancel_attendance_exception: { data: null, error: { code: '40001', message: 'attendance exception state changed' } },
      admin_record_message_manual_followup: { data: null, error: null },
      admin_today_operations: () => { loads += 1; return loads > 1 ? { data: null, error: { code: '08006', message: 'network' } } : { data: snapshot(), error: null }; },
    } });
    await flush();
    document.querySelector('[data-bucket="planned_exceptions"]').click();
    [...document.querySelectorAll('#todayOpsList button')].find((b) => b.textContent === '예외 취소').click();
    await flush();
    expect($(document, 'todayOpsResult').textContent).toBe('다른 사용자가 먼저 변경했습니다. 최신 상태를 확인해 주세요.');
    document.querySelector('[data-bucket="message_failed"]').click();
    [...document.querySelectorAll('#todayOpsList button')].find((b) => b.textContent === '수동 연락 완료').click();
    await flush();
    expect($(document, 'todayOpsResult').textContent).toBe('처리는 완료됐지만 화면 새로고침에 실패했습니다.');
  });

  it('lets the owner review exactly three draft options and send manually', async () => {
    const { document, calls } = setup({ rpc: { admin_send_makeup_offer: { data: { status: 'offered' }, error: null } } });
    await flush();
    document.querySelector('[data-bucket="planned_absence_drafts"]').click();
    const card = document.querySelector('#todayOpsList article');
    expect(card.querySelectorAll('li')).toHaveLength(3);
    [...card.querySelectorAll('button')].find((b) => b.textContent === '보강 안내 발송').click();
    await flush();
    expect(calls.find((c) => c[0] === 'admin_send_makeup_offer')[1]).toEqual({ p_batch_id: 'b1' });
  });

  describe('attendance number check (read first, never rotate by default)', () => {
    const checkOn = async (document) => {
      document.querySelector('[data-bucket="late"]').click();
      cardButton(document, '출석번호 확인').click();
      await flush();
    };

    it('offers 출석번호 확인 on the card, reads the current number into the secret output only, and copies it', async () => {
      const issueAttendanceCode = vi.fn();
      const readAttendanceCode = vi.fn(async () => ({ state: 'retrievable', code: '482913' }));
      const copyText = vi.fn(async () => {});
      const { document, calls } = setup({ issueAttendanceCode, readAttendanceCode, copyText });
      await flush();
      document.querySelector('[data-bucket="late"]').click();
      const labels = [...document.querySelectorAll('#todayOpsList button')].map((b) => b.textContent);
      expect(labels).toContain('출석번호 확인');
      expect(labels.filter((label) => /재발급|전환|발급/.test(label))).toEqual([]);
      await checkOn(document);
      expect(readAttendanceCode).toHaveBeenCalledWith('s2');
      expect(issueAttendanceCode).not.toHaveBeenCalled();
      expect(calls.map((c) => c[0])).not.toContain('admin_issue_attendance_code');
      const secret = $(document, 'todayOpsSecret').textContent;
      expect(secret).toContain('라마바');
      expect(secret).toContain('482913');
      expect(secret).not.toContain('새로고침하면 다시 볼 수 없습니다');
      noRawCode(document, '482913');
      // Phase F: today operations is read-only; no issue/rotate control exists at all.
      expect($(document, 'todayOpsCodeIssue')).toBeNull();
      const copy = $(document, 'todayOpsCodeCopy');
      expect(copy.hidden).toBe(false);
      expect(copy.textContent).toBe('복사');
      copy.click();
      await flush();
      expect(copyText).toHaveBeenCalledWith('482913');
      expect($(document, 'todayOpsResult').textContent).toContain('복사했습니다');
      noRawCode(document, '482913');
    });

    // Phase F flips the earlier approval of an explicit 새 번호로 전환 / 출석번호 발급 action here:
    // without server request-id idempotency, none/legacy reads only explain the state.
    it('explains an unrecoverable legacy number without offering conversion, and refresh clears it', async () => {
      const issueAttendanceCode = vi.fn(async () => ({ code: '730148', issue_kind: 'rotated' }));
      const readAttendanceCode = vi.fn(async () => ({ state: 'legacy_unavailable' }));
      const { document, ops } = setup({ issueAttendanceCode, readAttendanceCode });
      await flush();
      await checkOn(document);
      const secret = $(document, 'todayOpsSecret').textContent;
      expect(secret).toContain('기존 번호는 계속 작동');
      expect(secret).toContain('복구할 수 없');
      expect(secret).toContain('안전한 발급 기능이 준비될 때까지');
      expect(issueAttendanceCode).not.toHaveBeenCalled();
      expect($(document, 'todayOpsCodeCopy').hidden).toBe(true);
      expect($(document, 'todayOpsCodeIssue')).toBeNull();
      await ops.refresh();
      expect($(document, 'todayOpsSecret').textContent).toBe('');
      expect($(document, 'todayOpsCodeCopy').hidden).toBe(true);
    });

    it('states that no number exists without offering issuance', async () => {
      const issueAttendanceCode = vi.fn(async () => ({ code: '120934', issue_kind: 'issued' }));
      const readAttendanceCode = vi.fn(async () => ({ state: 'none' }));
      const { document } = setup({ issueAttendanceCode, readAttendanceCode });
      await flush();
      await checkOn(document);
      expect($(document, 'todayOpsSecret').textContent).toContain('발급된 출석번호가 없습니다');
      expect($(document, 'todayOpsSecret').textContent).not.toContain('눌러 발급하세요');
      expect($(document, 'todayOpsCodeIssue')).toBeNull();
      expect(issueAttendanceCode).not.toHaveBeenCalled();
    });

    it('reports a failed read without issuing or showing a number', async () => {
      const issueAttendanceCode = vi.fn();
      const readAttendanceCode = vi.fn(async () => { throw new Error('admin required'); });
      const { document } = setup({ issueAttendanceCode, readAttendanceCode });
      await flush();
      await checkOn(document);
      expect(issueAttendanceCode).not.toHaveBeenCalled();
      expect($(document, 'todayOpsSecret').textContent).toBe('');
      expect($(document, 'todayOpsResult').textContent).toContain('출석번호를 확인하지 못했습니다');
      expect($(document, 'todayOpsCodeIssue')).toBeNull();
      expect($(document, 'todayOpsCodeCopy').hidden).toBe(true);
    });

    it('drops a late read that lands after navigation, even after returning, and never copies a cleared number', async () => {
      let settle;
      const readAttendanceCode = vi.fn(() => new Promise((resolveFn) => { settle = resolveFn; }));
      const copyText = vi.fn(async () => {});
      const { document, ops } = setup({ readAttendanceCode, copyText });
      await flush();
      await checkOn(document);
      ops.leaveTask(); // admin navigation
      await ops.refresh(); // and back before the read settles
      settle({ state: 'retrievable', code: '771204' });
      await flush();
      expect($(document, 'todayOpsSecret').textContent).toBe('');
      expect($(document, 'todayOpsCodeCopy').hidden).toBe(true);
      noRawCode(document, '771204');

      readAttendanceCode.mockImplementationOnce(async () => ({ state: 'retrievable', code: '339120' }));
      await checkOn(document);
      expect($(document, 'todayOpsSecret').textContent).toContain('339120');
      ops.leaveTask();
      expect($(document, 'todayOpsSecret').textContent).toBe('');
      expect($(document, 'todayOpsCodeCopy').hidden).toBe(true);
      $(document, 'todayOpsCodeCopy').click();
      await flush();
      expect(copyText).not.toHaveBeenCalled();
    });

    it('refresh() clears the secret immediately and retires a pending read', async () => {
      let settle;
      const readAttendanceCode = vi.fn(() => new Promise((resolveFn) => { settle = resolveFn; }));
      const { document, ops } = setup({ readAttendanceCode });
      await flush();
      await checkOn(document);
      expect($(document, 'todayOpsSecret').textContent).toContain('확인하는 중');
      const pending = ops.refresh();
      expect($(document, 'todayOpsSecret').textContent).toBe('');
      settle({ state: 'retrievable', code: '771204' });
      await pending;
      await flush();
      expect($(document, 'todayOpsSecret').textContent).toBe('');
      expect($(document, 'todayOpsCodeCopy').hidden).toBe(true);
      noRawCode(document, '771204');
    });

    it('refresh() clears a shown number immediately, before the reload settles', async () => {
      let release;
      let hold = false;
      const { document, ops } = setup({
        readAttendanceCode: vi.fn(async () => ({ state: 'retrievable', code: '482913' })),
        rpc: { admin_today_operations: () => (hold ? new Promise((r) => { release = () => r({ data: snapshot(), error: null }); }) : { data: snapshot(), error: null }) },
      });
      await flush();
      await checkOn(document);
      expect($(document, 'todayOpsSecret').textContent).toContain('482913');
      hold = true;
      const pending = ops.refresh();
      expect($(document, 'todayOpsSecret').textContent).toBe('');
      expect($(document, 'todayOpsCodeCopy').hidden).toBe(true);
      await flush();
      release();
      await pending;
    });

    it('keeps only the newest number when an older same-student read lands last', async () => {
      const reads = [];
      const readAttendanceCode = vi.fn(() => new Promise((resolveFn) => { reads.push(resolveFn); }));
      const { document } = setup({ readAttendanceCode });
      await flush();
      await checkOn(document); // older read
      cardButton(document, '출석번호 확인').click(); // newer read
      await flush();
      reads[1]({ state: 'retrievable', code: '730148' });
      await flush(); await flush();
      expect($(document, 'todayOpsSecret').textContent).toContain('730148');
      reads[0]({ state: 'legacy_unavailable' }); // the older read lands last
      await flush(); await flush();
      expect($(document, 'todayOpsSecret').textContent).toContain('730148');
      expect($(document, 'todayOpsSecret').textContent).not.toContain('복구할 수 없');
      expect($(document, 'todayOpsCodeCopy').hidden).toBe(false);
    });

    it('does not let a read for student A publish into a check for student B', async () => {
      const reads = new Map();
      const readAttendanceCode = vi.fn((id) => new Promise((resolveFn) => { reads.set(id, resolveFn); }));
      const { document } = setup({ readAttendanceCode });
      await flush();
      await checkOn(document); // s2 pending
      document.querySelector('[data-bucket="missing"]').click();
      cardButton(document, '출석번호 확인').click(); // s1
      await flush();
      reads.get('s1')({ state: 'retrievable', code: '558812' });
      await flush(); await flush();
      expect($(document, 'todayOpsSecret').textContent).toContain('558812');
      reads.get('s2')({ state: 'retrievable', code: '730148' });
      await flush(); await flush();
      expect($(document, 'todayOpsSecret').textContent).toContain('558812');
      noRawCode(document, '730148');
      expect(document.body.textContent).not.toContain('730148');
    });

    it('fails closed on unknown states and invalid codes without offering or calling issuance', async () => {
      for (const response of [{ state: 'retrievable', code: '12345' }, { state: 'retrievable', code: 482913 }, { state: 'mystery' }, null, 'retrievable']) {
        const issueAttendanceCode = vi.fn();
        const { document } = setup({ issueAttendanceCode, readAttendanceCode: vi.fn(async () => response) });
        await flush();
        await checkOn(document);
        expect($(document, 'todayOpsSecret').textContent).toBe('');
        expect($(document, 'todayOpsCodeIssue')).toBeNull();
        expect($(document, 'todayOpsCodeCopy').hidden).toBe(true);
        expect($(document, 'todayOpsResult').textContent).toContain('출석번호를 확인하지 못했습니다');
        expect(issueAttendanceCode).not.toHaveBeenCalled();
      }
    });

    it('never shows raw error messages from the reader', async () => {
      const readAttendanceCode = vi.fn(async () => { throw new Error('JWT expired for 123456 at db'); });
      const read = setup({ readAttendanceCode });
      await flush();
      await checkOn(read.document);
      expect($(read.document, 'todayOpsResult').textContent).toContain('출석번호를 확인하지 못했습니다');
      expect($(read.document, 'todayOpsResult').textContent).not.toContain('JWT');
      expect($(read.document, 'todayOpsResult').textContent).not.toMatch(/\d{6}/);
    });

    it('keeps the number visible and out of the result when the clipboard fails', async () => {
      const copyText = vi.fn(async () => { throw new Error('denied 482913'); });
      const { document } = setup({ copyText, readAttendanceCode: vi.fn(async () => ({ state: 'retrievable', code: '482913' })) });
      await flush();
      await checkOn(document);
      $(document, 'todayOpsCodeCopy').click();
      await flush();
      expect(copyText).toHaveBeenCalledWith('482913');
      expect($(document, 'todayOpsSecret').textContent).toContain('482913');
      expect($(document, 'todayOpsCodeCopy').hidden).toBe(false);
      expect($(document, 'todayOpsResult').textContent).toContain('복사하지 못했습니다');
      noRawCode(document, '482913');
    });
  });

  describe('Phase F — read-only attendance numbers until safe issuance exists', () => {
    const ISSUE_LABEL = /발급|전환|변경/;
    // Every control in the today-operations number area that could issue, rotate or convert a code.
    const enabledIssueControls = (document) => [...document.querySelectorAll('#todayOpsMainView button')]
      .filter((b) => ISSUE_LABEL.test(b.textContent) && !b.hidden && !b.disabled).map((b) => b.textContent);
    const check = async (document) => {
      document.querySelector('[data-bucket="late"]').click();
      cardButton(document, '출석번호 확인').click();
      await flush(); await flush();
    };
    const lostResponses = {
      'network failure': async () => { throw new TypeError('Failed to fetch'); },
      'malformed success': async () => ({ code: '12-345', issue_kind: 'issued' }),
      'null success': async () => null,
    };

    it('never exposes an enabled issue or conversion control for none or legacy_unavailable', async () => {
      for (const state of ['none', 'legacy_unavailable']) {
        const issueAttendanceCode = vi.fn(async () => ({ code: '120934', issue_kind: 'issued' }));
        const { document } = setup({ issueAttendanceCode, readAttendanceCode: vi.fn(async () => ({ state })) });
        await flush();
        await check(document);
        expect(enabledIssueControls(document), state).toEqual([]);
        expect($(document, 'todayOpsCodeCopy').hidden, state).toBe(true);
        const secret = $(document, 'todayOpsSecret').textContent;
        expect(secret, state).toContain('라마바');
        // Truthful: retrieval where possible; new issuance/change is unavailable, not "retry later".
        expect(secret, state).toContain('안전한 발급 기능이 준비될 때까지');
        expect(secret, state).toContain('사용할 수 없습니다');
        expect(secret, state).not.toMatch(/눌러 발급하세요|다시 시도|잠시 후/);
        $(document, 'todayOpsCodeIssue')?.click();
        await flush();
        expect(issueAttendanceCode, state).not.toHaveBeenCalled();
      }
    });

    it('keeps the legacy explanation: the old number still works but cannot be shown', async () => {
      const { document } = setup({ readAttendanceCode: vi.fn(async () => ({ state: 'legacy_unavailable' })) });
      await flush();
      await check(document);
      const secret = $(document, 'todayOpsSecret').textContent;
      expect(secret).toContain('기존 번호는 계속 작동');
      expect(secret).toContain('복구할 수 없');
      expect(secret).not.toContain('발급된 출석번호가 없습니다');
    });

    it('a lost or malformed issue response followed by none or legacy never makes issuance reachable', async () => {
      for (const [label, issue] of Object.entries(lostResponses)) {
        for (const state of ['none', 'legacy_unavailable']) {
          const issueAttendanceCode = vi.fn(issue);
          const reads = [{ state }, { state: 'mystery' }, { state }, { state }];
          const readAttendanceCode = vi.fn(async () => reads.shift());
          const { document } = setup({ issueAttendanceCode, readAttendanceCode });
          await flush();
          for (let attempt = 0; attempt < 4; attempt += 1) {
            await check(document);
            for (const control of document.querySelectorAll('#todayOpsMainView button')) {
              if (ISSUE_LABEL.test(control.textContent)) control.click();
            }
            await flush(); await flush();
            expect(enabledIssueControls(document), `${label}/${state}/${attempt}`).toEqual([]);
          }
          expect(issueAttendanceCode, `${label}/${state}`).not.toHaveBeenCalled();
        }
      }
    });

    it('retrievable read and copy keep working, and no read in any state invokes issuance', async () => {
      for (const result of [{ state: 'retrievable', code: '482913' }, { state: 'none' }, { state: 'legacy_unavailable' }, { state: 'mystery' }, null]) {
        const issueAttendanceCode = vi.fn();
        const copyText = vi.fn(async () => {});
        const readAttendanceCode = vi.fn(async () => result);
        const { document } = setup({ issueAttendanceCode, readAttendanceCode, copyText });
        await flush();
        await check(document);
        await check(document);
        expect(readAttendanceCode).toHaveBeenCalledTimes(2);
        expect(issueAttendanceCode).not.toHaveBeenCalled();
        expect(enabledIssueControls(document)).toEqual([]);
        if (result?.state === 'retrievable') {
          expect($(document, 'todayOpsSecret').textContent).toContain('482913');
          $(document, 'todayOpsCodeCopy').click();
          await flush();
          expect(copyText).toHaveBeenCalledWith('482913');
        }
      }
    });

    it('no longer wires the issuer into today operations', () => {
      const adminJs = readFileSync(resolve(root, 'src/portal/admin.js'), 'utf8');
      const call = adminJs.match(/bindTodayOperations\(document, \{[^}]*\}/s)?.[0] || '';
      expect(call).toContain('readAttendanceCode');
      expect(call).not.toContain('issueAttendanceCode');
    });
  });

  describe('attendance secret navigation boundary', () => {
    // Phase F: the number on screen only ever comes from a read (today operations never issues).
    const showOn = async (document) => {
      document.querySelector('[data-bucket="late"]').click();
      cardButton(document, '출석번호 확인').click();
      await flush();
    };
    const retrievableReader = (code = '482913') => vi.fn(async () => ({ state: 'retrievable', code }));

    it('clears the number immediately on navigation and keeps it cleared while the return refresh is pending', async () => {
      let hold = false;
      let release;
      const { document, ops } = setup({ readAttendanceCode: retrievableReader(), rpc: {
        admin_today_operations: () => (hold ? new Promise((r) => { release = () => r({ data: snapshot(), error: null }); }) : { data: snapshot(), error: null }),
      } });
      await flush();
      await showOn(document);
      expect($(document, 'todayOpsSecret').textContent).toContain('482913');
      ops.clearSecret(); // admin switchTab to any other tab
      expect($(document, 'todayOpsSecret').textContent).toBe('');
      hold = true; // back to the dashboard: refresh stays pending
      const pending = ops.refresh();
      await flush();
      expect($(document, 'todayOpsSecret').textContent).toBe('');
      noRawCode(document, '482913');
      release();
      await pending;
      expect($(document, 'todayOpsSecret').textContent).toBe('');
    });

    it('drops a late read success or failure that lands after navigation, even after returning', async () => {
      for (const outcome of ['success', 'failure']) {
        let settle;
        const readAttendanceCode = vi.fn(() => new Promise((resolveFn, rejectFn) => {
          settle = () => (outcome === 'success' ? resolveFn({ state: 'retrievable', code: '771204' }) : rejectFn(new Error('late failure')));
        }));
        const { document, ops } = setup({ readAttendanceCode });
        await flush();
        await showOn(document);
        ops.clearSecret(); // navigate away …
        await ops.refresh(); // … and come back before the old request settles
        $(document, 'todayOpsResult').textContent = '';
        settle();
        await flush();
        expect($(document, 'todayOpsSecret').textContent).toBe('');
        expect($(document, 'todayOpsResult').textContent).toBe('');
        noRawCode(document, '771204');
        // The controller is usable again for a fresh, current request.
        readAttendanceCode.mockImplementationOnce(async () => ({ state: 'retrievable', code: '339120' }));
        await showOn(document);
        expect($(document, 'todayOpsSecret').textContent).toContain('339120');
        noRawCode(document, '339120');
      }
    });

    it('clears the number on destroy (logout / pagehide teardown)', async () => {
      const { document, ops } = setup({ readAttendanceCode: retrievableReader() });
      await flush();
      await showOn(document);
      expect($(document, 'todayOpsSecret').textContent).toContain('482913');
      ops.destroy();
      expect($(document, 'todayOpsSecret').textContent).toBe('');
      expect($(document, 'todayOpsCodeCopy').hidden).toBe(true);
    });

    it('wires admin navigation, logout and every pagehide to clear both attendance secrets before any await', () => {
      const adminJs = readFileSync(resolve(root, 'src/portal/admin.js'), 'utf8');
      expect(adminJs).toMatch(/async function switchTab\([^)]*\) \{\s*studentRegistry[.]clearSecret\(\);\s*todayOperations\?[.]leaveTask\(\);\s*sessionPilotAdmin\?[.]invalidate\(\);\s*const navigation = adminNavigationGate[.]begin\(\);/);
      expect(adminJs).toMatch(/function clearAttendanceSecrets\(\) \{\s*studentRegistry[.]clearSecret\(\);\s*todayOperations\?[.]leaveTask\(\);\s*\}/);
      expect(adminJs).toMatch(/window[.]addEventListener\('pagehide', \(event\) => \{\s*clearAttendanceSecrets\(\);/);
      expect(adminJs).toMatch(/byId\('logout'\)[.]addEventListener\('click', async \(\) => \{\s*clearAttendanceSecrets\(\);\s*teardownTodayOperations\(\);/);
    });
  });

  it('never calls a raw-code attendance RPC from the admin bundle', () => {
    expect(kioskOperationsJs).not.toContain('admin_issue_attendance_code');
    const adminJs = readFileSync(resolve(root, 'src/portal/admin.js'), 'utf8');
    expect(adminJs).not.toContain('admin_issue_attendance_code');
    expect(adminJs).toContain('createAttendanceCodeIssuer(invokeAuthenticated)');
    expect(adminJs).toMatch(/bindStudentRegistry\(document, undefined, \{[^}]*issueAttendanceCode/s);
    // Phase F: today operations is read-only (the issuer is not wired there).
    expect(adminJs).not.toMatch(/bindTodayOperations\(document, \{[^}]*issueAttendanceCode/s);
    expect(adminJs).toMatch(/bindTodayOperations\(document, \{[^}]*readAttendanceCode,/s);
    for (const id of ['todayOpsSecret', 'todayOpsCodeCopy']) expect(adminHtml).toContain(`id=${id}`);
    expect(adminHtml).not.toContain('id=todayOpsCodeIssue');
    expect(adminHtml).not.toContain('화면을 새로고침하면 다시 볼 수 없습니다');
    expect(kioskOperationsJs).not.toContain('화면을 새로고침하면 다시 볼 수 없습니다');
    for (const id of ['studentRegistryAttendanceCode', 'studentRegistryCopyCode', 'studentRegistryCodeSecret']) expect(adminHtml).toContain(`id=${id}`);
    // Phase G: the student detail has no issue/rotate control; the issuer is only for registration.
    expect(adminHtml).not.toContain('id=studentRegistryIssueCode');
  });

  it('falls back only for the exact missing-function rollout error and surfaces permission errors', async () => {
    const missing = setup({ rpc: { admin_run_attendance_followups: { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.admin_run_attendance_followups without parameters' } } } });
    await flush();
    expect($(missing.document, 'todayOpsNotice').hidden).toBe(false);
    expect($(missing.document, 'todayOpsError').textContent).toBe('');
    const denied = setup({ rpc: { admin_today_operations: { data: null, error: { code: '42501', message: 'admin required' } } } });
    await flush();
    expect($(denied.document, 'todayOpsNotice').hidden).toBe(true);
    expect($(denied.document, 'todayOpsError').textContent).toBe('admin required');
  });

  it('fails closed and removes prior actionable attendance UI after a current database or network error', async () => {
    const { document, responses, ops } = setup();
    await flush();
    document.querySelector('[data-bucket="missing"]').click();
    expect(countOf(document, 'missing')).toBe('1');
    expect(document.querySelectorAll('#todayOpsList article')).toHaveLength(1);
    expect(document.querySelectorAll('#todayOpsList button').length).toBeGreaterThan(0);
    const detachedArrival = cardButton(document, '수동 등원');
    responses.admin_today_operations = { data: null, error: { code: '08006', message: 'network down' } };
    await ops.refresh();
    expect($(document, 'todayOpsError').textContent).toContain('network down');
    expect($(document, 'todayOpsCounts').children).toHaveLength(0);
    expect($(document, 'todayOpsList').children).toHaveLength(0);
    expect($(document, 'todayOpsMore').hidden).toBe(true);
    detachedArrival.click();
    expect($(document, 'todayOpsActionForm').hidden).toBe(true);
  });

  it('retires connected mutation controls synchronously when a current refresh starts', async () => {
    let loads = 0;
    let settle;
    const { document, ops } = setup({ rpc: {
      admin_today_operations: () => {
        loads += 1;
        if (loads === 1) return { data: snapshot(), error: null };
        return new Promise((resolveFn) => { settle = resolveFn; });
      },
    } });
    await flush();
    document.querySelector('[data-bucket="missing"]').click();
    const staleArrival = cardButton(document, '수동 등원');
    expect(staleArrival.isConnected).toBe(true);
    const pending = ops.refresh();
    expect(staleArrival.isConnected).toBe(false);
    staleArrival.click();
    expect($(document, 'todayOpsActionForm').hidden).toBe(true);
    await flush();
    expect(settle).toBeTypeOf('function');
    settle({ data: snapshot(), error: null });
    await pending;
  });

  it('pins a Home-opened attendance destination to the canonical snapshot instant', async () => {
    const asOf = '2099-11-16T14:59:59.000Z';
    const pinned = setup({
      snapshotAsOf: () => asOf,
      rpc: { admin_today_operations_v1: { data: snapshot(), error: null } },
    });
    await flush();
    expect(pinned.calls[0]).toEqual(['admin_today_operations_v1', { p_as_of: asOf }]);
    expect(pinned.calls.some(([name]) => name === 'admin_run_attendance_followups')).toBe(false);
    expect(pinned.calls.some(([name]) => name === 'admin_today_operations')).toBe(false);
    expect(countOf(pinned.document, 'missing')).toBe('1');
  });

  it('shows teacher confirmation only after the student has submitted completion', () => {
    expect(kioskOperationsJs).toContain("item.student_status === 'submitted' && item.teacher_status !== 'confirmed'");
  });

  describe('learning plan panel: generated drafts and next-progress queue', () => {
    const PLANS = [
      { id: 'p1', status: 'published', source_revision: 1, new_progress_approved_at: null, daily_learning_plan_items: [
        { id: 'i1', item_type: 'homework', title: '숙제 p.30', student_status: 'pending', teacher_status: 'pending', sort_order: 1 },
      ] },
      { id: 'p2', status: 'draft', source_revision: 2, created_via: 'admin', daily_learning_plan_items: [
        { id: 'i4', item_type: 'auto_progress', title: '<b>일차함수</b>', student_status: 'pending', teacher_status: 'pending', sort_order: 3 },
        { id: 'i2', item_type: 'homework', title: '숙제 p.30', student_status: 'pending', teacher_status: 'pending', sort_order: 1 },
        { id: 'i3', item_type: 'redo', title: '단원평가 · 3번', student_status: 'pending', teacher_status: 'pending', sort_order: 2 },
      ] },
    ];
    const TARGETS = [
      { id: 't1', sequence: 4, title: '일차함수 개념', status: 'queued' },
      { id: 't2', sequence: 5, title: '일차함수 그래프', status: 'queued' },
    ];
    function planSetup({ plans = PLANS, targets = TARGETS, rpc = {} } = {}) {
      const ctx = setup({ rpc });
      const reads = [];
      ctx.client.from = vi.fn((table) => {
        const query = { table, filters: [] };
        reads.push(query);
        const rows = table === 'daily_learning_plans' ? plans : table === 'student_progress_targets' ? targets : [];
        const builder = {
          select: (cols) => { query.select = cols; return builder; },
          eq: (col, val) => { query.filters.push([col, val]); return builder; },
          order: () => builder,
          then: (resolveFn) => resolveFn({ data: rows, error: null }),
        };
        return builder;
      });
      return { ...ctx, reads };
    }
    async function openPanel(document) {
      await flush();
      document.querySelector('[data-bucket="late"]').click();
      [...document.querySelectorAll('#todayOpsList button')].find((b) => b.textContent === '학습계획').click();
      await flush();
    }

    it('shows generated draft item types and titles in rank order, not only the revision number', async () => {
      const { document } = planSetup();
      await openPanel(document);
      const draft = $(document, 'todayOpsPlanDraft');
      expect(draft.textContent).toContain('미발행 초안 r2');
      expect([...draft.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['숙제 · 숙제 p.30', '재풀이 · 단원평가 · 3번', '진도 · <b>일차함수</b>']);
      expect(draft.querySelector('b')).toBeNull();
      expect($(document, 'todayOpsPlanCurrent').textContent).toContain('숙제 · 숙제 p.30');
    });

    it('shows the current next-progress target first, folds the rest, and enqueues or cancels only through RPCs', async () => {
      const { document, calls, reads, client } = planSetup({ rpc: {
        admin_enqueue_progress_target: { data: { id: 't3', sequence: 6 }, error: null },
        admin_cancel_progress_target: { data: null, error: null },
      } });
      await openPanel(document);
      const targetRead = reads.find((r) => r.table === 'student_progress_targets');
      expect(targetRead.filters).toEqual([['student_id', 's2'], ['status', 'queued']]);
      expect($(document, 'todayOpsProgressCurrent').textContent).toContain('일차함수 개념');
      expect($(document, 'todayOpsProgressMore').open).toBe(false);
      expect($(document, 'todayOpsProgressList').textContent).toContain('일차함수 그래프');
      expect($(document, 'todayOpsPlanManual').tagName).toBe('DETAILS');
      expect($(document, 'todayOpsPlanManual').open).toBe(false);

      $(document, 'todayOpsProgressInput').value = '   ';
      $(document, 'todayOpsProgressForm').dispatchEvent(new document.defaultView.Event('submit', { cancelable: true }));
      await flush();
      expect(calls.some((c) => c[0] === 'admin_enqueue_progress_target')).toBe(false);
      $(document, 'todayOpsProgressInput').value = ' 연립방정식 활용 ';
      $(document, 'todayOpsProgressForm').dispatchEvent(new document.defaultView.Event('submit', { cancelable: true }));
      await flush();
      expect(calls.find((c) => c[0] === 'admin_enqueue_progress_target')[1]).toEqual({ p_student_id: 's2', p_title: '연립방정식 활용', p_body: '' });
      expect($(document, 'todayOpsProgressInput').value).toBe('');

      [...$(document, 'todayOpsProgressCurrent').querySelectorAll('button')].find((b) => b.textContent === '취소').click();
      await flush();
      expect(calls.find((c) => c[0] === 'admin_cancel_progress_target')[1]).toEqual({ p_target_id: 't1' });
      const writes = client.from.mock.results.map((r) => r.value).filter((b) => b.insert || b.update || b.upsert || b.delete);
      expect(writes).toHaveLength(0);
    });

    it('shows exactly three plain steps, explains what the automatic draft already includes, and hides prefix syntax', async () => {
      const { document } = planSetup();
      await openPanel(document);
      const panel = $(document, 'todayOpsPlanPanel');
      const steps = [...panel.querySelectorAll('#todayOpsPlanSteps > li')];
      expect(steps.map((step) => step.querySelector('.today-ops-step-title').textContent)).toEqual([
        '1 다음 진도 입력(필요할 때)', '2 자동 초안 만들기', '3 확인 후 학생에게 보여주기',
      ]);
      expect(steps[0].contains($(document, 'todayOpsProgressForm'))).toBe(true);
      expect(steps[1].contains($(document, 'todayOpsPlanRegenerate'))).toBe(true);
      expect(steps[1].textContent).toContain('현재 숙제·재풀이·이월은 자동 초안에 반영');
      expect(steps[2].contains($(document, 'todayOpsPlanPublish'))).toBe(true);
      expect(steps[2].contains($(document, 'todayOpsPlanDraft'))).toBe(true);
      expect($(document, 'todayOpsPlanRegenerate').textContent).toBe('자동 초안 만들기');
      expect($(document, 'todayOpsPlanPublish').textContent).toBe('학생에게 보여주기');
      expect($(document, 'todayOpsPlanApprove').textContent).toBe('수업 확인 후 새 진도 시작');
      expect(panel.querySelector('textarea')).toBeNull();
      expect(panel.textContent).not.toMatch(/숙제:\/|재풀이:\//);
      expect($(document, 'todayOpsPlanManual').open).toBe(false);
      expect(steps.some((step) => step.contains($(document, 'todayOpsPlanManual')))).toBe(false);
    });

    it('adds manual items with a type select and content input, lists them as text, and saves the same item array', async () => {
      const { document, calls } = planSetup({ rpc: { admin_save_learning_plan_draft: { data: { id: 'p3' }, error: null } } });
      await openPanel(document);
      $(document, 'todayOpsPlanManual').open = true;
      const type = $(document, 'todayOpsPlanItemType');
      const title = $(document, 'todayOpsPlanItemTitle');
      expect(type.tagName).toBe('SELECT');
      expect([...type.options].map((o) => o.value)).toEqual(['homework', 'redo', 'carryover', 'auto_progress', 'mathflat', 'note']);

      $(document, 'todayOpsPlanSave').click();
      await flush();
      expect(calls.some((c) => c[0] === 'admin_save_learning_plan_draft')).toBe(false);
      expect($(document, 'todayOpsPlanManualStatus').textContent).toContain('추가한 항목이 없습니다');

      title.value = '   ';
      $(document, 'todayOpsPlanItemAdd').click();
      expect($(document, 'todayOpsPlanManualStatus').textContent).toContain('내용을 입력해 주세요');
      expect($(document, 'todayOpsPlanManualList').children).toHaveLength(0);

      type.value = 'redo'; title.value = ' <b>3번</b> ';
      $(document, 'todayOpsPlanItemAdd').click();
      expect(title.value).toBe('');
      type.value = 'homework'; title.value = '지울 항목';
      $(document, 'todayOpsPlanItemAdd').click();
      type.value = 'note'; title.value = '개념 복습';
      $(document, 'todayOpsPlanItemAdd').click();
      const list = $(document, 'todayOpsPlanManualList');
      [...list.querySelectorAll('li')][1].querySelector('button').click();
      expect([...list.querySelectorAll('li')].map((li) => li.firstChild.textContent)).toEqual(['재풀이 · <b>3번</b>', '메모 · 개념 복습']);
      expect(list.querySelector('b')).toBeNull();

      $(document, 'todayOpsPlanSave').click();
      await flush();
      expect(calls.find((c) => c[0] === 'admin_save_learning_plan_draft')[1]).toEqual({
        p_student_id: 's2', p_plan_date: '2099-11-16', p_class_session_id: null,
        p_items: [{ item_type: 'redo', title: '<b>3번</b>' }, { item_type: 'note', title: '개념 복습' }], p_owner_note: '',
      });
      expect(list.children).toHaveLength(0);
      expect($(document, 'todayOpsPlanManualStatus').textContent).toContain('초안을 저장했습니다');
    });

    it('shows validation and progress next to the pressed plan button instead of silently ignoring it', async () => {
      let release;
      const publishedOnly = [PLANS[0]];
      const { document, calls } = planSetup({ plans: publishedOnly, rpc: {
        admin_regenerate_learning_plan: () => new Promise((r) => { release = () => r({ data: { plan_id: 'p3', revision: 2 }, error: null }); }),
      } });
      await openPanel(document);

      $(document, 'todayOpsPlanPublish').click();
      await flush();
      expect(calls.some((c) => c[0] === 'admin_publish_learning_plan')).toBe(false);
      expect($(document, 'todayOpsPlanPublishStatus').textContent).toContain('먼저 2단계');

      $(document, 'todayOpsProgressInput').value = '';
      $(document, 'todayOpsProgressForm').dispatchEvent(new document.defaultView.Event('submit', { cancelable: true }));
      expect($(document, 'todayOpsProgressStatus').textContent).toContain('다음 진도 내용을 입력해 주세요');

      $(document, 'todayOpsPlanRegenerate').click();
      await flush();
      expect($(document, 'todayOpsPlanGenerateStatus').textContent).toContain('만드는 중');
      expect($(document, 'todayOpsPlanRegenerate').disabled).toBe(true);
      release();
      await flush(); await flush();
      expect($(document, 'todayOpsPlanGenerateStatus').textContent).toContain('새 초안');
      expect($(document, 'todayOpsPlanRegenerate').disabled).toBe(false);
    });

    it('explains the empty queue without inventing a progress entry', async () => {
      const { document } = planSetup({ targets: [] });
      await openPanel(document);
      expect($(document, 'todayOpsProgressCurrent').textContent).toContain('다음 진도를 입력');
      expect($(document, 'todayOpsProgressList').children).toHaveLength(0);
    });

    it('regenerates a new automatic draft with a revision CAS and reports conflicts truthfully', async () => {
      let mode = 'ok';
      const { document, calls } = planSetup({ rpc: {
        admin_regenerate_learning_plan: () => (mode === 'ok'
          ? { data: { plan_id: 'p3', revision: 3 }, error: null }
          : { data: null, error: { code: '40001', message: 'learning plan revision changed' } }),
      } });
      await openPanel(document);
      $(document, 'todayOpsPlanRegenerate').click();
      await flush();
      expect(calls.find((c) => c[0] === 'admin_regenerate_learning_plan')[1]).toEqual({ p_attendance_id: 'r2', p_expected_revision: 2 });
      expect($(document, 'todayOpsResult').textContent).toContain('새 초안');
      mode = 'conflict';
      $(document, 'todayOpsPlanRegenerate').click();
      await flush();
      expect($(document, 'todayOpsResult').textContent).toBe('다른 사용자가 먼저 변경했습니다. 최신 상태를 확인해 주세요.');
    });

    it('reloads server truth after a publish CAS conflict and never chains approval or claims success', async () => {
      const { document, calls, reads } = planSetup({ rpc: {
        admin_publish_learning_plan: { data: null, error: { code: '40001', message: 'learning plan revision changed' } },
      } });
      await openPanel(document);
      const before = reads.filter((r) => r.table === 'daily_learning_plans').length;
      $(document, 'todayOpsPlanPublish').click();
      await flush(); await flush();
      expect(calls.find((c) => c[0] === 'admin_publish_learning_plan')[1]).toEqual({ p_plan_id: 'p2', p_expected_revision: 2 });
      expect(reads.filter((r) => r.table === 'daily_learning_plans').length).toBeGreaterThan(before);
      expect(calls.some((c) => c[0] === 'admin_approve_new_progress' || c[0] === 'admin_regenerate_learning_plan')).toBe(false);
      expect($(document, 'todayOpsPlanPublishStatus').textContent).not.toContain('보여줬습니다');
      expect($(document, 'todayOpsPlanPublishStatus').textContent).toContain('다른 사용자가 먼저 변경');
    });

    it('enforces the manual item limits: max 200 characters and at most 30 items', async () => {
      const { document } = planSetup();
      await openPanel(document);
      const title = $(document, 'todayOpsPlanItemTitle');
      title.value = 'x'.repeat(201);
      $(document, 'todayOpsPlanItemAdd').click();
      expect($(document, 'todayOpsPlanManualList').children).toHaveLength(0);
      expect($(document, 'todayOpsPlanManualStatus').textContent).toContain('200자');
      for (let i = 0; i < 30; i += 1) { title.value = `항목 ${i}`; $(document, 'todayOpsPlanItemAdd').click(); }
      expect($(document, 'todayOpsPlanManualList').children).toHaveLength(30);
      title.value = '31번째';
      $(document, 'todayOpsPlanItemAdd').click();
      expect($(document, 'todayOpsPlanManualList').children).toHaveLength(30);
      expect($(document, 'todayOpsPlanManualStatus').textContent).toContain('30개');
    });

    it('resets the manual builder synchronously on student change, close, and task exit', async () => {
      const { document, ops } = planSetup();
      await openPanel(document);
      const addItem = (text) => { $(document, 'todayOpsPlanItemTitle').value = text; $(document, 'todayOpsPlanItemAdd').click(); };
      addItem('A 학생 항목');
      expect($(document, 'todayOpsPlanManualList').children).toHaveLength(1);
      $(document, 'todayOpsPlanClose').click();
      expect($(document, 'todayOpsPlanManualList').children).toHaveLength(0);
      expect($(document, 'todayOpsPlanManualStatus').textContent).toBe('');

      await openPanel(document);
      addItem('다시 추가');
      $(document, 'todayOpsPlanItemTitle').value = '입력 중';
      document.querySelector('[data-bucket="missing"]').click();
      [...document.querySelectorAll('#todayOpsList button')].filter((b) => b.textContent === '학습계획')[0].click();
      expect($(document, 'todayOpsPlanManualList').children).toHaveLength(0);
      expect($(document, 'todayOpsPlanItemTitle').value).toBe('');

      addItem('나갈 항목');
      ops.leaveTask();
      expect($(document, 'todayOpsPlanManualList').children).toHaveLength(0);
    });

    it('drops a late plan load or save result after switching to another student', async () => {
      let releaseSave;
      const { document } = planSetup({ rpc: {
        admin_save_learning_plan_draft: () => new Promise((r) => { releaseSave = () => r({ data: { id: 'p9' }, error: null }); }),
      } });
      await openPanel(document);
      $(document, 'todayOpsPlanItemTitle').value = '라마바 항목';
      $(document, 'todayOpsPlanItemAdd').click();
      $(document, 'todayOpsPlanSave').click();
      await flush();
      document.querySelector('[data-bucket="missing"]').click();
      const other = [...document.querySelectorAll('#todayOpsList button')].filter((b) => b.textContent === '학습계획')[0];
      other.click();
      await flush();
      $(document, 'todayOpsPlanItemType').value = 'note';
      $(document, 'todayOpsPlanItemTitle').value = '다른 학생 항목';
      $(document, 'todayOpsPlanItemAdd').click();
      releaseSave();
      await flush(); await flush();
      expect($(document, 'todayOpsPlanManualStatus').textContent).not.toContain('초안을 저장했습니다');
      expect([...$(document, 'todayOpsPlanManualList').querySelectorAll('li')].map((li) => li.firstChild.textContent)).toEqual(['메모 · 다른 학생 항목']);
    });

    const manualTitles = (document) => [...$(document, 'todayOpsPlanManualList').querySelectorAll('li')].map((li) => li.firstChild.textContent);
    const itemButton = (document, index, label) => [...$(document, 'todayOpsPlanManualList').querySelectorAll('li')][index]
      .querySelector(`button[data-action="${label}"]`);

    it('reorders manual items with up/down buttons (no drag needed) and saves exactly the visible order', async () => {
      const { document, calls } = planSetup({ rpc: { admin_save_learning_plan_draft: { data: { id: 'p3' }, error: null } } });
      await openPanel(document);
      for (const [type, text] of [['homework', '첫째'], ['redo', '둘째'], ['note', '셋째']]) {
        $(document, 'todayOpsPlanItemType').value = type;
        $(document, 'todayOpsPlanItemTitle').value = text;
        $(document, 'todayOpsPlanItemAdd').click();
      }
      expect(itemButton(document, 0, 'up').disabled).toBe(true);
      expect(itemButton(document, 2, 'down').disabled).toBe(true);
      expect(itemButton(document, 0, 'up').tagName).toBe('BUTTON');
      expect(itemButton(document, 2, 'up').getAttribute('aria-label')).toContain('셋째');
      itemButton(document, 2, 'up').click();
      expect(manualTitles(document)).toEqual(['숙제 · 첫째', '메모 · 셋째', '재풀이 · 둘째']);
      // Focus follows the moved item so keyboard users can keep moving it.
      expect(document.activeElement).toBe(itemButton(document, 1, 'up'));
      itemButton(document, 0, 'down').click();
      expect(manualTitles(document)).toEqual(['메모 · 셋째', '숙제 · 첫째', '재풀이 · 둘째']);
      $(document, 'todayOpsPlanSave').click();
      await flush();
      expect(calls.find((c) => c[0] === 'admin_save_learning_plan_draft')[1].p_items).toEqual([
        { item_type: 'note', title: '셋째' }, { item_type: 'homework', title: '첫째' }, { item_type: 'redo', title: '둘째' },
      ]);
    });

    it('rejects an item type outside the allowed list', async () => {
      const { document } = planSetup();
      await openPanel(document);
      const type = $(document, 'todayOpsPlanItemType');
      const forged = document.createElement('option');
      forged.value = 'admin_override';
      forged.textContent = '조작된 종류';
      type.append(forged);
      type.value = 'admin_override';
      $(document, 'todayOpsPlanItemTitle').value = '항목';
      $(document, 'todayOpsPlanItemAdd').click();
      expect($(document, 'todayOpsPlanManualList').children).toHaveLength(0);
      expect($(document, 'todayOpsPlanManualStatus').textContent).toContain('항목 종류');
    });

    it('resets the manual builder synchronously when the today view is refreshed', async () => {
      const { document, ops } = planSetup();
      await openPanel(document);
      $(document, 'todayOpsPlanItemTitle').value = '새로고침 전 항목';
      $(document, 'todayOpsPlanItemAdd').click();
      $(document, 'todayOpsPlanItemTitle').value = '입력 중';
      const pending = ops.refresh();
      expect($(document, 'todayOpsPlanManualList').children).toHaveLength(0);
      expect($(document, 'todayOpsPlanItemTitle').value).toBe('');
      await pending;
    });

    it('drops a late plan and progress load for student A after student B is opened', async () => {
      const ctx = setup();
      const { document } = ctx;
      const holds = [];
      ctx.client.from = vi.fn((table) => {
        const query = { student: null };
        const builder = {
          select: () => builder,
          eq: (col, val) => { if (col === 'student_id') query.student = val; return builder; },
          order: () => builder,
          then: (resolveFn) => {
            const rows = table === 'daily_learning_plans'
              ? [{ id: `${query.student}-plan`, status: 'draft', source_revision: 1, created_via: 'admin', daily_learning_plan_items: [{ id: 'x', item_type: 'note', title: `${query.student} 초안`, sort_order: 1 }] }]
              : [{ id: `${query.student}-t`, sequence: 1, title: `${query.student} 진도`, status: 'queued' }];
            if (query.student === 's2') holds.push(() => resolveFn({ data: rows, error: null }));
            else resolveFn({ data: rows, error: null });
          },
        };
        return builder;
      });
      await flush();
      document.querySelector('[data-bucket="late"]').click();
      cardButton(document, '학습계획').click(); // A = s2, loads held
      await flush();
      document.querySelector('[data-bucket="missing"]').click();
      cardButton(document, '학습계획').click(); // B = s1
      await flush();
      expect($(document, 'todayOpsPlanDraft').textContent).toContain('s1 초안');
      holds.forEach((release) => release());
      await flush();
      expect($(document, 'todayOpsPlanDraft').textContent).toContain('s1 초안');
      expect($(document, 'todayOpsPlanDraft').textContent).not.toContain('s2');
      expect($(document, 'todayOpsProgressCurrent').textContent).toContain('s1 진도');
      expect($(document, 'todayOpsProgressCurrent').textContent).not.toContain('s2');
    });

    it('keeps generate, publish and approve as separate RPCs with their own local status', async () => {
      const { document, calls } = planSetup({ rpc: {
        admin_regenerate_learning_plan: { data: { plan_id: 'p3', revision: 3 }, error: null },
        admin_approve_new_progress: { data: null, error: null },
      } });
      await openPanel(document);
      $(document, 'todayOpsPlanRegenerate').click();
      await flush(); await flush();
      const planRpcs = () => calls.map((c) => c[0]).filter((name) => /learning_plan|new_progress/.test(name));
      expect(planRpcs()).toEqual(['admin_regenerate_learning_plan']);
      expect($(document, 'todayOpsPlanGenerateStatus').textContent).toContain('새 초안');
      expect($(document, 'todayOpsPlanPublishStatus').textContent).toBe('');
      $(document, 'todayOpsPlanApprove').click();
      await flush(); await flush();
      expect(planRpcs()).toEqual(['admin_regenerate_learning_plan', 'admin_approve_new_progress']);
      expect(calls.find((c) => c[0] === 'admin_approve_new_progress')[1]).toEqual({ p_plan_id: 'p1' });
      expect($(document, 'todayOpsPlanApproveStatus').textContent).toContain('새 진도 시작');
    });

    it('reloads server truth after an approve conflict and never claims the approval', async () => {
      const { document, reads } = planSetup({ rpc: {
        admin_approve_new_progress: { data: null, error: { code: '40001', message: 'learning plan state changed' } },
      } });
      await openPanel(document);
      const before = reads.filter((r) => r.table === 'daily_learning_plans').length;
      $(document, 'todayOpsPlanApprove').click();
      await flush(); await flush();
      expect(reads.filter((r) => r.table === 'daily_learning_plans').length).toBeGreaterThan(before);
      expect($(document, 'todayOpsPlanApproveStatus').textContent).toContain('다른 사용자가 먼저 변경');
      expect($(document, 'todayOpsPlanApproveStatus').textContent).not.toContain('승인했습니다');
    });

    it('explains why approval is not available instead of ignoring the click', async () => {
      const { document, calls } = planSetup({ plans: [PLANS[1]] });
      await openPanel(document);
      $(document, 'todayOpsPlanApprove').click();
      await flush();
      expect(calls.some((c) => c[0] === 'admin_approve_new_progress')).toBe(false);
      expect($(document, 'todayOpsPlanApproveStatus').textContent).toContain('먼저 3단계');
    });

    it('never references the removed prefix textarea', () => {
      expect(kioskOperationsJs).not.toContain('todayOpsPlanLines');
      expect(adminHtml).not.toContain('todayOpsPlanLines');
    });
  });

  it('lets the owner review and approve message templates before any automatic outbox is queued', async () => {
    const { document, client, calls } = setup({ rpc: { admin_approve_message_template: { data: null, error: null } } });
    client.from = vi.fn((table) => {
      const rows = table === 'message_templates'
        ? [{ template_code: 'attendance_late', message_type: 'late', body: '<b>#{학생명}</b> 지각', approved: false }, { template_code: 'attendance_present', message_type: 'present', body: '출석', approved: true }]
        : [];
      const builder = { select: () => builder, eq: () => builder, order: () => builder, then: (resolveFn) => resolveFn({ data: rows, error: null }) };
      return builder;
    });
    await flush();
    $(document, 'todayOpsSetup').open = true;
    $(document, 'todayOpsSetup').dispatchEvent(new document.defaultView.Event('toggle'));
    await flush();
    const items = document.querySelectorAll('#todayOpsTemplates li');
    expect(items).toHaveLength(2);
    expect(document.querySelector('#todayOpsTemplates b')).toBeNull();
    expect(items[0].textContent).toContain('<b>#{학생명}</b> 지각');
    expect(items[1].textContent).toContain('승인됨');
    expect(items[1].querySelector('button')).toBeNull();
    items[0].querySelector('button').click();
    await flush();
    expect(calls.find((c) => c[0] === 'admin_approve_message_template')[1]).toEqual({ p_template_code: 'attendance_late' });
  });
});

describe('admin today operations · draft parent messages', () => {
  const draftSnapshot = (drafts, total = drafts.length, extra = {}) => ({
    ...snapshot(),
    draft_messages: drafts,
    queues: { draft_messages: { total, has_more: total > drafts.length, next_cursor: total > drafts.length ? 'draft-cursor-1' : null } },
    ...extra,
  });
  const d1 = { id: 'dm1', attendance_id: 'old-r1', student_name: '<b>하나</b>', message_type: 'present', status: 'draft', created_at: '2099-11-15T06:55:00.000Z', recipient_label: '보호자', template_approved: true };
  const d2 = { id: 'dm2', attendance_id: 'old-r1', student_name: '하나', message_type: 'checkout', status: 'draft', created_at: '2099-11-15T08:05:00.000Z', recipient_label: '보호자', template_approved: false };

  it('shows draft messages as their own bucket with the full-queue aggregate count', async () => {
    const { document } = setup({ rpc: { admin_today_operations: { data: draftSnapshot([d1, d2], 3), error: null } } });
    await flush();
    expect(countOf(document, 'message_draft')).toBe('3');
    document.querySelector('[data-bucket="message_draft"]').click();
    const cards = [...document.querySelectorAll('#todayOpsList article')];
    expect(cards).toHaveLength(2);
    expect(cards[0].querySelector('h4').textContent).toBe('<b>하나</b>');
    expect(cards[0].querySelector('b')).toBeNull();
    expect(cards[0].textContent).toContain('출석 알림 승인 대기');
    expect(cards[1].textContent).toContain('템플릿 승인 필요');
    expect($(document, 'todayOpsMore').hidden).toBe(false);
  });

  it('approves one draft through admin_approve_parent_message and refreshes every count and list', async () => {
    let loads = 0;
    const { document, calls } = setup({ rpc: {
      admin_approve_parent_message: { data: null, error: null },
      admin_today_operations: () => { loads += 1; return { data: loads > 1 ? draftSnapshot([d2], 1) : draftSnapshot([d1, d2]), error: null }; },
    } });
    await flush();
    document.querySelector('[data-bucket="message_draft"]').click();
    const approve = [...document.querySelectorAll('#todayOpsList article')][0];
    [...approve.querySelectorAll('button')].find((b) => b.textContent === '승인 후 발송').click();
    await flush();
    expect(calls.filter((c) => c[0] === 'admin_approve_parent_message')).toEqual([['admin_approve_parent_message', { p_message_id: 'dm1' }]]);
    expect(loads).toBe(2);
    expect(countOf(document, 'message_draft')).toBe('1');
    expect([...document.querySelectorAll('#todayOpsList article')]).toHaveLength(1);
    expect($(document, 'todayOpsResult').textContent).toBe('알림을 승인해 발송 대기열에 넣었습니다.');
  });

  it('cancels a stale draft and reports template/state failures truthfully', async () => {
    const { document, calls } = setup({ rpc: {
      admin_today_operations: { data: draftSnapshot([d1, d2]), error: null },
      admin_cancel_parent_message: { data: null, error: null },
      admin_approve_parent_message: { data: null, error: { code: '40001', message: 'parent message state changed' } },
    } });
    await flush();
    document.querySelector('[data-bucket="message_draft"]').click();
    [...document.querySelectorAll('#todayOpsList article')[0].querySelectorAll('button')].find((b) => b.textContent === '승인 후 발송').click();
    await flush();
    expect($(document, 'todayOpsResult').textContent).toBe('다른 사용자가 먼저 변경했습니다. 최신 상태를 확인해 주세요.');
    [...document.querySelectorAll('#todayOpsList article')[1].querySelectorAll('button')].find((b) => b.textContent === '발송 안 함').click();
    await flush();
    expect(calls.find((c) => c[0] === 'admin_cancel_parent_message')[1]).toEqual({ p_message_id: 'dm2', p_expected_status: 'draft' });
    expect($(document, 'todayOpsResult').textContent).toBe('알림을 발송하지 않도록 취소했습니다.');
  });

  it('sends the displayed status as the cancel CAS and never reports a conflicting cancel as success or refreshes for it', async () => {
    let loads = 0;
    const approved = { ...d1, id: 'dm3', status: 'approved' };
    const { document, calls } = setup({ rpc: {
      admin_today_operations: () => { loads += 1; return { data: draftSnapshot([approved, d2]), error: null }; },
      admin_cancel_parent_message: (args) => (args.p_message_id === 'dm3'
        ? { data: null, error: { code: '40001', message: 'parent message state changed' } }
        : { data: null, error: null }),
    } });
    await flush();
    document.querySelector('[data-bucket="message_draft"]').click();
    const loadsBefore = loads;
    [...document.querySelectorAll('#todayOpsList article')[0].querySelectorAll('button')].find((b) => b.textContent === '발송 안 함').click();
    await flush();
    expect(calls.filter((c) => c[0] === 'admin_cancel_parent_message').map((c) => c[1])).toEqual([{ p_message_id: 'dm3', p_expected_status: 'approved' }]);
    expect($(document, 'todayOpsResult').textContent).toBe('다른 사용자가 먼저 변경했습니다. 최신 상태를 확인해 주세요.');
    expect(loads).toBe(loadsBefore);
    [...document.querySelectorAll('#todayOpsList article')[1].querySelectorAll('button')].find((b) => b.textContent === '발송 안 함').click();
    await flush();
    expect($(document, 'todayOpsResult').textContent).toBe('알림을 발송하지 않도록 취소했습니다.');
    expect(loads).toBe(loadsBefore + 1);
  });

  it('keeps pagination pinned to the same canonical Home instant', async () => {
    const asOf = '2099-11-16T14:59:59.000Z';
    const { document, calls } = setup({
      snapshotAsOf: () => asOf,
      rpc: {
        admin_today_operations_v1: { data: draftSnapshot([d1], 2), error: null },
        admin_operations_queue_page_v1: { data: { items: [d2], has_more: false, next_cursor: null }, error: null },
      },
    });
    await flush();
    document.querySelector('[data-bucket="message_draft"]').click();
    $(document, 'todayOpsMore').click();
    await flush();
    expect(calls.find((call) => call[0] === 'admin_operations_queue_page_v1')[1]).toEqual({
      p_queue: 'draft_messages', p_cursor: 'draft-cursor-1', p_as_of: asOf,
    });
    expect(calls.some(([name]) => name === 'admin_operations_queue_page')).toBe(false);
    expect([...document.querySelectorAll('#todayOpsList article')]).toHaveLength(2);
  });

  it('pages the draft queue through the keyset RPC', async () => {
    const { document, calls } = setup({ rpc: {
      admin_today_operations: { data: draftSnapshot([d1], 2), error: null },
      admin_operations_queue_page: { data: { items: [d2], has_more: false, next_cursor: null }, error: null },
    } });
    await flush();
    document.querySelector('[data-bucket="message_draft"]').click();
    $(document, 'todayOpsMore').click();
    await flush();
    expect(calls.find((c) => c[0] === 'admin_operations_queue_page')[1]).toEqual({ p_queue: 'draft_messages', p_cursor: 'draft-cursor-1' });
    expect([...document.querySelectorAll('#todayOpsList article')]).toHaveLength(2);
    expect(countOf(document, 'message_draft')).toBe('2');
    expect($(document, 'todayOpsMore').hidden).toBe(true);
  });
});
