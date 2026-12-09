import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { activateAdminView, bindAdminShell, ADMIN_MOBILE_QUERY } from '../src/portal/admin-shell.js';

const root = resolve(import.meta.dirname, '..');
const html = readFileSync(resolve(root, 'admin/index.html'), 'utf8');
const css = readFileSync(resolve(root, 'src/portal/portal.css'), 'utf8');
const adminJs = readFileSync(resolve(root, 'src/portal/admin.js'), 'utf8');

const MAJOR = ['adminDashboard', 'todayOpsSection', 'sessionPilotSection', 'admissionsSection', 'consultationScheduleSection',
  'studentsSection', 'attendanceSection', 'manageSection', 'reviewSection', 'questionsSection', 'calendarSection'];

const NAV = [
  ['홈', [['전체 지표', 'dashboard', '', 'adminDashboard']]],
  ['오늘', [['오늘 출결', 'today-attendance', '', 'todayOpsSection'], ['오늘 수업', 'today-class', '', 'sessionPilotSection']]],
  ['학생', [['입학·상담', 'admissions', '', 'admissionsSection'], ['학습시간 배정', 'consultation-schedule', '', 'consultationScheduleSection'],
    ['학생 명단', 'students', '', 'studentsSection'], ['계정 관리', 'manage', 'users', 'manageSection']]],
  ['수업·학습', [['출결·보강 대장', 'attendance', '', 'attendanceSection'], ['후속 확인', 'manage', 'action', 'manageSection'],
    ['과제·제출', 'manage', 'workflows', 'manageSection'], ['제출 검토', 'review', '', 'reviewSection'], ['질문', 'questions', '', 'questionsSection']]],
  ['운영 정보', [['학교 일정', 'calendar', '', 'calendarSection']]],
  ['외부 도구', [['매쓰플랫', null, '', null]]],
];

function setup({ mobile = false } = {}) {
  const dom = new JSDOM(html, { url: 'https://example.test/admin/', pretendToBeVisual: true });
  const queries = [];
  dom.window.matchMedia = (query) => { queries.push(query); return { matches: mobile, addEventListener() {} }; };
  const { document } = dom.window;
  const navigations = [];
  bindAdminShell(document, (view, target) => {
    navigations.push([view, target]);
    activateAdminView(document, view, target);
  });
  activateAdminView(document, 'dashboard');
  return { dom, document, navigations, queries };
}
const $ = (document, id) => document.getElementById(id);
const visibleMajor = (document) => MAJOR.filter((id) => !$(document, id).hidden);
const navItem = (document, label) => [...document.querySelectorAll('#adminSidebar nav button, #adminSidebar nav a')]
  .find((node) => node.textContent.trim().endsWith(label));

describe('Phase B app shell — information architecture', () => {
  it('groups the sidebar into the real-feature menu only, in order', () => {
    const { document } = setup();
    const nav = document.querySelector('#adminSidebar nav');
    const groups = [];
    for (const node of nav.children) {
      if (node.tagName === 'P') groups.push([node.textContent.trim(), []]);
      else groups.at(-1)[1].push([...node.childNodes].filter((child) => child.nodeType !== 1 || child.getAttribute('aria-hidden') !== 'true').map((child) => child.textContent).join('').trim());
    }
    expect(groups).toEqual(NAV.map(([group, items]) => [group, items.map(([label]) => label)]));
    expect(nav.querySelector('a').getAttribute('href')).toBe('https://teacher.mathflat.com');
    expect(nav.querySelector('a').getAttribute('rel')).toContain('noopener');
  });

  it('drops duplicate launchers, quick tabs and non-functional mock menus', () => {
    for (const marker of ['id=adminTaskHome', 'data-admin-task=', 'data-admin-task-back', 'id=adminQuickTabs', 'id=adminLearningPanel',
      'id=withdrawalsSection', 'data-admin-view=withdrawals', '퇴원 관리', 'id=adminTodayFlow']) {
      expect(html, marker).not.toContain(marker);
    }
    expect(adminJs).not.toContain('adminQuickTabs');
    expect(adminJs).not.toContain('updateTodayFlow');
  });

  it('keeps every major panel as a sibling in one view container, never nested under the home', () => {
    const { document } = setup();
    const container = $(document, 'adminViews');
    for (const id of MAJOR) {
      expect($(document, id).parentElement, id).toBe(container);
      expect($(document, id).tagName, id).not.toBe('DETAILS');
    }
  });

  it.each(NAV.flatMap(([group, items]) => items.filter(([, view]) => view).map((item) => [group, ...item])))(
    '%s › %s replaces the whole main panel', (group, label, view, target, panelId) => {
      const { document, navigations } = setup();
      navItem(document, label).click();
      expect(navigations.at(-1)).toEqual([view, target]);
      expect(visibleMajor(document)).toEqual([panelId]);
      const current = [...document.querySelectorAll('[data-admin-view][aria-current="page"]')];
      expect(current).toHaveLength(1);
      expect(current[0].textContent).toContain(label);
      expect($(document, 'adminCrumbGroup').textContent).toBe(group);
      expect($(document, 'adminCrumbTitle').textContent).toBe(label);
      expect($(document, 'adminViewTitle').textContent).toBe(label);
      expect($(document, 'adminViewDescription').textContent.length).toBeGreaterThan(5);
    });

  it('opens the dashboard as 전체 지표 with the agreed description', () => {
    const { document } = setup();
    expect(visibleMajor(document)).toEqual(['adminDashboard']);
    expect($(document, 'adminViewTitle').textContent).toBe('전체 지표');
    expect($(document, 'adminViewDescription').textContent).toBe('학원 전체 운영 상태를 한 화면에서 확인합니다.');
    expect($(document, 'adminCrumbGroup').textContent).toBe('홈');
  });

  it('shows the student-status follow-up view under 후속 확인 without a second sidebar entry', () => {
    const { document } = setup();
    activateAdminView(document, 'manage', 'students');
    expect(visibleMajor(document)).toEqual(['manageSection']);
    expect($(document, 'studentStatusSection').hidden).toBe(false);
    expect($(document, 'actionSection').hidden).toBe(true);
    expect(document.querySelector('[data-admin-view][aria-current="page"]').textContent).toContain('후속 확인');
    expect($(document, 'adminViewTitle').textContent).toBe('학생별 학습상태');
  });

  it('opens account and assignment history lists directly instead of behind a collapsed summary', () => {
    const { document } = setup();
    activateAdminView(document, 'manage', 'users');
    expect($(document, 'userListPanel').open).toBe(true);
    expect($(document, 'workflowHistoryPanel').hidden).toBe(true);
    activateAdminView(document, 'manage', 'workflows');
    expect($(document, 'workflowHistoryPanel').open).toBe(true);
    expect($(document, 'userListPanel').hidden).toBe(true);
  });

  it('offers a 44px back-to-home control outside the home that restores focus to the launcher', () => {
    const { document, navigations } = setup();
    const back = $(document, 'adminViewBack');
    expect(back.hidden).toBe(true);
    const launcher = navItem(document, '질문');
    launcher.focus();
    launcher.click();
    expect(back.hidden).toBe(false);
    back.click();
    expect(navigations.at(-1)).toEqual(['dashboard', '']);
    expect(visibleMajor(document)).toEqual(['adminDashboard']);
    expect(back.hidden).toBe(true);
    expect(document.activeElement).toBe(launcher);
    expect(css).toMatch(/\.admin-view-back\{[^}]*min-height:44px/);
  });

  it('keeps today attendance settings as a sub-panel of the same screen, closed on every entry', () => {
    const { document } = setup();
    navItem(document, '오늘 출결').click();
    const tabs = [...document.querySelectorAll('#todayOpsViewSwitch [role=tab]')];
    expect(tabs.map((tab) => tab.textContent.trim())).toEqual(['출결 현황', '운영 설정']);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect($(document, 'todayOpsMainView').hidden).toBe(false);
    expect($(document, 'todayOpsSettingsView').hidden).toBe(true);
    expect($(document, 'todayOpsSchedules').closest('#todayOpsSettingsView')).not.toBeNull();
    expect($(document, 'todayOpsSetup').closest('#todayOpsSettingsView')).not.toBeNull();
    tabs[1].click();
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    expect($(document, 'todayOpsMainView').hidden).toBe(true);
    expect($(document, 'todayOpsSettingsView').hidden).toBe(false);
    $(document, 'todayOpsSchedules').open = true;
    navItem(document, '오늘 수업').click();
    navItem(document, '오늘 출결').click();
    expect($(document, 'todayOpsSettingsView').hidden).toBe(true);
    expect($(document, 'todayOpsSchedules').open).toBe(false);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
  });

  it('keeps the daily report only on 오늘 수업 and the 360 view read-only inside 학생 명단', () => {
    const { document } = setup();
    expect($(document, 'dailyReportWorkbench').closest('#sessionPilotSection')).not.toBeNull();
    expect($(document, 'student360').closest('#studentsSection')).not.toBeNull();
    expect($(document, 'student360').querySelector('form')).toBeNull();
  });

  it('uses the 1023px drawer breakpoint with inert background, Escape close and focus restore', () => {
    expect(ADMIN_MOBILE_QUERY).toBe('(max-width:1023px)');
    const { dom, document, queries } = setup({ mobile: true });
    expect(queries).toContain('(max-width:1023px)');
    const toggle = $(document, 'adminMenuToggle');
    expect($(document, 'adminSidebar').hasAttribute('inert')).toBe(true);
    toggle.click();
    expect($(document, 'adminShellMain').hasAttribute('inert')).toBe(true);
    expect(document.activeElement).toBe($(document, 'adminMenuClose'));
    document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
    expect($(document, 'adminShell').dataset.menuOpen).toBe('false');
    expect(document.activeElement).toBe(toggle);
    toggle.click();
    navItem(document, '학생 명단').click();
    expect($(document, 'adminShell').dataset.menuOpen).toBe('false');
    expect(visibleMajor(document)).toEqual(['studentsSection']);
  });

  it('clears secrets and today-task state on every navigation through one view switch', () => {
    const switchTab = adminJs.slice(adminJs.indexOf('async function switchTab('), adminJs.indexOf('bindAdminShell(document'));
    expect(switchTab.indexOf('studentRegistry.clearSecret()')).toBeLessThan(switchTab.indexOf('activateAdminView(document, tab, target)'));
    expect(switchTab.indexOf('todayOperations?.leaveTask()')).toBeLessThan(switchTab.indexOf('activateAdminView(document, tab, target)'));
    expect(switchTab).toContain("if (todayAttendance) await refreshTodayOperations(navigation, bucket, asOf)");
    expect(switchTab).toContain("if (todayClass) await refreshSessionPilot(navigation)");
    expect(switchTab).toContain('if (dashboard) await refreshAdminHome(navigation)');
    expect(adminJs).not.toContain('onTaskEnter');
  });
});

describe('Phase B app shell — mockup design tokens and responsive contract', () => {
  it('paints the authenticated shell with the mockup tokens', () => {
    expect(css).toMatch(/\.admin-authenticated \.admin-shell\{[^}]*grid-template-columns:248px minmax\(0,1fr\)/);
    expect(css).toMatch(/\.admin-authenticated \.admin-sidebar\{[^}]*background:#0a1530/);
    expect(css).toMatch(/\.admin-authenticated \.admin-sidebar-nav button\[aria-current=page\]\{[^}]*background:#13254d;[^}]*color:#7dd3fc/);
    expect(css).toMatch(/\.admin-authenticated \.admin-shell-main\{[^}]*background:#f3f6fa/);
    expect(css).toMatch(/\.academy-topbar\{[^}]*min-height:68px/);
    expect(css).toMatch(/\.admin-authenticated \.admin-views\{[^}]*padding:24px 32px 56px/);
    expect(css).toMatch(/--font-sans:'IBM Plex Sans KR'/);
  });

  it('switches to an off-canvas drawer below 1024px and 16px padding below 768px', () => {
    const drawer = css.slice(css.lastIndexOf('@media(max-width:1023px)'));
    expect(drawer).toMatch(/\.admin-authenticated \.admin-sidebar\{[^}]*position:fixed[^}]*transform:translateX\(-100%\)/);
    expect(drawer).toMatch(/\.admin-shell\[data-menu-open=true\] \.admin-sidebar\{[^}]*transform:none/);
    expect(drawer).toMatch(/\.admin-authenticated \.admin-menu-toggle\{[^}]*display:inline-flex/);
    const phone = css.slice(css.lastIndexOf('@media(max-width:767px)'));
    expect(phone).toMatch(/\.admin-authenticated \.admin-views\{[^}]*padding:16px/);
    expect(css).toMatch(/\.admin-authenticated \.admin-sidebar-nav button,\.admin-authenticated \.admin-sidebar-nav a\{[^}]*min-height:44px/);
    expect(css).toMatch(/@media\(prefers-reduced-motion:reduce\)\{[^}]*\.admin-sidebar\{[^}]*transition:none/);
  });
});
