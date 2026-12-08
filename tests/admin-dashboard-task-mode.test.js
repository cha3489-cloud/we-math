import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { activateAdminView, bindAdminShell } from '../src/portal/admin-shell.js';

const root = resolve(import.meta.dirname, '..');
const html = readFileSync(resolve(root, 'admin/index.html'), 'utf8');
const css = readFileSync(resolve(root, 'src/portal/portal.css'), 'utf8');

// Phase B: the former "오늘 할 일" launchers are now standalone full panels reached from the sidebar
// (오늘 출결 / 오늘 수업) or from the home action list. Navigation itself is the task exit boundary.
const TODAY_PANELS = { 'today-attendance': 'todayOpsSection', 'today-class': 'sessionPilotSection' };

function setup() {
  const dom = new JSDOM(html, { url: 'https://example.test/admin/', pretendToBeVisual: true });
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {} });
  const { document } = dom.window;
  const navigations = [];
  bindAdminShell(document, (view, target) => {
    navigations.push(view);
    activateAdminView(document, view, target);
  });
  activateAdminView(document, 'dashboard');
  return { dom, document, navigations };
}

const $ = (document, id) => document.getElementById(id);
const nav = (document, view) => document.querySelector(`#adminSidebar [data-admin-view="${view}"]`);
const visibleToday = (document) => Object.values(TODAY_PANELS).filter((id) => !$(document, id).hidden);

describe('today panels as standalone views', () => {
  it('opens the dashboard on the KPI home with no today panel visible', () => {
    const { document } = setup();
    expect($(document, 'adminDashboard').hidden).toBe(false);
    expect($(document, 'adminDashboard').querySelector('[data-admin-task]')).toBeNull();
    expect(visibleToday(document)).toEqual([]);
  });

  it('shows only the chosen today panel and hides the home', () => {
    const { document } = setup();
    nav(document, 'today-attendance').click();
    expect(visibleToday(document)).toEqual(['todayOpsSection']);
    expect($(document, 'adminDashboard').hidden).toBe(true);
    nav(document, 'today-class').click();
    expect(visibleToday(document)).toEqual(['sessionPilotSection']);
    expect($(document, 'sessionPilotAdminTitle').textContent).toBe('오늘 수업 입력');
  });

  it('routes every entry and exit through the single navigation callback', () => {
    const { document, navigations } = setup();
    nav(document, 'today-attendance').click();
    nav(document, 'attendance').click();
    nav(document, 'today-class').click();
    $(document, 'adminViewBack').click();
    expect(navigations).toEqual(['today-attendance', 'attendance', 'today-class', 'dashboard']);
    expect(visibleToday(document)).toEqual([]);
  });

  it('closes setup details whenever a today panel is entered', () => {
    const { document } = setup();
    const detailIds = ['todayOpsSchedules', 'todayOpsSetup', 'sessionPilotSettings', 'sessionPilotMetricsPanel'];
    for (const id of detailIds) $(document, id).open = true;
    nav(document, 'today-attendance').click();
    for (const id of ['todayOpsSchedules', 'todayOpsSetup']) expect($(document, id).open, id).toBe(false);
    nav(document, 'today-class').click();
    for (const id of ['sessionPilotSettings', 'sessionPilotMetricsPanel']) expect($(document, id).open, id).toBe(false);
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

  it('labels the attendance ledger separately from today attendance', () => {
    const { document } = setup();
    expect(nav(document, 'attendance').textContent).toContain('출결·보강 대장');
    expect(nav(document, 'today-attendance').textContent).toContain('오늘 출결');
  });

  it('keeps the existing operational DOM ids', () => {
    const { document } = setup();
    for (const id of ['todayOpsRefresh', 'todayOpsCounts', 'todayOpsList', 'todayOpsActionForm', 'todayOpsPlanPanel', 'todayOpsScheduleForm', 'todayOpsSessionForm', 'todayOpsDeviceForm', 'todayOpsTemplates',
      'todayOpsSecret', 'todayOpsCodeCopy', 'todayOpsLearningDeviceToken',
      'sessionPilotRefresh', 'sessionPilotEnabled', 'sessionPilotQueue', 'sessionPilotInterventionForm', 'dailyReportWorkbench', 'dailyReportShareCreate', 'sessionPilotMetrics']) {
      expect($(document, id), id).not.toBeNull();
    }
  });

  it('renders today panels as full-width cards with 44px controls', () => {
    expect(css).toMatch(/\.admin-authenticated \.admin-view-panel\{[^}]*max-width:none/);
    expect(css).toMatch(/\.view-switch \[role=tab\]\{[^}]*min-height:44px/);
    expect(css).toMatch(/\.admin-view-panel \.action-heading>button\s*\{[^}]*white-space:\s*nowrap[^}]*flex-shrink:\s*0/);
    const { document } = setup();
    for (const id of Object.values(TODAY_PANELS)) expect($(document, id).classList.contains('admin-view-panel'), id).toBe(true);
  });
});
