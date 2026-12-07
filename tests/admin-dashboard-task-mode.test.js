import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { activateAdminView, bindAdminShell } from '../src/portal/admin-shell.js';

const root = resolve(import.meta.dirname, '..');
const html = readFileSync(resolve(root, 'admin/index.html'), 'utf8');
const css = readFileSync(resolve(root, 'src/portal/portal.css'), 'utf8');

const PANELS = ['todayOpsSection', 'sessionPilotSection', 'adminLearningPanel'];

function setup({ onTaskEnter = () => {}, onTaskExit = () => {} } = {}) {
  const dom = new JSDOM(html, { url: 'https://example.test/admin/', pretendToBeVisual: true });
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {} });
  const { document } = dom.window;
  const navigations = [];
  bindAdminShell(document, (view, target) => {
    navigations.push(view);
    activateAdminView(document, view, target);
  }, { onTaskEnter, onTaskExit });
  activateAdminView(document, 'dashboard');
  return { dom, document, navigations };
}

const $ = (document, id) => document.getElementById(id);
const choice = (document, label) => [...document.querySelectorAll('#adminTaskHome button')]
  .find((button) => button.textContent.includes(label));
const visiblePanels = (document) => PANELS.filter((id) => !$(document, id).hidden);
const backButton = (document, panelId) => [...$(document, panelId).querySelectorAll('button')]
  .find((button) => button.textContent.trim() === '오늘 할 일로 돌아가기');
const pressEscape = (dom, target) => {
  const event = new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};

describe('admin today task mode', () => {
  it('opens the dashboard on a home with exactly three task choices and no panels', () => {
    const { document } = setup();
    const home = $(document, 'adminTaskHome');
    expect(home).not.toBeNull();
    expect(home.closest('#adminDashboard')).not.toBeNull();
    expect(home.hidden).toBe(false);
    const labels = [...home.querySelectorAll('button')].map((button) => button.textContent);
    expect(labels).toHaveLength(3);
    expect(labels[0]).toContain('오늘 출결 현황');
    expect(labels[1]).toContain('오늘 수업 입력');
    expect(labels[2]).toContain('과제·질문 처리');
    expect(visiblePanels(document)).toEqual([]);
  });

  it('wraps the learning workspace header and today flow in one learning panel', () => {
    const { document } = setup();
    const panel = $(document, 'adminLearningPanel');
    expect(panel).not.toBeNull();
    expect(panel.querySelector('.workspace-header')).not.toBeNull();
    expect(panel.querySelector('#adminTodayFlow')).not.toBeNull();
  });

  it('shows only the chosen panel when a task button is clicked', () => {
    const { document } = setup();

    choice(document, '오늘 출결 현황').click();
    expect(visiblePanels(document)).toEqual(['todayOpsSection']);
    expect($(document, 'adminTaskHome').hidden).toBe(true);

    backButton(document, 'todayOpsSection').click();
    choice(document, '오늘 수업 입력').click();
    expect(visiblePanels(document)).toEqual(['sessionPilotSection']);
    expect($(document, 'sessionPilotAdminTitle').textContent).toBe('오늘 수업 입력');

    backButton(document, 'sessionPilotSection').click();
    choice(document, '과제·질문 처리').click();
    expect(visiblePanels(document)).toEqual(['adminLearningPanel']);
    expect($(document, 'adminTaskHome').hidden).toBe(true);
  });

  it('returns home from the back button and restores focus to the launching choice', () => {
    const { document } = setup();
    for (const [label, panelId] of [['오늘 출결 현황', 'todayOpsSection'], ['오늘 수업 입력', 'sessionPilotSection'], ['과제·질문 처리', 'adminLearningPanel']]) {
      const launcher = choice(document, label);
      launcher.click();
      const back = backButton(document, panelId);
      expect(back).toBeDefined();
      back.click();
      expect($(document, 'adminTaskHome').hidden).toBe(false);
      expect(visiblePanels(document)).toEqual([]);
      expect(document.activeElement).toBe(launcher);
    }
  });

  it('treats task entry and both exit routes as application lifecycle boundaries', () => {
    const entered = [];
    const exited = [];
    const { dom, document } = setup({
      onTaskEnter: (panelId) => entered.push(panelId),
      onTaskExit: (panelId) => exited.push(panelId),
    });

    choice(document, '오늘 출결 현황').click();
    backButton(document, 'todayOpsSection').click();
    choice(document, '오늘 수업 입력').click();
    pressEscape(dom, $(document, 'sessionPilotRefresh'));
    choice(document, '과제·질문 처리').click();
    document.querySelector('[data-admin-view="attendance"]').click();

    expect(entered).toEqual(['todayOpsSection', 'sessionPilotSection', 'adminLearningPanel']);
    expect(exited).toEqual(['todayOpsSection', 'sessionPilotSection', 'adminLearningPanel']);
  });

  it('returns home on Escape and restores focus, unless a nested control already handled it', () => {
    const { dom, document } = setup();
    const launcher = choice(document, '오늘 수업 입력');
    launcher.click();

    const handledByForm = (event) => event.preventDefault();
    $(document, 'sessionPilotSection').addEventListener('keydown', handledByForm, { once: true });
    pressEscape(dom, $(document, 'sessionPilotRefresh'));
    expect(visiblePanels(document)).toEqual(['sessionPilotSection']);

    pressEscape(dom, $(document, 'sessionPilotRefresh'));
    expect(visiblePanels(document)).toEqual([]);
    expect($(document, 'adminTaskHome').hidden).toBe(false);
    expect(document.activeElement).toBe(launcher);
  });

  it('resets to home when the sidebar re-enters today tasks', () => {
    const { document, navigations } = setup();
    choice(document, '오늘 출결 현황').click();
    document.querySelector('[data-admin-view="attendance"]').click();
    document.querySelector('[data-admin-view="dashboard"]').click();
    expect(navigations).toEqual(['attendance', 'dashboard']);
    expect($(document, 'adminDashboard').hidden).toBe(false);
    expect($(document, 'adminTaskHome').hidden).toBe(false);
    expect(visiblePanels(document)).toEqual([]);

    choice(document, '과제·질문 처리').click();
    document.querySelector('[data-admin-view="dashboard"]').click();
    expect($(document, 'adminTaskHome').hidden).toBe(false);
    expect(visiblePanels(document)).toEqual([]);
  });

  it('closes setup details whenever a panel is opened', () => {
    const { document } = setup();
    const detailIds = ['todayOpsSchedules', 'todayOpsSetup', 'sessionPilotSettings', 'sessionPilotMetricsPanel'];
    for (const id of detailIds) $(document, id).open = true;
    choice(document, '오늘 출결 현황').click();
    for (const id of detailIds) expect($(document, id).open, id).toBe(false);

    backButton(document, 'todayOpsSection').click();
    for (const id of detailIds) $(document, id).open = true;
    choice(document, '오늘 수업 입력').click();
    for (const id of detailIds) expect($(document, id).open, id).toBe(false);
  });

  it('moves the pilot switch and its help into the pilot settings details', () => {
    const { document } = setup();
    const settings = $(document, 'sessionPilotSettings');
    expect(settings.tagName).toBe('DETAILS');
    expect(settings.closest('#sessionPilotSection')).not.toBeNull();
    expect(settings.querySelector(':scope > summary').textContent).toBe('수업 체크 시범 운영 설정');
    expect(settings.querySelector('#sessionPilotEnabled')).not.toBeNull();
    expect(settings.querySelector('#sessionPilotToggleHelp')).not.toBeNull();
  });

  it('labels the attendance sidebar entry as management', () => {
    const { document } = setup();
    expect(document.querySelector('[data-admin-view="attendance"]').textContent).toContain('출결·보강 관리');
  });

  it('keeps the existing operational DOM ids', () => {
    const { document } = setup();
    for (const id of ['todayOpsRefresh', 'todayOpsCounts', 'todayOpsList', 'todayOpsActionForm', 'todayOpsPlanPanel', 'todayOpsScheduleForm', 'todayOpsSessionForm', 'todayOpsDeviceForm', 'todayOpsTemplates',
      'sessionPilotRefresh', 'sessionPilotEnabled', 'sessionPilotQueue', 'sessionPilotInterventionForm', 'dailyReportWorkbench', 'dailyReportShareCreate', 'sessionPilotMetrics',
      'statPrincipalCheck', 'queueCount', 'todayFlowReview', 'todayFlowManage', 'todayFlowQuestions']) {
      expect($(document, id), id).not.toBeNull();
    }
  });

  it('centres the task home and panels at a compact 760px, one column, with 44px targets', () => {
    expect(css).toMatch(/\.admin-task-home\s*,\s*\.admin-task-panel\s*\{[^}]*max-width:\s*760px[^}]*margin-inline:\s*auto/);
    expect(css).toMatch(/\.admin-task-list\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(css).toMatch(/\.admin-task-choice\s*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/\.admin-task-back\s*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/\.admin-task-choice\s*\{[^}]*min-width:\s*0/);
    expect(css).toMatch(/\.admin-task-panel \.action-heading>button\s*\{[^}]*white-space:\s*nowrap[^}]*flex-shrink:\s*0/);
    const { document } = setup();
    for (const id of PANELS) expect($(document, id).classList.contains('admin-task-panel'), id).toBe(true);
  });

  it('describes the dashboard as a one-task-at-a-time home instead of only learning queues', () => {
    const { document } = setup();
    expect($(document, 'adminViewDescription').textContent).toBe('오늘 처리할 업무를 하나씩 선택하세요.');
  });
});
