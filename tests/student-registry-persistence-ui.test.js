import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { bindStudentRegistry, TEST_STUDENTS } from '../src/portal/student-registry.js';

function persistenceDom() {
  return new JSDOM(`
    <strong id="studentRegistryModeLabel">테스트 데이터 모드</strong><span id="studentRegistryModeCopy"></span>
    <button id="studentRegistryNewButton" disabled>학생 등록</button>
    <input id="studentRegistrySearch">
    <select id="studentRegistryStatus"><option value="">전체</option><option value="active">재원</option><option value="paused">휴원</option><option value="returning">복학예정</option><option value="withdrawn">퇴원</option></select>
    <strong id="studentRegistryCount"></strong>
    <table><tbody id="studentRegistryRows"></tbody></table><div id="studentRegistryEmpty" hidden></div>
    <aside id="studentRegistryDetail" hidden>
      <strong id="studentRegistryDetailName"></strong><span id="studentRegistryTestBadge"></span>
      <form id="studentRegistryForm">
        <input name="name"><select name="status"><option value="active">재원</option><option value="paused">휴원</option><option value="returning">복학예정</option><option value="withdrawn">퇴원</option></select>
        <input name="grade"><input name="school"><input name="course"><input name="classGroup">
        <input name="guardianName"><input name="guardianPhone"><input name="registeredOn"><textarea name="note"></textarea>
        <fieldset id="studentRegistrationSchedule"><select name="scheduleMode"><option value="basic">기본</option><option value="intensive">집중</option></select>
          <input name="scheduleEffectiveFrom" type="date"><input name="scheduleEffectiveTo" type="date">
          ${[0, 1, 2].map((n) => `<select data-registration-slot-weekday="${n}"><option value="1">월</option><option value="2">화</option><option value="3">수</option><option value="4">목</option><option value="5">금</option><option value="6">토</option></select><input data-registration-slot-time="${n}" type="time">`).join('')}
        </fieldset>
        <input name="isTestData" type="checkbox"><button id="studentRegistrySubmit" type="submit">저장</button>
        <p id="studentRegistryPersistenceHelp"></p>
      </form>
      <section id="studentRegistryAttendanceCode" hidden>
        <button id="studentRegistryCopyCode" type="button" hidden>번호 복사</button>
        <p id="studentRegistryCodeSecret"></p>
      </section>
    </aside>
    <p id="studentRegistryStatusMessage"></p>
  `);
}

// Phase G: the detail is read/copy only. Any button in the attendance section other than copy is an
// issue/rotate/convert authority, and none may exist.
const issueControls = (doc) => [...doc.querySelectorAll('#studentRegistryAttendanceCode button')]
  .filter((button) => button.id !== 'studentRegistryCopyCode')
  .map((button) => button.textContent);

function deferredValue() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

const savedStudent = (overrides = {}) => ({
  id: 'db-student-1', name: '저장학생', status: 'active', grade: '중등 1학년', school: '저장중학교',
  course: '', classGroup: '', guardianName: '저장보호자', guardianPhone: '010-0000-0099', registeredOn: '2026-10-31',
  note: '', isTestData: true, accountProfileId: null, ...overrides,
});

describe('persistent student registry UI', () => {
  it('switches from fixtures to remote rows only after an authenticated load succeeds', async () => {
    const dom = persistenceDom();
    const repository = { list: vi.fn().mockResolvedValue([savedStudent()]), create: vi.fn(), update: vi.fn() };
    const controller = bindStudentRegistry(dom.window.document, TEST_STUDENTS, { repository });

    expect(dom.window.document.getElementById('studentRegistryRows').textContent).toContain('홍길동1');
    await controller.loadRemote();

    expect(dom.window.document.getElementById('studentRegistryRows').textContent).toContain('저장학생');
    expect(dom.window.document.getElementById('studentRegistryRows').textContent).not.toContain('홍길동1');
    expect(dom.window.document.getElementById('studentRegistryModeLabel').textContent).toBe('실제 저장 모드');
    expect(dom.window.document.getElementById('studentRegistryPersistenceHelp').textContent).toContain('실제 저장');
    expect(dom.window.document.getElementById('studentRegistryNewButton').disabled).toBe(false);
    expect(controller.state.mode).toBe('persistent');
  });

  it('keeps clearly labeled fixtures when the migration is missing but surfaces permission failures', async () => {
    const missingDom = persistenceDom();
    const missing = { code: 'PGRST205', message: "Could not find the table 'public.students'" };
    const fallback = bindStudentRegistry(missingDom.window.document, TEST_STUDENTS, {
      repository: { list: vi.fn().mockRejectedValue(missing) },
    });
    await expect(fallback.loadRemote()).resolves.toBe(false);
    expect(missingDom.window.document.getElementById('studentRegistryRows').textContent).toContain('홍길동1');
    expect(missingDom.window.document.getElementById('studentRegistryNewButton').disabled).toBe(true);
    expect(missingDom.window.document.getElementById('studentRegistryModeCopy').textContent).toContain('migration 적용 전');
    expect(missingDom.window.document.getElementById('studentRegistryPersistenceHelp').textContent).toContain('새로고침하면 초기화');

    const deniedDom = persistenceDom();
    const denied = { code: '42501', message: 'permission denied for table students' };
    const blocked = bindStudentRegistry(deniedDom.window.document, TEST_STUDENTS, {
      repository: { list: vi.fn().mockRejectedValue(denied) },
    });
    await expect(blocked.loadRemote()).rejects.toBe(denied);
    expect(deniedDom.window.document.getElementById('studentRegistryStatusMessage').textContent).toContain('불러오지 못했습니다');
  });

  it('creates a student through the RPC repository and reloads server truth', async () => {
    const dom = persistenceDom();
    const created = savedStudent({ id: 'db-student-2', name: '신규학생' });
    const repository = {
      list: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([created]),
      create: vi.fn().mockResolvedValue('db-student-2'),
      update: vi.fn(),
    };
    const issueAttendanceCode = vi.fn().mockResolvedValue({ code: '482913', issue_kind: 'issued' });
    const controller = bindStudentRegistry(dom.window.document, TEST_STUDENTS, { repository, issueAttendanceCode });
    await controller.loadRemote();
    dom.window.document.getElementById('studentRegistryNewButton').click();
    const form = dom.window.document.getElementById('studentRegistryForm');
    form.elements.name.value = '신규학생';
    form.elements.grade.value = '중등 1학년';
    form.elements.school.value = '테스트중학교';
    form.elements.status.value = 'active';
    form.elements.isTestData.checked = true;
    form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await controller.whenIdle();

    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      name: '신규학생', isTestData: true, registeredOn: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      schedule: {
        mode: 'basic', effectiveFrom: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), effectiveTo: '',
        slots: [{ weekday: 1, start_time: '15:00' }, { weekday: 3, start_time: '17:30' }, { weekday: 5, start_time: '20:00' }],
      },
    }));
    expect(issueAttendanceCode).toHaveBeenCalledWith('db-student-2');
    expect(repository.list).toHaveBeenCalledTimes(2);
    expect(dom.window.document.getElementById('studentRegistryRows').textContent).toContain('신규학생');
    expect(dom.window.document.getElementById('studentRegistryRows').textContent).not.toContain('482913');
    expect(dom.window.document.getElementById('studentRegistryStatusMessage').textContent).toContain('등록하고 첫 출석번호를 발급했습니다');
    const secret = dom.window.document.getElementById('studentRegistryCodeSecret').textContent;
    expect(secret).toContain('신규학생');
    expect(secret).toContain('482913');
    expect(secret).toContain('학생 상세를 다시 열어 확인할 수 있습니다');
    // Opening any detail synchronously clears the just-issued rendering before an optional fresh read.
    dom.window.document.querySelector('button[data-student-id="db-student-2"]').click();
    expect(dom.window.document.getElementById('studentRegistryCodeSecret').textContent).toBe('');
  });

  it('withholds attendance authority and shows explicit retry guidance for an indeterminate registration', async () => {
    const dom = persistenceDom();
    const indeterminate = Object.assign(new Error('등록 결과 확인 필요/같은 내용 재시도'), { code: 'REGISTRATION_INDETERMINATE' });
    const repository = {
      list: vi.fn().mockResolvedValue([]), create: vi.fn().mockRejectedValue(indeterminate), update: vi.fn(),
    };
    const issueAttendanceCode = vi.fn();
    const controller = bindStudentRegistry(dom.window.document, TEST_STUDENTS, { repository, issueAttendanceCode });
    await controller.loadRemote();
    dom.window.document.getElementById('studentRegistryNewButton').click();
    const form = dom.window.document.getElementById('studentRegistryForm');
    form.elements.name.value = '확인필요';
    form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await controller.whenIdle();

    expect(issueAttendanceCode).not.toHaveBeenCalled();
    expect(dom.window.document.getElementById('studentRegistryCodeSecret').textContent).toBe('');
    const copy = dom.window.document.getElementById('studentRegistryStatusMessage').textContent;
    expect(copy).toBe('등록 결과 확인 필요/같은 내용 재시도');
    expect(copy).not.toContain('학생 정보를 저장하지 못했습니다');
  });

  // Phase F flips the Phase D expectation: a `none` read after an unconfirmed first issuance cannot
  // prove the request is not still running, so issuance is never re-offered.
  it('keeps the registered student, reports an unconfirmed first code, and never re-offers issuance after a none read', async () => {
    const dom = persistenceDom();
    const created = savedStudent({ id: 'db-student-3', name: '부분성공' });
    const repository = {
      list: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([created]),
      create: vi.fn().mockResolvedValue('db-student-3'),
      update: vi.fn(),
    };
    const issueAttendanceCode = vi.fn()
      .mockRejectedValueOnce(new Error('attendance service unavailable'))
      .mockResolvedValueOnce({ code: '730148', issue_kind: 'issued' });
    // Phase D: the lost first issuance is reconciled by the current-number read before any retry.
    const readAttendanceCode = vi.fn().mockResolvedValue({ state: 'none' });
    const controller = bindStudentRegistry(dom.window.document, TEST_STUDENTS, { repository, issueAttendanceCode, readAttendanceCode });
    await controller.loadRemote();
    dom.window.document.getElementById('studentRegistryNewButton').click();
    const form = dom.window.document.getElementById('studentRegistryForm');
    form.elements.name.value = '부분성공';
    form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await controller.whenIdle();
    await controller.whenIdle();

    const message = dom.window.document.getElementById('studentRegistryStatusMessage').textContent;
    expect(message).toContain('학생은 등록됐습니다');
    expect(message).toContain('발급 결과를 확인할 수 없습니다');
    expect(message).not.toContain('attendance service unavailable');
    expect(message).not.toContain('등록하고 첫 출석번호를 발급했습니다');
    expect(readAttendanceCode).toHaveBeenCalledWith('db-student-3');
    expect(issueControls(dom.window.document)).toEqual([]);
    expect(repository.create).toHaveBeenCalledTimes(1);
    expect(dom.window.document.getElementById('studentRegistryRows').textContent).toContain('부분성공');
    // The created student's detail stays open and explains the state; there is no retry path.
    expect(dom.window.document.getElementById('studentRegistryDetail').hidden).toBe(false);
    expect(dom.window.document.getElementById('studentRegistryAttendanceCode').hidden).toBe(false);
    expect(dom.window.document.getElementById('studentRegistryCodeSecret').textContent).toContain('발급된 출석번호가 없습니다');
    expect(dom.window.document.getElementById('studentRegistryCodeSecret').textContent).toContain('안전한 발급 기능이 준비될 때까지');
    expect(issueAttendanceCode).toHaveBeenCalledTimes(1);
    expect(dom.window.document.getElementById('studentRegistryCodeSecret').textContent).not.toContain('730148');
  });

  it('loads the current attendance number only after a saved student detail is opened', async () => {
    const dom = persistenceDom();
    const readAttendanceCode = vi.fn().mockResolvedValue({ state: 'retrievable', code: '482913' });
    const repository = { list: vi.fn().mockResolvedValue([savedStudent()]), create: vi.fn(), update: vi.fn() };
    const controller = bindStudentRegistry(dom.window.document, TEST_STUDENTS, { repository, readAttendanceCode });

    await controller.loadRemote();
    expect(readAttendanceCode).not.toHaveBeenCalled();
    dom.window.document.querySelector('button[data-student-id="db-student-1"]').click();
    await controller.whenIdle();

    expect(readAttendanceCode).toHaveBeenCalledWith('db-student-1');
    expect(dom.window.document.getElementById('studentRegistryCodeSecret').textContent).toContain('현재 출석번호: 482913');
  });

  // Phase F: the legacy explanation stays, but the one-time conversion is not offered for now.
  it('explains that a legacy number keeps working but cannot be shown, without offering conversion', async () => {
    const dom = persistenceDom();
    const readAttendanceCode = vi.fn().mockResolvedValue({ state: 'legacy_unavailable' });
    const repository = { list: vi.fn().mockResolvedValue([savedStudent()]), create: vi.fn(), update: vi.fn() };
    const controller = bindStudentRegistry(dom.window.document, TEST_STUDENTS, { repository, readAttendanceCode });

    await controller.loadRemote();
    dom.window.document.querySelector('button[data-student-id="db-student-1"]').click();
    await controller.whenIdle();

    const copy = dom.window.document.getElementById('studentRegistryCodeSecret').textContent;
    expect(copy).toContain('기존 번호는 계속 작동');
    expect(copy).toContain('복구할 수 없');
    expect(copy).toContain('안전한 발급 기능이 준비될 때까지');
    expect(copy).not.toContain('발급된 출석번호가 없습니다');
    expect(issueControls(dom.window.document)).toEqual([]);
    expect(dom.window.document.getElementById('studentRegistryCopyCode').hidden).toBe(true);
  });

  describe('read-only attendance controls follow the reader result', () => {
    async function openWith(result, { copyText = vi.fn(async () => {}), issueAttendanceCode = vi.fn() } = {}) {
      const dom = persistenceDom();
      const doc = dom.window.document;
      const readAttendanceCode = vi.fn().mockResolvedValue(result);
      const repository = { list: vi.fn().mockResolvedValue([savedStudent()]), create: vi.fn(), update: vi.fn() };
      const controller = bindStudentRegistry(doc, TEST_STUDENTS, { repository, readAttendanceCode, issueAttendanceCode, copyText });
      await controller.loadRemote();
      doc.querySelector('button[data-student-id="db-student-1"]').click();
      await controller.whenIdle();
      return { doc, controller, copyText, issueAttendanceCode };
    }

    // Phase G flips the Phase F 번호 변경 offer: a retrievable number is read/copy only.
    it('offers only 번호 복사 for a retrievable number and copies only that number', async () => {
      const { doc, copyText, issueAttendanceCode } = await openWith({ state: 'retrievable', code: '482913' });
      expect(issueControls(doc)).toEqual([]);
      const copy = doc.getElementById('studentRegistryCopyCode');
      expect(copy.hidden).toBe(false);
      expect(copy.textContent).toBe('번호 복사');
      copy.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(copyText).toHaveBeenCalledWith('482913');
      expect(issueAttendanceCode).not.toHaveBeenCalled();
      const status = doc.getElementById('studentRegistryStatusMessage').textContent;
      expect(status).toContain('복사했습니다');
      expect(status).not.toMatch(/\d{6}/);
    });

    it('fails closed on an unknown state or invalid code: no number, no copy, no issue offer', async () => {
      for (const response of [{ state: 'retrievable', code: '12a456' }, { state: 'retrievable', code: 482913 }, { state: 'mystery' }, null]) {
        const { doc, issueAttendanceCode } = await openWith(response);
        const secret = doc.getElementById('studentRegistryCodeSecret').textContent;
        expect(secret).toContain('불러오지 못했습니다');
        expect(secret).not.toContain('12a456');
        expect(secret).not.toContain('482913');
        expect(secret).not.toContain('발급된 출석번호가 없습니다');
        expect(doc.getElementById('studentRegistryCopyCode').hidden).toBe(true);
        expect(issueControls(doc)).toEqual([]);
        expect(issueAttendanceCode).not.toHaveBeenCalled();
      }
    });

    it('keeps the number visible and out of the status message when the clipboard fails', async () => {
      const copyText = vi.fn(async () => { throw new Error('denied 482913'); });
      const { doc } = await openWith({ state: 'retrievable', code: '482913' }, { copyText });
      doc.getElementById('studentRegistryCopyCode').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(doc.getElementById('studentRegistryCodeSecret').textContent).toContain('482913');
      expect(doc.getElementById('studentRegistryCopyCode').hidden).toBe(false);
      const status = doc.getElementById('studentRegistryStatusMessage').textContent;
      expect(status).toContain('복사하지 못했습니다');
      expect(status).not.toMatch(/\d{6}/);
    });

    // Phase F flips the earlier 출석번호 발급 offer for `none`.
    it('offers neither issuance nor copy when no number exists', async () => {
      const { doc } = await openWith({ state: 'none' });
      expect(issueControls(doc)).toEqual([]);
      expect(doc.getElementById('studentRegistryCopyCode').hidden).toBe(true);
    });

    // Phase G removes detail rotation; clearSecret still retires the shown number and its copy action.
    it('clearSecret retires a retrievable number and its copy action', async () => {
      const { doc, controller, copyText, issueAttendanceCode } = await openWith({ state: 'retrievable', code: '482913' });
      expect(doc.getElementById('studentRegistryCodeSecret').textContent).toContain('482913');
      expect(doc.getElementById('studentRegistryCopyCode').hidden).toBe(false);
      expect(issueAttendanceCode).not.toHaveBeenCalled();
      controller.clearSecret();
      expect(doc.getElementById('studentRegistryCodeSecret').textContent).toBe('');
      expect(doc.getElementById('studentRegistryCopyCode').hidden).toBe(true);
      doc.getElementById('studentRegistryCopyCode').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(copyText).not.toHaveBeenCalled();
    });
  });

  // Phase G removed detail rotation, so only the one-time registration issuance can be ambiguous.
  describe('Phase D — registration issuance network ambiguity (no request-id idempotency)', () => {
    const UNCONFIRMED = '발급 결과를 확인할 수 없습니다. 번호가 바뀌었을 수 있으니 현재 번호를 다시 확인해 주세요.';
    const lost = {
      'network failure': () => Promise.reject(new TypeError('Failed to fetch')),
      timeout: () => Promise.reject(Object.assign(new Error('signal timed out 654321'), { name: 'TimeoutError' })),
      'unknown server error': () => Promise.reject(new Error('edge function 500 654321')),
      'malformed success': () => Promise.resolve({ code: '12-345', issue_kind: 'issued' }),
      'null success': () => Promise.resolve(null),
    };
    const text = (doc, id) => doc.getElementById(id).textContent;
    const expectUnconfirmedMessage = (doc, label) => {
      const message = text(doc, 'studentRegistryStatusMessage');
      expect(message, label).toContain(UNCONFIRMED);
      expect(message, label).not.toContain('발급하지 못했습니다');
      expect(message, label).not.toContain('발급에 실패했습니다');
      expect(message, label).not.toContain('다시 시도');
      expect(message, label).not.toContain('다시 발급해');
      expect(message, label).not.toMatch(/\d{6}|Failed|edge|timed/);
    };
    async function register({ issue, reads }) {
      const dom = persistenceDom();
      const doc = dom.window.document;
      const created = savedStudent({ id: 'db-student-3', name: '부분성공' });
      const repository = {
        list: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([created]),
        create: vi.fn().mockResolvedValue('db-student-3'),
        update: vi.fn(),
      };
      const queue = [...reads];
      const readAttendanceCode = vi.fn(() => { const next = queue.shift(); return typeof next === 'function' ? next() : Promise.resolve(next); });
      const issueAttendanceCode = vi.fn(issue);
      const controller = bindStudentRegistry(doc, TEST_STUDENTS, { repository, readAttendanceCode, issueAttendanceCode });
      await controller.loadRemote();
      doc.getElementById('studentRegistryNewButton').click();
      const form = doc.getElementById('studentRegistryForm');
      form.elements.name.value = '부분성공';
      form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
      await controller.whenIdle();
      await controller.whenIdle();
      return { doc, controller, repository, issueAttendanceCode, readAttendanceCode };
    }

    for (const [label, issue] of Object.entries(lost)) {
      it(`keeps the registration and reconciles a lost first issuance (${label}) via the current-number read`, async () => {
        const { doc, repository, issueAttendanceCode, readAttendanceCode } = await register({ issue, reads: [{ state: 'retrievable', code: '730148' }] });
        const message = text(doc, 'studentRegistryStatusMessage');
        expect(message, label).toContain('학생은 등록됐습니다');
        expectUnconfirmedMessage(doc, label);
        expect(repository.create, label).toHaveBeenCalledTimes(1);
        expect(readAttendanceCode, label).toHaveBeenCalledWith('db-student-3');
        expect(text(doc, 'studentRegistryCodeSecret'), label).toContain('730148');
        // Phase G: a retrieved number is read/copy only — no change action is restored.
        expect(doc.getElementById('studentRegistryCopyCode').hidden, label).toBe(false);
        expect(issueControls(doc), label).toEqual([]);
        expect(issueAttendanceCode, label).toHaveBeenCalledTimes(1);
      });
    }

    it('stays read-only after registration when the reconciliation read fails', async () => {
      const { doc } = await register({ issue: lost['network failure'], reads: [() => Promise.reject(new TypeError('Failed to fetch'))] });
      expectUnconfirmedMessage(doc, 'read failure');
      expect(doc.getElementById('studentRegistryDetail').hidden).toBe(false);
      expect(issueControls(doc)).toEqual([]);
      expect(doc.getElementById('studentRegistryCopyCode').hidden).toBe(true);
    });

    it('keeps the unconfirmed-registration warning across reopen until a later read proves the number', async () => {
      for (const failedRead of [() => Promise.reject(new TypeError('Failed to fetch')), { state: 'mystery' }, { state: 'retrievable', code: '1' }]) {
        const { doc, controller, issueAttendanceCode } = await register({
          issue: lost['network failure'], reads: [failedRead, failedRead, { state: 'retrievable', code: '730148' }],
        });
        expect(text(doc, 'studentRegistryCodeSecret')).toContain('직전 발급 결과가 아직 확인되지 않았');
        expect(doc.getElementById('studentRegistryCopyCode').hidden).toBe(true);
        // Leaving and reopening the same detail is still unresolved while the read keeps failing.
        controller.clearSecret();
        doc.querySelector('button[data-student-id="db-student-3"]').click();
        await controller.whenIdle();
        expect(text(doc, 'studentRegistryCodeSecret')).toContain('직전 발급 결과가 아직 확인되지 않았');
        // A later successful read resolves it, still without any change action.
        controller.clearSecret();
        doc.querySelector('button[data-student-id="db-student-3"]').click();
        await controller.whenIdle();
        expect(text(doc, 'studentRegistryCodeSecret')).toContain('730148');
        expect(issueControls(doc)).toEqual([]);
        expect(issueAttendanceCode).toHaveBeenCalledTimes(1);
      }
    });
  });

  describe('Phase F — read-first: no issuance for none/legacy until safe issuance exists', () => {
    const text = (doc, id) => doc.getElementById(id).textContent;
    // An issue/rotate/convert control an operator could actually press.
    const issueEnabled = (doc) => {
      const button = doc.getElementById('studentRegistryIssueCode');
      return Boolean(button) && !button.disabled && !button.closest('[hidden]');
    };
    const lost = {
      'network failure': () => Promise.reject(new TypeError('Failed to fetch')),
      'malformed success': () => Promise.resolve({ code: '12-345', issue_kind: 'issued' }),
      'null success': () => Promise.resolve(null),
    };
    async function open({ reads, issue = vi.fn(), withReader = true, settle = true }) {
      const dom = persistenceDom();
      const doc = dom.window.document;
      const queue = [...reads];
      const readAttendanceCode = vi.fn(() => { const next = queue.shift(); return typeof next === 'function' ? next() : Promise.resolve(next); });
      const issueAttendanceCode = vi.fn(issue);
      const repository = { list: vi.fn().mockResolvedValue([savedStudent()]), create: vi.fn(), update: vi.fn() };
      const controller = bindStudentRegistry(doc, TEST_STUDENTS, { repository, issueAttendanceCode, ...(withReader ? { readAttendanceCode } : {}) });
      await controller.loadRemote();
      doc.querySelector('button[data-student-id="db-student-1"]').click();
      if (settle) await controller.whenIdle();
      return { doc, controller, readAttendanceCode, issueAttendanceCode };
    }
    const reopen =async (doc, controller) => {
      controller.clearSecret();
      doc.querySelector('button[data-student-id="db-student-1"]').click();
      await controller.whenIdle();
    };

    it('never exposes an enabled issue or conversion control for none or legacy_unavailable', async () => {
      for (const state of ['none', 'legacy_unavailable']) {
        const { doc, controller, issueAttendanceCode } = await open({ reads: [{ state }] });
        expect(issueEnabled(doc), state).toBe(false);
        expect(doc.getElementById('studentRegistryCopyCode').hidden, state).toBe(true);
        const secret = text(doc, 'studentRegistryCodeSecret');
        expect(secret, state).toContain('안전한 발급 기능이 준비될 때까지');
        expect(secret, state).toContain('사용할 수 없습니다');
        expect(secret, state).not.toMatch(/눌러 발급하세요|다시 시도|잠시 후|전환하면 이후에는/);
        await controller.whenIdle();
        expect(issueAttendanceCode, state).not.toHaveBeenCalled();
      }
    });

    // Phase G flips the Phase F rotation offer: even a proven retrievable read offers no change action.
    it('offers no rotation in flight, after a retrievable read, without a reader, or after a failed read', async () => {
      const pending = deferredValue();
      const waiting = await open({ reads: [() => pending.promise], settle: false });
      expect(issueEnabled(waiting.doc)).toBe(false);
      pending.resolve({ state: 'retrievable', code: '482913' });
      await waiting.controller.whenIdle();
      expect(waiting.issueAttendanceCode).not.toHaveBeenCalled();
      expect(issueEnabled(waiting.doc)).toBe(false);
      expect(issueControls(waiting.doc)).toEqual([]);
      const noReader = await open({ reads: [], withReader: false });
      expect(issueEnabled(noReader.doc)).toBe(false);
      for (const failed of [() => Promise.reject(new TypeError('Failed to fetch')), { state: 'mystery' }, { state: 'retrievable', code: '1' }]) {
        const { doc, issueAttendanceCode } = await open({ reads: [failed] });
        expect(issueEnabled(doc)).toBe(false);
        expect(issueAttendanceCode).not.toHaveBeenCalled();
      }
    });

    it('a lost first issuance at registration followed by none or legacy never makes issuance reachable', async () => {
      for (const state of ['none', 'legacy_unavailable']) {
        const dom = persistenceDom();
        const doc = dom.window.document;
        const created = savedStudent({ id: 'db-student-3', name: '부분성공' });
        const repository = { list: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([created]), create: vi.fn().mockResolvedValue('db-student-3'), update: vi.fn() };
        const issueAttendanceCode = vi.fn(lost['network failure']);
        const readAttendanceCode = vi.fn(async () => ({ state }));
        const controller = bindStudentRegistry(doc, TEST_STUDENTS, { repository, readAttendanceCode, issueAttendanceCode });
        await controller.loadRemote();
        doc.getElementById('studentRegistryNewButton').click();
        doc.getElementById('studentRegistryForm').elements.name.value = '부분성공';
        doc.getElementById('studentRegistryForm').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
        await controller.whenIdle();
        await controller.whenIdle();
        expect(text(doc, 'studentRegistryStatusMessage'), state).toContain('학생은 등록됐습니다');
        expect(issueEnabled(doc), state).toBe(false);
        expect(issueControls(doc), state).toEqual([]);
        expect(issueAttendanceCode, state).toHaveBeenCalledTimes(1);
        expect(repository.create, state).toHaveBeenCalledTimes(1);
      }
    });

    it('retrievable read and copy keep working, and no read in any state invokes issuance', async () => {
      for (const result of [{ state: 'retrievable', code: '482913' }, { state: 'none' }, { state: 'legacy_unavailable' }, { state: 'mystery' }, null]) {
        const { doc, controller, readAttendanceCode, issueAttendanceCode } = await open({ reads: [result, result] });
        await reopen(doc, controller);
        expect(readAttendanceCode).toHaveBeenCalledTimes(2);
        expect(issueAttendanceCode).not.toHaveBeenCalled();
        if (result?.state === 'retrievable') {
          expect(text(doc, 'studentRegistryCodeSecret')).toContain('482913');
          expect(doc.getElementById('studentRegistryCopyCode').hidden).toBe(false);
        } else {
          expect(issueEnabled(doc)).toBe(false);
        }
      }
    });

    it('never tells the operator to issue or reissue from the detail after registration', async () => {
      // Issuer not wired: nothing was sent.
      const dom = persistenceDom();
      const doc = dom.window.document;
      const repository = { list: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([savedStudent({ id: 'db-student-4', name: '번호없음' })]), create: vi.fn().mockResolvedValue('db-student-4'), update: vi.fn() };
      const controller = bindStudentRegistry(doc, TEST_STUDENTS, { repository, readAttendanceCode: vi.fn(async () => ({ state: 'none' })) });
      await controller.loadRemote();
      doc.getElementById('studentRegistryNewButton').click();
      doc.getElementById('studentRegistryForm').elements.name.value = '번호없음';
      doc.getElementById('studentRegistryForm').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
      await controller.whenIdle();
      const message = text(doc, 'studentRegistryStatusMessage');
      expect(message).toContain('학생은 등록됐지만');
      expect(message).not.toMatch(/상세에서 (재)?발급해 주세요/);
      expect(message).toContain('안전한 발급 기능이 준비될 때까지');
      // Issued, but there is no secret container to show it in: read it from the detail instead.
      const hidden = persistenceDom();
      hidden.window.document.getElementById('studentRegistryCodeSecret').remove();
      const second = bindStudentRegistry(hidden.window.document, TEST_STUDENTS, {
        repository: { list: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([savedStudent({ id: 'db-student-5', name: '표시불가' })]), create: vi.fn().mockResolvedValue('db-student-5'), update: vi.fn() },
        issueAttendanceCode: vi.fn().mockResolvedValue({ code: '482913', issue_kind: 'issued' }),
      });
      await second.loadRemote();
      hidden.window.document.getElementById('studentRegistryNewButton').click();
      hidden.window.document.getElementById('studentRegistryForm').elements.name.value = '표시불가';
      hidden.window.document.getElementById('studentRegistryForm').dispatchEvent(new hidden.window.Event('submit', { cancelable: true }));
      await second.whenIdle();
      const shownLater = hidden.window.document.getElementById('studentRegistryStatusMessage').textContent;
      expect(shownLater).toContain('첫 출석번호를 발급했지만');
      expect(shownLater).not.toContain('재발급');
      expect(shownLater).toContain('현재 번호를 확인');
    });

    it('admin help copy no longer promises a one-time conversion', async () => {
      const { readFileSync } = await import('node:fs');
      const html = readFileSync(new URL('../admin/index.html', import.meta.url), 'utf8');
      const start = html.indexOf('<section id=studentRegistryAttendanceCode');
      const section = html.slice(start, html.indexOf('</section>', start));
      expect(section).toContain('출석번호 확인');
      expect(section).toContain('안전한 발급 기능이 준비될 때까지');
      expect(section).not.toContain('한 번 새 번호로 전환하면 이후 계속 확인할 수 있습니다');
      expect(section).not.toContain('출석번호 발급·변경');
    });
  });

  describe('Phase G — admin detail has no issuance or rotation authority', () => {
    const DETAIL_UNAVAILABLE = '관리자 상세의 새 번호 발급·변경은 서버의 안전한 발급 기능이 준비될 때까지 사용할 수 없습니다.';
    const text = (doc, id) => doc.getElementById(id).textContent;
    // Uses the shipped admin/index.html attendance section, so the markup under test is production's.
    async function productionSection() {
      const { readFileSync } = await import('node:fs');
      const html = readFileSync(new URL('../admin/index.html', import.meta.url), 'utf8');
      const start = html.indexOf('<section id=studentRegistryAttendanceCode');
      return html.slice(start, html.indexOf('</section>', start) + '</section>'.length);
    }
    async function productionDom() {
      const dom = persistenceDom();
      dom.window.document.getElementById('studentRegistryAttendanceCode').outerHTML = await productionSection();
      return dom;
    }
    // Every control in the attendance section an operator could press, other than copying the number.
    const exposedIssueControls = (doc) => [...doc.querySelectorAll('#studentRegistryAttendanceCode button')]
      .filter((button) => button.id !== 'studentRegistryCopyCode' && !button.disabled && !button.closest('[hidden]'))
      .map((button) => button.textContent);
    async function open(dom, { read, issueAttendanceCode = vi.fn(), copyText = vi.fn(async () => {}), settle = true }) {
      const doc = dom.window.document;
      const readAttendanceCode = vi.fn(typeof read === 'function' ? read : async () => read);
      const repository = { list: vi.fn().mockResolvedValue([savedStudent()]), create: vi.fn(), update: vi.fn() };
      const controller = bindStudentRegistry(doc, TEST_STUDENTS, { repository, readAttendanceCode, issueAttendanceCode, copyText });
      await controller.loadRemote();
      doc.querySelector('button[data-student-id="db-student-1"]').click();
      if (settle) await controller.whenIdle();
      return { doc, controller, readAttendanceCode, issueAttendanceCode, copyText };
    }

    it('a retrievable read shows and copies the current number but exposes no change action and never issues', async () => {
      const { doc, issueAttendanceCode, copyText } = await open(await productionDom(), { read: { state: 'retrievable', code: '482913' } });
      expect(doc.getElementById('studentRegistryAttendanceCode').hidden).toBe(false);
      expect(text(doc, 'studentRegistryCodeSecret')).toContain('현재 출석번호: 482913');
      expect(text(doc, 'studentRegistryCodeSecret')).toContain(DETAIL_UNAVAILABLE);
      expect(doc.getElementById('studentRegistryIssueCode')).toBeNull();
      expect(exposedIssueControls(doc)).toEqual([]);
      const copy = doc.getElementById('studentRegistryCopyCode');
      expect(copy.hidden).toBe(false);
      copy.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(copyText).toHaveBeenCalledWith('482913');
      expect(issueAttendanceCode).not.toHaveBeenCalled();
    });

    it('none, legacy, unknown, pending and failed reads expose no issue, rotate or convert control', async () => {
      const reads = {
        none: { state: 'none' },
        legacy_unavailable: { state: 'legacy_unavailable' },
        unknown: { state: 'mystery' },
        malformed: { state: 'retrievable', code: '1' },
        failed: () => Promise.reject(new TypeError('Failed to fetch')),
      };
      for (const [label, read] of Object.entries(reads)) {
        const { doc, issueAttendanceCode } = await open(await productionDom(), { read });
        expect(exposedIssueControls(doc), label).toEqual([]);
        expect(doc.getElementById('studentRegistryCopyCode').hidden, label).toBe(true);
        expect(issueAttendanceCode, label).not.toHaveBeenCalled();
        if (label === 'none' || label === 'legacy_unavailable') expect(text(doc, 'studentRegistryCodeSecret'), label).toContain(DETAIL_UNAVAILABLE);
      }
      const pending = deferredValue();
      const waiting = await open(await productionDom(), { read: () => pending.promise, settle: false });
      expect(exposedIssueControls(waiting.doc)).toEqual([]);
      pending.resolve({ state: 'retrievable', code: '482913' });
      await waiting.controller.whenIdle();
      expect(exposedIssueControls(waiting.doc)).toEqual([]);
      expect(waiting.issueAttendanceCode).not.toHaveBeenCalled();
    });

    it('a stale issue button forced enabled and clicked cannot invoke issuance: no detail listener is wired', async () => {
      // A legacy #studentRegistryIssueCode, as an old cached page might still carry.
      const dom = persistenceDom();
      dom.window.document.getElementById('studentRegistryCopyCode')
        .insertAdjacentHTML('beforebegin', '<button id="studentRegistryIssueCode" type="button">번호 변경</button>');
      const { doc, controller, issueAttendanceCode } = await open(dom, { read: { state: 'retrievable', code: '482913' } });
      const stale = doc.getElementById('studentRegistryIssueCode');
      stale.hidden = false;
      stale.disabled = false;
      stale.click();
      stale.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      await controller.whenIdle();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(issueAttendanceCode).not.toHaveBeenCalled();
      expect(text(doc, 'studentRegistryCodeSecret')).toContain('현재 출석번호: 482913');
      expect(text(doc, 'studentRegistryStatusMessage')).not.toMatch(/발급|재발급/);
      expect(Object.keys(controller).filter((key) => /issue|rotate/i.test(key))).toEqual([]);
      const { readFileSync } = await import('node:fs');
      const source = readFileSync(new URL('../src/portal/student-registry.js', import.meta.url), 'utf8');
      expect(source).not.toContain('studentRegistryIssueCode');
    });

    it('registration still issues the first number exactly once, and the later detail cannot issue again', async () => {
      const dom = await productionDom();
      const doc = dom.window.document;
      const created = savedStudent({ id: 'db-student-2', name: '신규학생' });
      const repository = { list: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([created]), create: vi.fn().mockResolvedValue('db-student-2'), update: vi.fn() };
      const issueAttendanceCode = vi.fn().mockResolvedValue({ code: '482913', issue_kind: 'issued' });
      const readAttendanceCode = vi.fn(async () => ({ state: 'retrievable', code: '482913' }));
      const controller = bindStudentRegistry(doc, TEST_STUDENTS, { repository, issueAttendanceCode, readAttendanceCode });
      await controller.loadRemote();
      doc.getElementById('studentRegistryNewButton').click();
      doc.getElementById('studentRegistryForm').elements.name.value = '신규학생';
      doc.getElementById('studentRegistryForm').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
      await controller.whenIdle();
      expect(issueAttendanceCode).toHaveBeenCalledTimes(1);
      expect(issueAttendanceCode).toHaveBeenCalledWith('db-student-2');
      expect(text(doc, 'studentRegistryStatusMessage')).toContain('등록하고 첫 출석번호를 발급했습니다');
      expect(text(doc, 'studentRegistryCodeSecret')).toContain('482913');
      expect(exposedIssueControls(doc)).toEqual([]);
      controller.clearSecret();
      doc.querySelector('button[data-student-id="db-student-2"]').click();
      await controller.whenIdle();
      expect(text(doc, 'studentRegistryCodeSecret')).toContain('현재 출석번호: 482913');
      expect(exposedIssueControls(doc)).toEqual([]);
      expect(issueAttendanceCode).toHaveBeenCalledTimes(1);
      expect(repository.create).toHaveBeenCalledTimes(1);
    });

    it('admin help copy says detail issuance/change is unavailable and promises no rotation', async () => {
      const section = await productionSection();
      expect(section).not.toContain('studentRegistryIssueCode');
      expect(section).not.toContain('>번호 변경<');
      expect(section).not.toContain('이전 번호는 즉시 폐기');
      expect(section).toContain('출석번호 확인');
      expect(section).toContain(DETAIL_UNAVAILABLE);
    });
  });

  // Phase G: the section is read-only; the reissue half of this test was removed with detail rotation.
  it('shows the read-only attendance section only for saved students in persistent mode', async () => {
    const dom = persistenceDom();
    const issueAttendanceCode = vi.fn();
    const readAttendanceCode = vi.fn().mockResolvedValue({ state: 'retrievable', code: '482913' });
    const repository = { list: vi.fn().mockResolvedValue([savedStudent()]), create: vi.fn(), update: vi.fn() };
    const controller = bindStudentRegistry(dom.window.document, TEST_STUDENTS, { repository, issueAttendanceCode, readAttendanceCode });
    dom.window.document.querySelector('button[data-student-id="test-student-1"]').click();
    expect(dom.window.document.getElementById('studentRegistryAttendanceCode').hidden).toBe(true);
    await controller.loadRemote();
    dom.window.document.getElementById('studentRegistryNewButton').click();
    expect(dom.window.document.getElementById('studentRegistryAttendanceCode').hidden).toBe(true);
    dom.window.document.querySelector('button[data-student-id="db-student-1"]').click();
    expect(dom.window.document.getElementById('studentRegistryAttendanceCode').hidden).toBe(false);
    await controller.whenIdle();
    expect(dom.window.document.getElementById('studentRegistryCodeSecret').textContent).toContain('482913');
    expect(issueControls(dom.window.document)).toEqual([]);
    expect(issueAttendanceCode).not.toHaveBeenCalled();
    expect(dom.window.document.getElementById('studentRegistryStatusMessage').textContent).not.toMatch(/\d{6}/);
  });

  it('shows the reloaded primary guardian after a successful persistent update', async () => {
    const dom = persistenceDom();
    const updated = savedStudent({ guardianName: '변경 보호자', guardianPhone: '010-1111-2222' });
    const repository = {
      list: vi.fn().mockResolvedValueOnce([savedStudent()]).mockResolvedValueOnce([updated]),
      create: vi.fn(),
      update: vi.fn().mockResolvedValue(undefined),
    };
    const controller = bindStudentRegistry(dom.window.document, TEST_STUDENTS, { repository });
    await controller.loadRemote();
    dom.window.document.querySelector('button[data-student-id="db-student-1"]').click();
    const form = dom.window.document.getElementById('studentRegistryForm');
    form.elements.guardianName.value = '변경 보호자';
    form.elements.guardianPhone.value = '010-1111-2222';
    form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await controller.whenIdle();

    expect(repository.update).toHaveBeenCalledWith('db-student-1', expect.objectContaining({
      guardianName: '변경 보호자', guardianPhone: '010-1111-2222',
    }));
    expect(dom.window.document.getElementById('studentRegistryRows').textContent).toContain('010-1111-2222');
    expect(dom.window.document.getElementById('studentRegistryStatusMessage').textContent).toContain('수정했습니다');
  });

  it('does not report success when the server rejects clearing an existing primary guardian', async () => {
    const dom = persistenceDom();
    const repository = {
      list: vi.fn().mockResolvedValue([savedStudent()]),
      create: vi.fn(),
      update: vi.fn().mockRejectedValue(new Error('primary guardian cannot be cleared')),
    };
    const controller = bindStudentRegistry(dom.window.document, TEST_STUDENTS, { repository });
    await controller.loadRemote();
    dom.window.document.querySelector('button[data-student-id="db-student-1"]').click();
    const form = dom.window.document.getElementById('studentRegistryForm');
    form.elements.guardianName.value = '';
    form.elements.guardianPhone.value = '';
    form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await controller.whenIdle();

    expect(repository.list).toHaveBeenCalledTimes(1);
    expect(dom.window.document.getElementById('studentRegistryStatusMessage').textContent).toContain('저장하지 못했습니다');
    expect(dom.window.document.getElementById('studentRegistryStatusMessage').textContent).not.toContain('수정했습니다');
  });

  it('reports a committed update separately when its follow-up refresh fails', async () => {
    const dom = persistenceDom();
    const refreshError = { code: 'NETWORK', message: 'offline' };
    const repository = {
      list: vi.fn().mockResolvedValueOnce([savedStudent()]).mockRejectedValueOnce(refreshError),
      create: vi.fn(),
      update: vi.fn().mockResolvedValue(undefined),
    };
    const controller = bindStudentRegistry(dom.window.document, TEST_STUDENTS, { repository });
    await controller.loadRemote();
    dom.window.document.querySelector('button[data-student-id="db-student-1"]').click();
    const form = dom.window.document.getElementById('studentRegistryForm');
    form.elements.grade.value = '중등 2학년';
    form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await controller.whenIdle();

    expect(repository.update).toHaveBeenCalledWith('db-student-1', expect.objectContaining({ grade: '중등 2학년' }));
    expect(dom.window.document.getElementById('studentRegistryStatusMessage').textContent).toContain('수정은 완료됐지만');
    expect(dom.window.document.getElementById('studentRegistryStatusMessage').textContent).toContain('새로고침');
  });

  describe('one-time attendance number boundary on partial refresh failure', () => {
    const SIX_DIGITS = /\d{6}/;
    async function createWithFailedRefresh(dom, { code = '482913' } = {}) {
      const repository = {
        list: vi.fn().mockResolvedValueOnce([savedStudent()]).mockRejectedValueOnce({ code: 'NETWORK', message: 'offline' }),
        create: vi.fn().mockResolvedValue('db-student-9'),
        update: vi.fn(),
      };
      const issueAttendanceCode = vi.fn().mockResolvedValue({ code, issue_kind: 'issued' });
      const controller = bindStudentRegistry(dom.window.document, TEST_STUDENTS, { repository, issueAttendanceCode });
      await controller.loadRemote();
      dom.window.document.getElementById('studentRegistryNewButton').click();
      const form = dom.window.document.getElementById('studentRegistryForm');
      form.elements.name.value = '새로고침실패';
      form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
      await controller.whenIdle();
      return { controller, repository, issueAttendanceCode };
    }

    it('never puts the raw code in the general status message and shows it only in the secret container', async () => {
      const dom = persistenceDom();
      await createWithFailedRefresh(dom);
      const doc = dom.window.document;
      const message = doc.getElementById('studentRegistryStatusMessage').textContent;
      expect(message).toContain('목록 새로고침에 실패했습니다');
      expect(message).not.toMatch(SIX_DIGITS);
      expect(doc.getElementById('studentRegistryCodeSecret').textContent).toContain('482913');
      expect(doc.getElementById('studentRegistryAttendanceCode').hidden).toBe(false);
      expect(issueControls(doc)).toEqual([]);
      const outsideSecret = [...doc.body.querySelectorAll('*')]
        .filter((node) => node.children.length === 0 && node.id !== 'studentRegistryCodeSecret')
        .map((node) => node.textContent).join(' ');
      expect(outsideSecret).not.toContain('482913');
    });

    it('clears the partially-shown code when the user starts another registration or opens a student', async () => {
      const dom = persistenceDom();
      await createWithFailedRefresh(dom);
      const doc = dom.window.document;
      doc.getElementById('studentRegistryNewButton').click();
      expect(doc.getElementById('studentRegistryCodeSecret').textContent).toBe('');
      expect(doc.getElementById('studentRegistryAttendanceCode').hidden).toBe(true);
      expect(doc.body.textContent).not.toContain('482913');

      const other = persistenceDom();
      await createWithFailedRefresh(other);
      other.window.document.querySelector('button[data-student-id="db-student-1"]').click();
      expect(other.window.document.getElementById('studentRegistryCodeSecret').textContent).toBe('');
      expect(other.window.document.body.textContent).not.toContain('482913');
      // Phase G: the detail never offers rotation.
      expect(issueControls(other.window.document)).toEqual([]);
    });

    it('exposes clearSecret for admin navigation and wipes the code on a roster reset', async () => {
      const dom = persistenceDom();
      const { controller, repository } = await createWithFailedRefresh(dom);
      controller.clearSecret();
      expect(dom.window.document.getElementById('studentRegistryCodeSecret').textContent).toBe('');
      expect(dom.window.document.body.textContent).not.toContain('482913');

      const reset = persistenceDom();
      const second = await createWithFailedRefresh(reset);
      second.repository.list.mockResolvedValueOnce([savedStudent()]);
      await second.controller.loadRemote();
      expect(reset.window.document.getElementById('studentRegistryCodeSecret').textContent).toBe('');
      expect(reset.window.document.body.textContent).not.toContain('482913');
      expect(repository.create).toHaveBeenCalledTimes(1);

      const adminJs = (await import('node:fs')).readFileSync(new URL('../src/portal/admin.js', import.meta.url), 'utf8');
      expect(adminJs).toMatch(/async function switchTab\([^)]*\) \{\s*studentRegistry[.]clearSecret\(\);/);
    });

    it('does not fall back to the status message when no secret container exists', async () => {
      const dom = persistenceDom();
      dom.window.document.getElementById('studentRegistryCodeSecret').remove();
      const repository = {
        list: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([savedStudent({ id: 'db-student-9', name: '새학생' })]),
        create: vi.fn().mockResolvedValue('db-student-9'),
        update: vi.fn(),
      };
      const controller = bindStudentRegistry(dom.window.document, TEST_STUDENTS, {
        repository, issueAttendanceCode: vi.fn().mockResolvedValue({ code: '482913', issue_kind: 'issued' }),
      });
      await controller.loadRemote();
      dom.window.document.getElementById('studentRegistryNewButton').click();
      const form = dom.window.document.getElementById('studentRegistryForm');
      form.elements.name.value = '새학생';
      form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
      await controller.whenIdle();
      expect(dom.window.document.body.textContent).not.toContain('482913');
    });
  });

  describe('late attendance-code responses after clearSecret (navigation/logout/pagehide)', () => {
    const SIX_DIGITS = /\d{6}/;
    function deferred() {
      let resolve; let reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    }
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    const text = (doc, id) => doc.getElementById(id).textContent;
    function expectNoRawCode(doc, code) {
      expect(text(doc, 'studentRegistryCodeSecret')).toBe('');
      expect(text(doc, 'studentRegistryStatusMessage')).not.toMatch(SIX_DIGITS);
      expect(text(doc, 'studentRegistryRows')).not.toContain(code);
      expect(doc.body.textContent).not.toContain(code);
    }

    // Phase G removed detail rotation, so its late-response tests were removed; registration remains.
    async function createWithPendingIssue() {
      const dom = persistenceDom();
      const doc = dom.window.document;
      const created = savedStudent({ id: 'db-student-7', name: '지연등록' });
      const repository = {
        list: vi.fn().mockResolvedValueOnce([savedStudent()]).mockResolvedValue([savedStudent(), created]),
        create: vi.fn().mockResolvedValue('db-student-7'),
        update: vi.fn(),
      };
      const issue = deferred();
      const issueAttendanceCode = vi.fn(() => issue.promise);
      const controller = bindStudentRegistry(doc, TEST_STUDENTS, { repository, issueAttendanceCode });
      await controller.loadRemote();
      doc.getElementById('studentRegistryNewButton').click();
      const form = doc.getElementById('studentRegistryForm');
      form.elements.name.value = '지연등록';
      form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
      await flush();
      expect(issueAttendanceCode).toHaveBeenCalledWith('db-student-7');
      return { doc, controller, issue, repository };
    }

    it('drops a late create→issue success after clearSecret', async () => {
      const { doc, controller, issue, repository } = await createWithPendingIssue();
      controller.clearSecret();
      issue.resolve({ code: '112233', issue_kind: 'issued' });
      await controller.whenIdle();
      expect(repository.create).toHaveBeenCalledTimes(1);
      expectNoRawCode(doc, '112233');
      expect(text(doc, 'studentRegistryStatusMessage')).not.toContain('첫 출석번호를 발급했습니다');
      expect(doc.getElementById('studentRegistryAttendanceCode').hidden).toBe(true);
      expect(controller.state.orphanSecret).toBe(false);
    });

    it('does not post a stale create→issue failure after clearSecret', async () => {
      const { doc, controller, issue } = await createWithPendingIssue();
      controller.clearSecret();
      issue.reject(new Error('late failure'));
      await controller.whenIdle();
      expect(text(doc, 'studentRegistryStatusMessage')).not.toContain('출석번호 발급에 실패했습니다');
      expect(text(doc, 'studentRegistryStatusMessage')).not.toContain('late failure');
      expectNoRawCode(doc, '112233');
    });

    it('drops a create→issue code when clearSecret happens during the follow-up refresh', async () => {
      const dom = persistenceDom();
      const doc = dom.window.document;
      const list = deferred();
      const repository = {
        list: vi.fn().mockResolvedValueOnce([savedStudent()]).mockImplementationOnce(() => list.promise),
        create: vi.fn().mockResolvedValue('db-student-7'),
        update: vi.fn(),
      };
      const issueAttendanceCode = vi.fn().mockResolvedValue({ code: '445566', issue_kind: 'issued' });
      const controller = bindStudentRegistry(doc, TEST_STUDENTS, { repository, issueAttendanceCode });
      await controller.loadRemote();
      doc.getElementById('studentRegistryNewButton').click();
      doc.getElementById('studentRegistryForm').elements.name.value = '지연등록';
      doc.getElementById('studentRegistryForm').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
      await flush();
      expect(repository.list).toHaveBeenCalledTimes(2);
      controller.clearSecret();
      list.resolve([savedStudent(), savedStudent({ id: 'db-student-7', name: '지연등록' })]);
      await controller.whenIdle();
      expectNoRawCode(doc, '445566');
      expect(text(doc, 'studentRegistryStatusMessage')).not.toContain('첫 출석번호를 발급했습니다');
    });
  });

  it('drops stale current-code reads on selection change and explicit clear', async () => {
    const dom = persistenceDom();
    const doc = dom.window.document;
    const pending = [];
    const deferredRead = () => {
      let resolve;
      const promise = new Promise((done) => { resolve = done; });
      pending.push({ promise, resolve });
      return promise;
    };
    const students = [
      savedStudent(),
      savedStudent({ id: 'db-student-2', name: '두번째학생' }),
    ];
    const readAttendanceCode = vi.fn(deferredRead);
    const repository = { list: vi.fn().mockResolvedValue(students), create: vi.fn(), update: vi.fn() };
    const controller = bindStudentRegistry(doc, TEST_STUDENTS, { repository, readAttendanceCode });
    await controller.loadRemote();

    doc.querySelector('button[data-student-id="db-student-1"]').click();
    doc.querySelector('button[data-student-id="db-student-2"]').click();
    pending[0].resolve({ state: 'retrievable', code: '111111' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(doc.body.textContent).not.toContain('111111');

    pending[1].resolve({ state: 'retrievable', code: '222222' });
    await controller.whenIdle();
    expect(doc.getElementById('studentRegistryCodeSecret').textContent).toContain('222222');

    doc.querySelector('button[data-student-id="db-student-1"]').click();
    controller.clearSecret();
    pending[2].resolve({ state: 'retrievable', code: '333333' });
    await controller.whenIdle();
    expect(doc.body.textContent).not.toContain('333333');
    expect(doc.getElementById('studentRegistryCodeSecret').textContent).toBe('');
  });
});
