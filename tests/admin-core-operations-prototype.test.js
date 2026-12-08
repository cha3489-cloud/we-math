import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { activateAdminView } from '../src/portal/admin-shell.js';

const root = resolve(import.meta.dirname, '..');
const read = (path) => readFileSync(resolve(root, path), 'utf8');

function prototypeDom() {
  return new JSDOM(`
    <button id="calendarNav" data-admin-view="calendar"></button>
    <button id="studentsNav" data-admin-view="students"></button>
    <span id="adminCrumbGroup"></span><span id="adminCrumbTitle"></span>
    <h1 id="adminViewTitle"></h1><p id="adminViewDescription"></p>
    <main id="adminDashboard"></main><section id="reviewSection"></section>
    <section id="manageSection"></section><section id="questionsSection"></section>
    <section id="calendarSection"></section><section id="studentsSection"></section>
  `);
}

describe('mockup-based core operations prototype', () => {
  it('ships the real reference-shaped work surfaces with only the explicitly approved synthetic pilot records', () => {
    const admin = read('admin/index.html');
    const registry = read('src/portal/student-registry.js');

    expect(admin).toContain('data-admin-view=calendar');
    expect(admin).toContain('data-admin-view=students');
    expect(admin).toContain('id=calendarSection');
    expect(admin).toContain('id=studentsSection');
    // Phase B: the non-saving 퇴원 관리 mock is not a real feature, so it is not shipped as a menu.
    expect(admin).not.toContain('data-admin-view=withdrawals');
    expect(admin).not.toContain('id=withdrawalsSection');
    expect(admin).toContain('업무 일정 등록');
    expect(admin).toContain('테스트 정보 수정');
    expect(admin).toContain('공식 학사일정 확인본');
    expect(admin).toContain('id=schoolCalendarGrid');
    expect(admin).toContain('id=calendarSchoolFilter');
    expect(registry).toContain("name: '홍길동1'");
    expect(registry).toContain("name: '홍길동2'");
    expect(registry).toContain("name: '홍길동3'");
    expect(registry).toContain('isTestData: true');
    expect(admin).not.toMatch(/재원생\s*96|퇴원생\s*12|김민수|이서연|박지우/);
  });

  it('preserves the mockup table and form contracts for each operation', () => {
    const admin = read('admin/index.html');

    for (const label of ['일정 유형', '날짜', '시작 시간', '종료 시간', '연결 대상', '담당자', '진행 상태', '메모']) {
      expect(admin).toContain(label);
    }
    for (const heading of ['학생명', '상태', '학년', '학교', '반', '과정', '보호자 연락처', '상세']) {
      expect(admin).toContain(`<th>${heading}</th>`);
    }
  });

  it('keeps attendance-number issuance above async student history so it cannot be pushed out of view', () => {
    const dom = new JSDOM(read('admin/index.html'));
    const document = dom.window.document;
    const detail = document.getElementById('studentRegistryDetail');
    const code = document.getElementById('studentRegistryAttendanceCode');
    const history = document.getElementById('student360');

    expect(code.parentElement).toBe(detail);
    expect(code.compareDocumentPosition(history) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('wires staged persistent storage into the student management surface without hiding fixture mode', () => {
    const admin = read('admin/index.html');
    const adminJs = read('src/portal/admin.js');

    for (const marker of [
      'id=studentRegistryModeLabel',
      'id=studentRegistryModeCopy',
      'id=studentRegistryNewButton',
      'id=studentRegistrySearch',
      'id=studentRegistryStatus',
      'id=studentRegistryRows',
      'id=studentRegistryDetail',
      'id=studentRegistryForm',
      'id=studentRegistryStatusMessage',
      'id=studentRegistrySubmit',
      'name=name',
      'name=isTestData',
      '테스트 데이터 모드',
    ]) expect(admin).toContain(marker);
    expect(adminJs).toContain("import { bindStudentRegistry } from './student-registry.js'");
    expect(adminJs).toContain("import { createStudentRegistryRepository } from './student-registry-repository.js'");
    expect(adminJs).toContain('const studentRegistry = bindStudentRegistry');
    expect(adminJs).toContain('repository: createStudentRegistryRepository(supabase)');
    expect(adminJs).toContain('await studentRegistry.loadRemote()');
  });

  it.each([
    ['calendar', '운영 정보', '학교 일정', '공식 학사일정'],
    ['students', '학생', '학생 명단', '학생 운영 원본'],
  ])('activates only the %s surface and updates its heading', (view, group, title, description) => {
    const dom = prototypeDom();
    const document = dom.window.document;

    activateAdminView(document, view);

    expect(document.getElementById(`${view}Section`).hidden).toBe(false);
    expect(document.querySelectorAll('[data-admin-view][aria-current="page"]')).toHaveLength(1);
    expect(document.querySelector(`[data-admin-view="${view}"]`).getAttribute('aria-current')).toBe('page');
    expect(document.getElementById('adminCrumbGroup').textContent).toBe(group);
    expect(document.getElementById('adminCrumbTitle').textContent).toBe(title);
    expect(document.getElementById('adminViewDescription').textContent).toContain(description);
  });

  it('styles dense desktop tables and switches to card-like rows on mobile', () => {
    const css = read('src/portal/portal.css');

    expect(css).toContain('.student-registry-layout:has(.student-registry-detail[hidden]){grid-template-columns:1fr}');
    expect(css).toContain('.operations-table');
    expect(css).toContain('.operations-split');
    expect(css).toMatch(/@media\(max-width:640px\)[\s\S]*[.]operations-table thead\{display:none\}/);
    expect(css).toMatch(/@media\(max-width:640px\)[\s\S]*[.]operations-table tr\{[^}]*display:grid/);
  });
});
