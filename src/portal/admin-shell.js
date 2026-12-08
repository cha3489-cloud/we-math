// Admin app shell: one sidebar, one topbar and exactly one visible major panel. Every feature is a
// full-panel view inside #adminViews; choosing a menu item swaps the whole panel (no accordions under
// the clicked text). Secret clearing and async invalidation stay in admin.js's switchTab, which every
// navigation path goes through.
export const ADMIN_MOBILE_QUERY = '(max-width:1023px)';

const ADMIN_VIEWS = ['dashboard', 'today-attendance', 'today-class', 'admissions', 'consultation-schedule', 'students',
  'manage', 'attendance', 'review', 'questions', 'calendar'];
const ADMIN_VIEW_COPY = {
  dashboard: ['홈', '전체 지표', '학원 전체 운영 상태를 한 화면에서 확인합니다.'],
  'today-attendance': ['오늘', '오늘 출결', '등·하원, 결석 연락, 학부모 알림과 학습계획을 오늘 기준으로 처리합니다.'],
  'today-class': ['오늘', '오늘 수업', '수업 기록을 남기고 데일리 리포트를 작성합니다.'],
  admissions: ['학생', '입학·상담', '상담 접수부터 희망 시간표 선택, 학생·보호자·수강 등록 전환까지 처리합니다.'],
  'consultation-schedule': ['학생', '학습시간 배정', '학생 이름과 시작시간만 고르면 수업 구간이 자동으로 정해집니다.'],
  students: ['학생', '학생 명단', '학생 운영 원본과 수강·보호자 정보를 한 명씩 관리합니다.'],
  attendance: ['수업·학습', '출결·보강 대장', '예정 수업부터 결석 연락, 보강 완료까지 실제 운영 상태를 기록합니다.'],
  review: ['수업·학습', '제출 검토', '학생이 실제로 제출한 답안과 풀이를 확인하고 피드백을 확정합니다.'],
  questions: ['수업·학습', '질문', '학생이 실제로 남긴 질문과 답변 상태를 확인합니다.'],
  calendar: ['운영 정보', '학교 일정', '인근 학교의 공식 학사일정을 날짜별로 확인합니다.'],
};
const ADMIN_MANAGE_COPY = {
  action: ['수업·학습', '후속 확인', '실제 과제 상태에서 원장 확인·수정 대기·미제출 지연만 모아 봅니다.'],
  users: ['학생', '계정 관리', '실제 등록된 로그인 계정의 역할과 상태를 확인합니다. 학생 운영대장과는 분리됩니다.'],
  workflows: ['수업·학습', '과제·제출', '실제 배정과 제출 이력, 재풀이 상태를 함께 확인합니다.'],
  students: ['수업·학습', '학생별 학습상태', '실제 과제·제출·질문에서 조치가 필요한 학생만 모아 봅니다.'],
};
// Views reachable from the home without their own sidebar entry highlight their parent item.
const NAV_ALIAS = { 'manage:students': 'manage:action' };
const VIEW_PANELS = {
  dashboard: 'adminDashboard',
  'today-attendance': 'todayOpsSection',
  'today-class': 'sessionPilotSection',
  admissions: 'admissionsSection',
  'consultation-schedule': 'consultationScheduleSection',
  students: 'studentsSection',
  manage: 'manageSection',
  attendance: 'attendanceSection',
  review: 'reviewSection',
  questions: 'questionsSection',
  calendar: 'calendarSection',
};
const VIEW_SETUP_DETAILS = {
  'today-attendance': ['todayOpsSchedules', 'todayOpsSetup'],
  'today-class': ['sessionPilotSettings', 'sessionPilotMetricsPanel'],
};
const adminLaunchers = new WeakMap();

function safeView(view) {
  return ADMIN_VIEWS.includes(view) ? view : 'dashboard';
}

export function studentSearchMatches(studentName, query) {
  const normalizedQuery = typeof query === 'string' ? query.trim().toLocaleLowerCase('ko-KR') : '';
  if (!normalizedQuery) return true;
  if (typeof studentName !== 'string') return false;
  return studentName.trim().toLocaleLowerCase('ko-KR').includes(normalizedQuery);
}

export function createAdminNavigationGate() {
  let generation = 0;
  return {
    begin() {
      generation += 1;
      return generation;
    },
    isLatest(request) {
      return request === generation;
    },
    ensure(request = null) {
      return request === null ? this.begin() : request;
    },
  };
}

// Remember which control left the home so "← 전체 지표" can return focus to it. The home re-renders
// its action buttons on every refresh, so a launcher is remembered by a stable key, never by node.
function launcherKey(launcher) {
  if (typeof launcher === 'string') return launcher;
  const action = launcher?.closest?.('[data-home-action]')?.dataset.homeAction;
  if (action) return `home:${action}`;
  const view = launcher?.dataset?.adminView;
  return view ? `nav:${view}:${launcher.dataset.adminTarget || ''}` : '';
}
function findLauncher(document, key) {
  const [kind, first = '', second = ''] = String(key || '').split(':');
  if (kind === 'home') {
    return [...document.querySelectorAll('[data-home-action]')]
      .find((item) => item.dataset.homeAction === first)?.querySelector('button') || null;
  }
  if (kind !== 'nav') return null;
  // Sidebar entries first, then stable in-page links (e.g. the home's 학생별 학습상태 link).
  return [...document.querySelectorAll('#adminSidebar [data-admin-view]'), ...document.querySelectorAll('#adminViews [data-admin-view]')]
    .find((button) => button.dataset.adminView === first && (button.dataset.adminTarget || '') === second) || null;
}
export function rememberAdminLauncher(document, launcher) {
  const key = launcherKey(launcher);
  if (key) adminLaunchers.set(document, key);
}

// Today attendance has a second sub-panel (운영 설정) on the same screen instead of its own menu.
export function showTodayOpsView(document, which = 'main', { focus = false } = {}) {
  const tabs = [...document.querySelectorAll('#todayOpsViewSwitch [role=tab]')];
  for (const tab of tabs) {
    const selected = tab.getAttribute('aria-controls') === (which === 'settings' ? 'todayOpsSettingsView' : 'todayOpsMainView');
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    const panel = document.getElementById(tab.getAttribute('aria-controls'));
    if (panel) panel.hidden = !selected;
    if (selected && focus) tab.focus();
  }
}

export function activateAdminView(document, requestedView, requestedTarget = '') {
  const view = safeView(requestedView);
  const target = view === 'manage' ? (ADMIN_MANAGE_COPY[requestedTarget] ? requestedTarget : 'action') : '';

  for (const [key, id] of Object.entries(VIEW_PANELS)) {
    const element = document.getElementById(id);
    if (element) element.hidden = key !== view;
  }
  for (const id of VIEW_SETUP_DETAILS[view] || []) {
    const details = document.getElementById(id);
    if (details) details.open = false;
  }
  if (view === 'today-attendance') showTodayOpsView(document, 'main');

  const actionSection = document.getElementById('actionSection');
  const studentStatusSection = document.getElementById('studentStatusSection');
  const manageToolsHeading = document.getElementById('manageToolsHeading');
  const adminTools = document.getElementById('adminTools');
  const userListPanel = document.getElementById('userListPanel');
  const workflowHistoryPanel = document.getElementById('workflowHistoryPanel');
  if (actionSection) actionSection.hidden = view !== 'manage' || target !== 'action';
  if (studentStatusSection) studentStatusSection.hidden = view !== 'manage' || target !== 'students';
  const toolsTarget = view === 'manage' && (target === 'users' || target === 'workflows');
  if (manageToolsHeading) manageToolsHeading.hidden = !toolsTarget;
  if (adminTools) adminTools.hidden = !toolsTarget;
  if (userListPanel) {
    userListPanel.hidden = view !== 'manage' || target !== 'users';
    if (!userListPanel.hidden) userListPanel.open = true;
  }
  if (workflowHistoryPanel) {
    workflowHistoryPanel.hidden = view !== 'manage' || target !== 'workflows';
    if (!workflowHistoryPanel.hidden) workflowHistoryPanel.open = true;
  }

  const navKey = NAV_ALIAS[`${view}:${target}`] || `${view}:${target}`;
  for (const button of document.querySelectorAll('[data-admin-view]')) {
    const buttonTarget = button.dataset.adminView === 'manage' ? (button.dataset.adminTarget || 'action') : '';
    if (`${button.dataset.adminView}:${buttonTarget}` === navKey) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }

  const [group, title, description] = view === 'manage' ? ADMIN_MANAGE_COPY[target] : ADMIN_VIEW_COPY[view];
  const text = { adminCrumbGroup: group, adminCrumbTitle: title, adminViewTitle: title, adminViewDescription: description };
  for (const [id, value] of Object.entries(text)) {
    const node = document.getElementById(id);
    if (node) node.textContent = value;
  }
  const back = document.getElementById('adminViewBack');
  if (back) back.hidden = view === 'dashboard';

  return view;
}

function mobileMenuQuery(document) {
  return document.defaultView?.matchMedia?.(ADMIN_MOBILE_QUERY);
}

export function closeAdminMenu(document, { restoreFocus = true } = {}) {
  const shell = document.getElementById('adminShell');
  const sidebar = document.getElementById('adminSidebar');
  const main = document.getElementById('adminShellMain');
  const portalHeader = document.getElementById('portalHeader');
  const toggle = document.getElementById('adminMenuToggle');
  const mobile = mobileMenuQuery(document)?.matches === true;
  if (shell) shell.dataset.menuOpen = 'false';
  if (toggle) toggle.setAttribute('aria-expanded', 'false');
  if (sidebar && mobile) {
    sidebar.setAttribute('inert', '');
    sidebar.setAttribute('aria-hidden', 'true');
  } else if (sidebar) {
    sidebar.removeAttribute('inert');
    sidebar.removeAttribute('aria-hidden');
  }
  main?.removeAttribute('inert');
  portalHeader?.removeAttribute('inert');
  if (mobile && restoreFocus) toggle?.focus();
}

function openAdminMenu(document) {
  const shell = document.getElementById('adminShell');
  const sidebar = document.getElementById('adminSidebar');
  const main = document.getElementById('adminShellMain');
  const portalHeader = document.getElementById('portalHeader');
  const toggle = document.getElementById('adminMenuToggle');
  const close = document.getElementById('adminMenuClose');
  if (shell) shell.dataset.menuOpen = 'true';
  if (toggle) toggle.setAttribute('aria-expanded', 'true');
  sidebar?.removeAttribute('inert');
  sidebar?.removeAttribute('aria-hidden');
  if (mobileMenuQuery(document)?.matches === true) {
    main?.setAttribute('inert', '');
    portalHeader?.setAttribute('inert', '');
  }
  close?.focus();
}

function focusHomeLauncher(document, key) {
  const launcher = findLauncher(document, key);
  const sidebar = document.getElementById('adminSidebar');
  const reachable = launcher && launcher.isConnected && !launcher.hidden && !launcher.disabled && !launcher.closest('[inert]')
    && !(sidebar?.contains(launcher) && mobileMenuQuery(document)?.matches === true);
  const target = reachable ? launcher : document.getElementById('adminViewTitle');
  target?.focus();
  return target;
}

// Focus the remembered launcher now, and again once the home finished refreshing (the refresh
// replaces the action buttons). The second pass only runs if focus is still where we put it or
// was dropped with a detached node, so it never steals focus the operator moved elsewhere.
function restoreHomeFocus(document, navigation) {
  const key = adminLaunchers.get(document);
  adminLaunchers.delete(document);
  const placed = focusHomeLauncher(document, key);
  if (typeof navigation?.then !== 'function') return;
  navigation.then((stillCurrent) => {
    if (stillCurrent === false) return;
    const active = document.activeElement;
    const untouched = !active || active === document.body || active === placed || !active.isConnected;
    if (untouched) focusHomeLauncher(document, key);
  }, () => {});
}

// In the mobile drawer the sidebar becomes inert after a choice; move focus to the destination.
function focusDestination(document, fromSidebar) {
  if (!fromSidebar || mobileMenuQuery(document)?.matches !== true) return;
  document.getElementById('adminViewTitle')?.focus();
}

export function bindAdminShell(document, onNavigate) {
  const shell = document.getElementById('adminShell');
  const toggle = document.getElementById('adminMenuToggle');
  const close = document.getElementById('adminMenuClose');
  const media = mobileMenuQuery(document);

  closeAdminMenu(document, { restoreFocus: false });
  media?.addEventListener?.('change', (event) => {
    const active = document.activeElement;
    const focusWillHide = event.matches
      ? document.getElementById('adminSidebar')?.contains(active)
      : active === close;
    closeAdminMenu(document, { restoreFocus: false });
    if (focusWillHide) {
      if (event.matches) toggle?.focus();
      else document.querySelector('[data-admin-view][aria-current="page"]')?.focus();
    }
  });
  toggle?.addEventListener('click', () => {
    if (shell?.dataset.menuOpen === 'true') closeAdminMenu(document);
    else openAdminMenu(document);
  });
  close?.addEventListener('click', () => closeAdminMenu(document));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && shell?.dataset.menuOpen === 'true') closeAdminMenu(document);
  });

  for (const button of document.querySelectorAll('[data-admin-view]')) {
    button.addEventListener('click', () => {
      const view = safeView(button.dataset.adminView);
      if (view !== 'dashboard') rememberAdminLauncher(document, button);
      const fromSidebar = Boolean(document.getElementById('adminSidebar')?.contains(button));
      closeAdminMenu(document, { restoreFocus: false });
      onNavigate(view, button.dataset.adminTarget || '');
      focusDestination(document, fromSidebar);
    });
  }
  // Dismissing a panel is a return-to-home lifecycle: the panel (and the focused dismiss control)
  // is hidden, so focus moves to the remembered launcher after the home refresh, else the heading.
  for (const button of document.querySelectorAll('[data-admin-dismiss-view]')) {
    button.addEventListener('click', () => {
      closeAdminMenu(document, { restoreFocus: false });
      const view = safeView(button.dataset.adminDismissView || 'dashboard');
      const navigation = onNavigate(view, '');
      if (view === 'dashboard') restoreHomeFocus(document, navigation);
      else document.getElementById('adminViewTitle')?.focus();
    });
  }
  document.getElementById('adminViewBack')?.addEventListener('click', () => {
    closeAdminMenu(document, { restoreFocus: false });
    restoreHomeFocus(document, onNavigate('dashboard', ''));
  });

  const todayTabs = [...document.querySelectorAll('#todayOpsViewSwitch [role=tab]')];
  const todayView = (tab) => (tab.getAttribute('aria-controls') === 'todayOpsSettingsView' ? 'settings' : 'main');
  for (const tab of todayTabs) {
    tab.addEventListener('click', () => showTodayOpsView(document, todayView(tab)));
    tab.addEventListener('keydown', (event) => {
      if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const index = todayTabs.indexOf(tab);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? todayTabs.length - 1
        : (index + (event.key === 'ArrowRight' ? 1 : -1) + todayTabs.length) % todayTabs.length;
      showTodayOpsView(document, todayView(todayTabs[next]), { focus: true });
    });
  }
}
