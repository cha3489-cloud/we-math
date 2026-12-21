// 적용 경로: src/portal/admin.js (전체 교체)
import './portal.css';
import { invokeAuthenticated, isMissingFeedbackSourceColumn, isMissingExplicitFeedbackRpc, supabase } from './client.js';
import {
  validatePin, validateLoginInput, validateAccountInput, normalizeRelation,
  waitingLabel, REVIEW_TAGS, validateProblemRef,
  validateFeedbackItems, checkItemsForStatus, composeFeedbackBody, isAutoComposedFeedback,
  authErrorMessage, adminWorkflowMeta, summarizeAdminWorkflows, summarizeStudentOperations,
  studentOperationStatusCopy, studentOperationSafeCounts, adminSummaryCountCopy,
  isActiveStudentAssignment, isActiveProfile, collectKeysetPages, createLatestRequestGate,
  reviewQueue, reconcileQueueSelection, filteredAdminListCopy, adminActionFilterCopy,
  composeMathflatAssignmentDescription, mathflatAssignmentPreview,
} from './domain.js';
import { currentUserOrNull, signIn, signOut } from '../auth.js';
import {
  acceptAnswerImages, answerImagesPreviewModel, extractPastedImageFiles,
  buildAnswerFilePath, isAnswerFilePathValid, canSubmitAnswer, answerErrorMessage,
} from './answer-attachments.js';
import { validateInternalNote } from './admin-internal-notes.js';
import { activateAdminView, bindAdminShell, createAdminNavigationGate, rememberAdminLauncher, studentSearchMatches } from './admin-shell.js';
import { bindAdminHome } from './admin-home.js';
import { createAdminHomeSnapshotRepository } from './admin-home-snapshot.js';
import { ACCOUNT_LINK_EMBED, AdminPopulationError, AdminRowContractError, collectIdKeyset, orderByCreatedAt, partitionAccountRows } from './admin-population.js';
import { assertLearningAssignments, assertQuestionRows } from './admin-learning-rows.js';
import { areAttendanceBackendErrorsMissing, attendanceNextAction, isAttendanceBackendMissing } from './attendance.js';
import { bindTodayOperations } from './kiosk-operations.js';
import { bindSessionPilotAdmin } from './session-pilot-admin.js';
import { bindAdmissionsAdmin } from './admissions-admin.js';
import { bindConsultationScheduleAdmin } from './consultation-schedule-admin.js';
import calendarData from './school-calendar-data.json';
import { bindSchoolCalendar } from './school-calendar.js';
import { bindStudentRegistry } from './student-registry.js';
import { createStudentRegistryRepository } from './student-registry-repository.js';
import { createAttendanceCodeIssuer, createAttendanceCodeReader } from './attendance-code.js';
import { bindStudent360 } from './student-360-detail.js';
import { createStudent360Repository } from './student-360-repository.js';
import { bindIndividualRecurringSchedule, createIndividualRecurringScheduleRepository } from './individual-recurring-schedule.js';

const byId = (id) => document.getElementById(id);
bindSchoolCalendar(document, calendarData);
// Attendance numbers are issued through the Edge Function and read only through the selected-student
// active-admin RPC. Neither path writes browser storage or broad list/360 payloads.
const issueAttendanceCode = createAttendanceCodeIssuer(invokeAuthenticated);
const readAttendanceCode = createAttendanceCodeReader(supabase);
// 학생 360도 통합 상세: read-only admin RPCs, opened from the registry's existing 상세 action.
const student360 = bindStudent360(document, { repository: createStudent360Repository(supabase) });
const individualRecurringSchedule = bindIndividualRecurringSchedule(document, {
  repository: createIndividualRecurringScheduleRepository(supabase),
});
const studentRegistry = bindStudentRegistry(document, undefined, {
  repository: createStudentRegistryRepository(supabase),
  issueAttendanceCode,
  readAttendanceCode,
  detailView: student360,
  scheduleView: individualRecurringSchedule,
});
const showError = (el, message) => { el.textContent = message || ''; };
let currentAdmin;

async function ensureAdmin(user) {
  const { data, error } = await supabase.from('user_roles').select('role').eq('user_id', user.id).single();
  if (error || data?.role !== 'admin') { await signOut(); throw new Error('관리자 권한이 필요합니다.'); }
}
async function callAdmin(payload) { return invokeAuthenticated('admin-users', payload); }
// Resolves true when synced. The review itself is never rolled back; the caller reports a failure
// only while it still owns the review workspace.
const NOTION_SYNC_FAILED_COPY = '검토 처리는 완료됐지만 Notion 학습기록 동기화는 실패했습니다. 나중에 다시 동기화하면 됩니다.';
async function syncReviewedSubmissionToNotion(submissionId) {
  try {
    await invokeAuthenticated('notion-learning-sync', { submissionId });
    return true;
  } catch (error) {
    console.warn('Notion 학습기록 동기화 실패:', error.message);
    return false;
  }
}
function safeName(name) { return name.replace(/[^a-zA-Z0-9._-]/g, '_'); }
async function cleanup(bucket, paths) { if (paths.length) await supabase.storage.from(bucket).remove(paths); }

// ── 탭 ──────────────────────────────────────────────────────────────────
let actionFilter = 'all';
let userSearchQuery = '';
let operationsSummary = { counts: { principal_check: 0, submitted: 0, needs_revision: 0, overdue: 0 }, actionItems: [], studentItems: [] };
const adminNavigationGate = createAdminNavigationGate();
function isCurrentAdminNavigation(navigation) {
  return navigation === null || adminNavigationGate.isLatest(navigation);
}
// 오늘 할 일 상단: 입구 출석·미처리 후속·알림 실패·보강 초안 (같은 대상 집합에서 집계)
let todayOperations = null;
let todayOperationsNavigation = null;
let todayOperationsAsOf = null;
// bucket: the exact bucket a Home action opens (missing / checkout_needed); '' keeps the last one.
function refreshTodayOperations(navigation, bucket = '', asOf = null) {
  todayOperationsNavigation = navigation;
  todayOperationsAsOf = asOf;
  if (!todayOperations) {
    todayOperations = bindTodayOperations(document, {
      client: supabase,
      readAttendanceCode,
      isCurrent: () => isCurrentAdminNavigation(todayOperationsNavigation),
      initialBucket: bucket,
      classificationNow: () => todayOperationsAsOf === null ? new Date() : new Date(todayOperationsAsOf),
      snapshotAsOf: () => todayOperationsAsOf,
    });
    return todayOperations.ready;
  }
  return todayOperations.refresh({ bucket });
}
// 수업 개입 대기열(시범 운영, 기본 꺼짐): 대시보드 탭에서만 읽고, 같은 내비게이션 게이트를 쓴다.
let sessionPilotAdmin = null;
let sessionPilotNavigation = null;
// Monotonic screen generation: unlike the mutable navigation token, this never becomes current
// again after dashboard → another tab → dashboard. Async pilot/report work captures this value.
let sessionPilotGeneration = 0;
function refreshSessionPilot(navigation) {
  sessionPilotNavigation = navigation;
  if (!sessionPilotAdmin) {
    sessionPilotAdmin = bindSessionPilotAdmin(document, {
      client: supabase,
      isCurrent: () => isCurrentAdminNavigation(sessionPilotNavigation),
      getGeneration: () => sessionPilotGeneration,
    });
  } else {
    sessionPilotAdmin.invalidate();
  }
  return sessionPilotAdmin.refresh();
}
// 입학관리: 입학관리 탭에서만 읽는다. 등록 전환 후에는 학생 관리 명단(의존 화면)도 다시 읽는다.
let admissionsAdmin = null;
let admissionsNavigation = null;
function refreshAdmissions(navigation) {
  admissionsNavigation = navigation;
  if (!admissionsAdmin) {
    admissionsAdmin = bindAdmissionsAdmin(document, {
      client: supabase,
      isCurrent: () => isCurrentAdminNavigation(admissionsNavigation),
      onCommitted: () => studentRegistry.loadRemote(),
      // Same destination as the topbar student search: the student list filtered by name.
      onOpenStudent: async (name) => {
        const loaded = await navigateTo('students');
        if (!loaded) return;
        const search = byId('studentRegistrySearch');
        search.value = name;
        byId('studentRegistryStatus').value = '';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        search.focus({ preventScroll: true });
        search.scrollIntoView({ behavior: 'smooth', block: 'center' });
      },
    });
  }
  return admissionsAdmin.refresh();
}
// 상담 후 학습시간 배정: 기존 수강·고정 시간표는 읽어 정원에 합산하지만 변경하지 않는다.
let consultationScheduleAdmin = null;
let consultationScheduleNavigation = null;
function refreshConsultationSchedule(navigation) {
  consultationScheduleNavigation = navigation;
  if (!consultationScheduleAdmin) {
    consultationScheduleAdmin = bindConsultationScheduleAdmin(document, {
      client: supabase,
      isCurrent: () => isCurrentAdminNavigation(consultationScheduleNavigation),
    });
  }
  return consultationScheduleAdmin.refresh();
}
// 홈 · 전체 지표: read-only KPIs. The canonical source is one versioned admin RPC
// (admin_home_snapshot_v1, validated fail-closed). Only when that exact RPC is not deployed yet
// does the home fall back to the legacy sources below — the admin_today_operations snapshot RPC
// (no follow-up run), the assignment/question operations summary, the exact open-question count
// and the canonical student registry state.
let adminHome = null;
let adminHomeNavigation = null;
let adminHomeAsOf = null;
const adminHomeSnapshot = createAdminHomeSnapshotRepository(supabase);
async function loadTodaySnapshotForHome() {
  const { data, error } = await supabase.rpc('admin_today_operations');
  if (error) throw error;
  return data;
}
async function loadOperationsSummaryForHome() {
  // Use this request's own result, never a default or a summary left by an older request. Rows that
  // cannot prove their contract or population are 확인 불가 (null), never zero.
  try {
    return await loadOperationsSummary();
  } catch (error) {
    if (error instanceof AdminPopulationError) return null;
    throw error;
  }
}
const readRegistrySnapshot = () => ({ mode: studentRegistry.state.mode, students: studentRegistry.state.students });
// The canonical registry is reloaded before the home computes 재원생 and 학생 현황. A load failure
// rejects (shown as 불러오지 못했습니다); a registry backend that is not applied resolves in fixture mode.
async function loadRegistryForHome() {
  await studentRegistry.loadRemote();
  return readRegistrySnapshot();
}
function refreshAdminHome(navigation) {
  adminHomeNavigation = navigation;
  if (!adminHome) {
    adminHome = bindAdminHome(document, {
      loaders: {
        canonical: () => adminHomeSnapshot.load(),
        snapshot: loadTodaySnapshotForHome, summary: loadOperationsSummaryForHome, questions: loadHomeOpenQuestionCount, registry: loadRegistryForHome,
      },
      readRegistry: readRegistrySnapshot,
      isCurrent: () => isCurrentAdminNavigation(adminHomeNavigation),
      onCanonicalReferenceTime: (value) => { adminHomeAsOf = value; },
      onNavigate: (view, target, { filter = '', launcher = null } = {}) => {
        rememberAdminLauncher(document, launcher);
        navigateTo(view, target, { filter, asOf: adminHomeAsOf });
      },
    });
  }
  return adminHome.refresh();
}
async function switchTab(tab, target = '', { bucket = '', asOf = null } = {}) {
  studentRegistry.clearSecret();
  todayOperations?.leaveTask();
  sessionPilotAdmin?.invalidate();
  const navigation = adminNavigationGate.begin();
  resetReviewWorkspace();
  leaveQuestionInbox();
  sessionPilotGeneration += 1;
  const dashboard = tab === 'dashboard';
  const todayAttendance = tab === 'today-attendance';
  const todayClass = tab === 'today-class';
  const attendance = tab === 'attendance';
  const admissions = tab === 'admissions';
  const consultationSchedule = tab === 'consultation-schedule';
  const students = tab === 'students';
  const review = tab === 'review';
  const manage = tab === 'manage';
  const questions = tab === 'questions';
  activateAdminView(document, tab, target);
  byId('noSelection').hidden = !review || Boolean(current);
  try {
    if (dashboard) await refreshAdminHome(navigation);
    if (todayAttendance) await refreshTodayOperations(navigation, bucket, asOf);
    if (todayClass) await refreshSessionPilot(navigation);
    if (attendance) await loadAttendanceOperations(navigation);
    if (admissions) await refreshAdmissions(navigation);
    if (consultationSchedule) await refreshConsultationSchedule(navigation);
    if (students) await studentRegistry.loadRemote();
    if (review) await loadQueue(navigation);
    if (manage) await Promise.all([loadUsers(), loadWorkflows(), loadOperationsSummary(asOf === null ? new Date() : new Date(asOf))]);
    if (questions) await loadQuestionInbox(navigation);
  } catch (error) {
    if (adminNavigationGate.isLatest(navigation)) throw error;
  }
  return navigation;
}
// Every navigation (sidebar, home action card, back-to-home) goes through switchTab, which clears
// attendance secrets, retires today-task intent and starts a new navigation generation before the
// single visible panel is swapped.
function navigateTo(view, target = '', { filter = '', asOf = null } = {}) {
  const followUps = view === 'manage' && (target || 'action') === 'action';
  if (followUps) actionFilter = filter || 'all';
  window.scrollTo({ top: 0, behavior: 'auto' });
  // Resolves true once the destination finished loading and is still the latest navigation.
  const bucket = view === 'today-attendance' ? filter : '';
  return switchTab(view, target, { bucket, asOf }).then((navigation) => {
    if (!adminNavigationGate.isLatest(navigation)) return false;
    if (followUps) {
      renderActionItems();
      if (filter) byId('actionSection').focus({ preventScroll: true });
    }
    return true;
  }).catch((error) => { showError(byId('adminError'), error.message); return false; });
}
bindAdminShell(document, (view, target) => navigateTo(view, target));
// Topbar student search targets the canonical student registry (학생 명단), which includes students
// without a login account and filters by name, school and course. It waits for the fresh registry
// load of this navigation and is dropped if the operator navigated elsewhere meanwhile.
byId('adminStudentSearchForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const query = byId('adminStudentSearch').value.trim();
  if (!query) return;
  const loaded = await navigateTo('students');
  if (!loaded) return;
  const search = byId('studentRegistrySearch');
  search.value = query;
  byId('studentRegistryStatus').value = '';
  search.dispatchEvent(new Event('input', { bubbles: true }));
  search.focus({ preventScroll: true });
  search.scrollIntoView({ behavior: 'smooth', block: 'center' });
});
async function switchAndScroll(tab, elementId, target = '') {
  const navigation = await switchTab(tab, target);
  if (!adminNavigationGate.isLatest(navigation)) return false;
  byId(elementId).scrollIntoView({ behavior: 'smooth', block: 'start' });
  return true;
}
byId('actionShowAll').addEventListener('click', () => { actionFilter = 'all'; renderActionItems(); });

// ── 검토 대기열 상태 ─────────────────────────────────────────────────────
let queue = [];          // [{ assignment, attempt }]
let current = null;      // 현재 검토 중 entry
let items = [];          // 작성 중 feedback_items
let selectedTag = null;
let images = [];         // 현재 제출의 file_paths
let imageIndex = 0;
let zoom = 1;
let rotation = 0;
let imageRequest = 0;
let processing = false;
// The review intent that owns the 제출 검토 workspace: the open submission plus the navigation it
// was opened (or decided) under. Note saves and decisions capture it before their first await and
// write DOM/state, refresh the queue, open the next item or re-enable buttons only while they still
// own it — never after exit/re-entry or after another submission was opened.
let reviewIntent = null;
const REVIEW_CONTROL_IDS = ['decideRevision', 'decideComplete', 'saveInternalNote'];
function ownsReview(intent) {
  return intent !== null && reviewIntent === intent && adminNavigationGate.isLatest(intent.navigation);
}
// A new workspace never inherits the in-flight disabled/processing state of a retired one.
function releaseReviewControls() {
  processing = false;
  for (const id of REVIEW_CONTROL_IDS) byId(id).disabled = false;
}
const REMOTE_PAGE_SIZE = 1000;
const queueRequestGate = createLatestRequestGate();
// student_id (the profile UUID) and the declared registry bridge decide the Home population; see
// admin-population.js. The same applies to every Home destination below.
const QUEUE_SELECT = `id,student_id,title,due_at,profiles!assignments_student_id_fkey(name,suspended_at,${ACCOUNT_LINK_EMBED}),submissions(id,attempt_no,status,body,file_paths,submitted_at)`;
const TEST_POPULATION_TAG = '가상 테스트 · 홈 집계 제외';
// Rows linked to 가상 테스트 students stay usable, but after (and apart from) the Home population.
// Either { eligible, test } or { error } when the batch cannot prove its population.
function partitionOrError(rows) {
  try {
    return partitionAccountRows(rows);
  } catch (error) {
    if (error instanceof AdminPopulationError) return { error };
    throw error;
  }
}
// Assignment batches are checked whole against the row contract (admin-learning-rows.js) before
// the active-account filter, the population split or any classification reads them.
function learningPopulation(rows, kind) {
  try {
    assertLearningAssignments(rows, kind);
  } catch (error) {
    if (error instanceof AdminPopulationError) return { error };
    throw error;
  }
  return partitionOrError(rows.filter(isActiveStudentAssignment));
}
const populationRows = (entries) => entries.map((entry) => entry.row);

async function fetchQueuePage(cursor, pageSize) {
  let query = supabase.from('assignments').select(QUEUE_SELECT).is('archived_at', null)
    .order('id').limit(pageSize);
  if (cursor !== null) query = query.gt('id', cursor);
  const { data, error } = await query;
  if (error) throw error;
  return data;
}
// Navigation exit boundary for 제출 검토: drop the selected submission, every draft input, the
// short-lived signed URLs and the viewer state synchronously, and retire in-flight signed-URL
// requests (imageRequest) so a late continuation can never republish after exit or re-entry.
function resetReviewWorkspace() {
  reviewIntent = null;
  releaseReviewControls();
  current = null;
  items = [];
  selectedTag = null;
  images = [];
  imageIndex = 0;
  zoom = 1;
  rotation = 0;
  imageRequest += 1;
  const img = byId('adminImage');
  const frame = byId('adminFrame');
  img.removeAttribute('src'); img.hidden = true; img.style.transform = '';
  frame.removeAttribute('src'); frame.hidden = true;
  byId('noImage').hidden = true;
  byId('imgIndex').textContent = '';
  byId('reviewDetail').hidden = true;
  byId('reviewHead').textContent = '';
  byId('attemptBody').textContent = '';
  for (const id of ['overallComment', 'problemRef', 'itemComment', 'internalNote']) byId(id).value = '';
  byId('redoRequired').checked = true;
  for (const id of ['reviewError', 'viewerError', 'internalNoteStatus']) showError(byId(id), '');
  byId('itemList').replaceChildren();
  byId('tagChips').replaceChildren();
  for (const row of byId('queue').querySelectorAll('.queue-row.active')) row.classList.remove('active');
}

async function loadQueue(navigation = null) {
  const request = queueRequestGate.begin();
  let population;
  try {
    population = learningPopulation(await collectIdKeyset(fetchQueuePage, REMOTE_PAGE_SIZE), 'review');
  } catch (error) {
    if (!(error instanceof AdminPopulationError)) {
      if (queueRequestGate.isLatest(request) && isCurrentAdminNavigation(navigation)) {
        resetReviewWorkspace();
        queue = [];
        byId('queue').replaceChildren();
        byId('queueEmpty').hidden = true;
        byId('noSelection').hidden = true;
        byId('queuePopulation').textContent = '';
        throw error;
      }
      return;
    }
    population = { error };
  }
  if (!queueRequestGate.isLatest(request) || !isCurrentAdminNavigation(navigation)) return;
  if (population.error) {
    // The rows or their population cannot be proven: no queue at all (and no submission left open
    // from an earlier load), never one that may include, drop or misfile rows.
    resetReviewWorkspace();
    queue = [];
    byId('queue').replaceChildren();
    byId('queueEmpty').hidden = true;
    byId('noSelection').hidden = true;
    byId('queuePopulation').textContent = population.error.message;
    return;
  }
  const homeQueue = reviewQueue(populationRows(population.eligible));
  const testQueue = reviewQueue(populationRows(population.test)).map((entry) => ({ ...entry, test: true }));
  const nextQueue = [...homeQueue, ...testQueue];
  byId('queuePopulation').textContent = testQueue.length
    ? `가상 테스트 제출 ${testQueue.length}건은 홈 집계에서 제외되어 목록 아래에 따로 표시합니다.`
    : '';
  const selected = reconcileQueueSelection(current, nextQueue);
  if (current && !selected) {
    reviewIntent = null;
    releaseReviewControls();
    current = null;
    items = [];
    selectedTag = null;
    images = [];
    imageRequest += 1;
    byId('adminImage').src = '';
    byId('adminFrame').src = '';
    byId('reviewDetail').hidden = true;
  } else {
    current = selected;
  }
  queue = nextQueue;
  byId('noSelection').hidden = byId('reviewSection').hidden || Boolean(current);
  byId('queueEmpty').hidden = Boolean(homeQueue.length);
  byId('queue').replaceChildren(...queue.map((entry, index) => queueRow(entry, index)));
}

function queueRow(entry, index) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'queue-row' + (entry.test ? ' queue-row-test' : '') + (current && current.attempt.id === entry.attempt.id ? ' active' : '');
  const student = normalizeRelation(entry.assignment.profiles)[0]?.name || '학생';
  button.replaceChildren();
  const name = document.createElement('strong'); name.textContent = student;
  const title = document.createElement('span'); title.textContent = entry.assignment.title;
  const meta = document.createElement('span'); meta.className = 'meta';
  meta.textContent = entry.attempt.attempt_no + '차 제출 · ' + waitingLabel(entry.attempt.submitted_at);
  button.append(name, title, meta);
  if (entry.test) {
    const tag = document.createElement('span'); tag.className = 'population-tag'; tag.textContent = TEST_POPULATION_TAG;
    button.append(tag);
  }
  button.addEventListener('click', () => openReview(index));
  return button;
}

async function openReview(index, navigation = null) {
  const reviewNavigation = adminNavigationGate.ensure(navigation);
  const entry = queue[index];
  if (!entry || !isCurrentAdminNavigation(reviewNavigation)) return;
  current = entry;
  reviewIntent = { navigation: reviewNavigation, submissionId: entry.attempt.id };
  releaseReviewControls();
  items = []; selectedTag = null; zoom = 1; rotation = 0; imageIndex = 0;
  images = [...(entry.attempt.file_paths || [])];
  byId('noSelection').hidden = true;
  byId('reviewDetail').hidden = false;
  showError(byId('reviewError'), ''); showError(byId('viewerError'), '');
  byId('overallComment').value = ''; byId('problemRef').value = ''; byId('itemComment').value = ''; byId('redoRequired').checked = true;
  byId('internalNote').value = ''; showError(byId('internalNoteStatus'), '');
  renderTagChips(); renderItems();

  const student = normalizeRelation(entry.assignment.profiles)[0]?.name || '학생';
  byId('reviewHead').textContent = student + ' · ' + entry.assignment.title + ' · ' + entry.attempt.attempt_no + '차 제출 · ' + waitingLabel(entry.attempt.submitted_at);
  byId('attemptBody').textContent = entry.attempt.body ? '제출 내용: ' + entry.attempt.body : '';
  await showImage(0, reviewNavigation);
  if (!isCurrentAdminNavigation(reviewNavigation)) return;
  await loadQueue(reviewNavigation); // active 표시 갱신 — navigation exit 뒤에는 게시하지 않음
  if (!isCurrentAdminNavigation(reviewNavigation)) return;

  // 검토 시작 이벤트 (실패해도 검토는 진행)
  await loadInternalNote(entry.attempt.id, reviewNavigation);
  if (!isCurrentAdminNavigation(reviewNavigation)) return;

  const { error } = await supabase.from('review_events').insert({ submission_id: entry.attempt.id, event_type: 'review_opened', actor_id: currentAdmin.id });
  if (error) console.warn('review_opened 기록 실패:', error.message);
}

async function showImage(index, navigation = null) {
  const img = byId('adminImage');
  const frame = byId('adminFrame');
  showError(byId('viewerError'), '');
  if (!images.length) { imageRequest += 1; img.hidden = true; frame.hidden = true; frame.src = ''; byId('noImage').hidden = false; byId('imgIndex').textContent = ''; return; }
  byId('noImage').hidden = true;
  imageIndex = (index + images.length) % images.length;
  const path = images[imageIndex];
  const request = ++imageRequest;
  byId('imgIndex').textContent = (imageIndex + 1) + ' / ' + images.length;
  const { data, error } = await supabase.storage.from('submission-files').createSignedUrl(path, 60);
  if (!isCurrentAdminNavigation(navigation)) return;
  if (request !== imageRequest || images[imageIndex] !== path) return;
  if (error) { showError(byId('viewerError'), '제출 파일을 불러오지 못했습니다. 다시 시도해 주세요.'); img.hidden = true; frame.hidden = true; return; }
  const pdf = /[.]pdf$/i.test(path);
  img.hidden = pdf; frame.hidden = !pdf;
  if (pdf) { frame.src = data.signedUrl; img.src = ''; }
  else { img.src = data.signedUrl; frame.src = ''; }
  applyTransform();
}
function applyTransform() {
  byId('adminImage').style.transform = 'scale(' + zoom + ') rotate(' + rotation + 'deg)';
}
byId('imgPrev').addEventListener('click', () => showImage(imageIndex - 1));
byId('imgNext').addEventListener('click', () => showImage(imageIndex + 1));
byId('zoomIn').addEventListener('click', () => { zoom = Math.min(3, zoom + 0.25); applyTransform(); });
byId('zoomOut').addEventListener('click', () => { zoom = Math.max(0.5, zoom - 0.25); applyTransform(); });
byId('rotate').addEventListener('click', () => { rotation = (rotation + 90) % 360; applyTransform(); });

// ── 확인 항목 작성 ───────────────────────────────────────────────────────
function renderTagChips() {
  const group = byId('tagChips');
  group.replaceChildren(...REVIEW_TAGS.map((tag, index) => {
    const chip = document.createElement('button');
    chip.type = 'button'; chip.className = 'chip'; chip.textContent = tag;
    chip.setAttribute('role', 'radio');
    chip.setAttribute('aria-checked', String(selectedTag === tag));
    chip.tabIndex = selectedTag ? (selectedTag === tag ? 0 : -1) : (index === 0 ? 0 : -1);
    const select = (target) => {
      selectedTag = REVIEW_TAGS[target]; renderTagChips();
      group.children[target]?.focus();
    };
    chip.addEventListener('click', () => select(index));
    chip.addEventListener('keydown', (event) => {
      let target = null;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') target = (index + 1) % REVIEW_TAGS.length;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') target = (index - 1 + REVIEW_TAGS.length) % REVIEW_TAGS.length;
      if (event.key === 'Home') target = 0;
      if (event.key === 'End') target = REVIEW_TAGS.length - 1;
      if (target !== null) { event.preventDefault(); select(target); }
    });
    return chip;
  }));
}
function renderItems() {
  byId('itemList').replaceChildren(...items.map((item, index) => {
    const li = document.createElement('li');
    const text = document.createElement('span');
    text.textContent = item.problem_ref + ' · ' + item.review_tag + (item.redo_required ? ' · 다시 풀기' : '') + (item.comment ? ' — ' + item.comment : '');
    const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'thumb-remove'; remove.setAttribute('aria-label', '항목 삭제'); remove.textContent = '✕';
    remove.addEventListener('click', () => { items.splice(index, 1); renderItems(); });
    li.append(text, remove);
    return li;
  }));
}
byId('addItem').addEventListener('click', () => {
  showError(byId('reviewError'), '');
  try {
    if (!selectedTag) throw new Error('확인 태그를 선택하세요.');
    const item = {
      problem_ref: validateProblemRef(byId('problemRef').value),
      review_tag: selectedTag,
      comment: byId('itemComment').value.trim(),
      redo_required: byId('redoRequired').checked,
    };
    items = validateFeedbackItems([...items, item]);
    byId('problemRef').value = ''; byId('itemComment').value = '';
    renderItems();
  } catch (error) { showError(byId('reviewError'), error.message); }
});


// ── 내부 메모(원장 전용) ────────────────────────────────────────────────
// review_internal_notes 는 admin-only RLS 라 학생 세션에서는 0행이 온다.
// 학생 화면(student.js)은 이 테이블도 이 RPC 도 절대 호출하지 않는다.
async function loadInternalNote(submissionId, navigation = null) {
  const { data, error } = await supabase.from('review_internal_notes')
    .select('note').eq('submission_id', submissionId).maybeSingle();
  if (!isCurrentAdminNavigation(navigation)) return;
  if (error) { console.warn('내부 메모 조회 실패:', error.message); return; }
  if (current?.attempt.id === submissionId) byId('internalNote').value = data?.note || '';
}

function isMissingInternalNotesFeature(error) {
  const message = String(error?.message || '') + ' ' + String(error?.details || '');
  return (error?.code === 'PGRST202' && message.includes('upsert_review_internal_note'))
    || (error?.code === '42P01' && message.includes('review_internal_notes'))
    || (error?.code === 'PGRST205' && message.includes('review_internal_notes'));
}

async function saveInternalNote(submissionId) {
  const note = validateInternalNote(byId('internalNote').value);
  const { error } = await supabase.rpc('upsert_review_internal_note', {
    p_submission_id: submissionId, p_note: note,
  });
  if (error) {
    if (isMissingInternalNotesFeature(error)) {
      console.warn('내부 메모 기능이 아직 DB에 적용되지 않았습니다:', error.message);
      return { note, skipped: true };
    }
    throw error;
  }
  return { note, skipped: false };
}

byId('saveInternalNote').addEventListener('click', async () => {
  // Captured before the first await: the navigation and submission this save belongs to.
  const intent = reviewIntent;
  if (!current || !intent) return;
  const owns = () => ownsReview(intent);
  const button = byId('saveInternalNote');
  button.disabled = true;
  showError(byId('internalNoteStatus'), '');
  showError(byId('reviewError'), '');
  try {
    const { note, skipped } = await saveInternalNote(intent.submissionId);
    if (!owns()) return;
    if (skipped) showError(byId('reviewError'), '운영 DB 적용 전이라 내부 메모는 아직 저장되지 않았습니다. 검토 확정은 계속 진행할 수 있습니다.');
    else showError(byId('internalNoteStatus'), note ? '메모를 저장했습니다.' : '메모를 비웠습니다.');
  } catch (error) { if (owns()) showError(byId('reviewError'), error.message); }
  finally { if (owns()) button.disabled = false; }
});

// ── 확정: 중복 클릭 방지 + 트랜잭션 RPC + 다음 대기 건으로 이동 ──────────
async function decide(status) {
  const opened = reviewIntent;
  if (processing || !current || !opened) return;
  showError(byId('reviewError'), '');
  const buttons = [byId('decideRevision'), byId('decideComplete')];
  let validItems;
  let autoComposed;
  let body;
  try {
    validItems = validateFeedbackItems(items);
    checkItemsForStatus(status, validItems);
    const overallComment = byId('overallComment').value;
    autoComposed = !String(overallComment).trim();
    body = composeFeedbackBody(validItems, overallComment);
  } catch (error) {
    showError(byId('reviewError'), error.message || '처리에 실패했습니다.');
    return;
  }
  // Captured before the first await: the decision owns the workspace under its own navigation
  // generation and the submission identity it was started for.
  const followUpNavigation = adminNavigationGate.begin();
  const decidedId = opened.submissionId;
  const decision = { navigation: followUpNavigation, submissionId: decidedId };
  reviewIntent = decision;
  const owns = () => ownsReview(decision);
  processing = true; buttons.forEach((b) => { b.disabled = true; });
  try {
    // 내부 메모를 먼저 저장한다. 확정이 검증에서 막혀도 입력한 메모는 남는다.
    await saveInternalNote(decidedId);
    let result = await supabase.rpc('review_submission_v2', {
      p_submission_id: decidedId, p_body: body, p_status: status,
      p_items: validItems, p_auto_composed: autoComposed,
    });
    if (isMissingExplicitFeedbackRpc(result.error)) {
      result = await supabase.rpc('review_submission_v2', {
        p_submission_id: decidedId, p_body: body, p_status: status,
        p_items: validItems,
      });
    }
    if (result.error) throw result.error;
    // The server-side chain may finish after exit; only the owning workspace sees its outcome.
    const synced = await syncReviewedSubmissionToNotion(decidedId);
    if (!owns()) return;
    if (!synced) showError(byId('adminError'), NOTION_SYNC_FAILED_COPY);
    if (current?.attempt.id === decidedId) {
      current = null;
      byId('reviewDetail').hidden = true;
    }
    try {
      await Promise.all([loadQueue(followUpNavigation), loadOperationsSummary()]);
      if (!owns()) return;
      if (!current) {
        const next = queue.findIndex((entry) => entry.attempt.id !== decidedId);
        if (next >= 0) await openReview(next, followUpNavigation);
        else byId('noSelection').hidden = false;
      }
    } catch (error) {
      if (!owns()) return;
      console.warn('검토 처리 후 새로고침 실패:', error.message);
      showError(byId('adminError'), '처리는 완료됐지만 화면 새로고침에 실패했습니다. 페이지를 새로고침해 주세요.');
    }
  } catch (error) {
    if (!owns()) return;
    // 이미 다른 곳에서 검토됐다면 대기열을 새로고침해 중복 검토를 방지
    if (String(error.message || '').includes('not reviewable')) {
      showError(byId('reviewError'), '이미 처리된 제출입니다. 대기열을 새로고침했습니다.');
      current = null; byId('reviewDetail').hidden = true; await loadQueue(followUpNavigation);
    } else {
      showError(byId('reviewError'), error.message || '처리에 실패했습니다.');
    }
  } finally {
    // Only the decision that still owns the workspace releases it; openReview/exit release their own.
    if (owns()) releaseReviewControls();
  }
}
byId('decideRevision').addEventListener('click', () => decide('needs_revision'));
byId('decideComplete').addEventListener('click', () => decide('completed'));

// ── 학생 질문 (사진 제출과 별개, questions 테이블) ────────────────────────
// 상태 변경은 answer_question / close_question RPC 로만 한다. 직접 UPDATE 는
// questions 에 update 권한 자체가 없어 서버가 거부한다(문서 22/23).
// student_id 로 profiles 를 두 번 참조하는 FK(student_id, answered_by)가 있어
// 어느 쪽인지 명시해야 한다. assignment_id 는 questions 에서 하나뿐이라 그대로 둔다.
const QUESTIONS_SELECT = `id,student_id,category,body,created_at,answer_body,answered_at,answer_file_paths,profiles!questions_student_id_fkey(name,${ACCOUNT_LINK_EMBED}),assignments(title)`;
// 미답변(open) 목록은 Home 미답변 질문 수와 정확히 같은 모집단 전체다. 고유 id keyset 으로 끝까지
// 읽고(건수 제한·offset 없음) 오래된 순(created_at, 같은 시각이면 id 순)으로 보여준다.
// 답변 완료(answered) 목록은 어떤 집계의 목적지도 아닌 최근 이력이라 최근 100건만 보여준다.
const ANSWERED_HISTORY_LIMIT = 100;
const questionsRequestGate = createLatestRequestGate();
// Authority of the inbox: the admin navigation it belongs to, and an epoch that every load start and
// every exit bumps. A card (and its answer/close controls) acts only within the epoch it was rendered
// in, while that load is the published one ('ready').
let questionsNavigation = null;
let questionInboxEpoch = 0;
let questionInboxState = 'idle'; // idle | loading | ready | error | invalid
let questionInbox = [];
// The student filter: identity is the profile UUID; the name is display copy only.
let questionStudentFilter = '';
let questionStudentProfileId = '';
let questionTestIds = new Set();
let questionPopulationCopy = '';
let questionStatusFilter = 'open';
let questionProcessingId = null;
const questionErrors = new Map();
const questionDrafts = new Map();
const questionAnswerFiles = new Map(); // questionId -> [{ file, url }]
const QUESTION_EMPTY_COPY = {
  open: { title: '답변을 기다리는 질문이 없습니다.', body: '학생이 새 질문을 남기면 여기에 표시됩니다.' },
  answered: { title: '답변 완료된 질문이 없습니다.', body: '답변을 보낸 질문은 여기에 표시됩니다.' },
};
const QUESTIONS_LOADING_COPY = '질문 목록을 불러오는 중입니다.';

function clearAnswerAttachments(questionId) {
  const list = questionAnswerFiles.get(questionId) || [];
  for (const entry of list) if (entry.url) URL.revokeObjectURL(entry.url);
  questionAnswerFiles.delete(questionId);
}

function questionStudentName(entry) {
  return normalizeRelation(entry.profiles)[0]?.name || '학생';
}
function questionAssignmentTitle(entry) {
  return normalizeRelation(entry.assignments)[0]?.title || '';
}
function fetchOpenQuestionsPage(profileId) {
  return async (cursor, pageSize) => {
    let query = supabase.from('questions').select(QUESTIONS_SELECT).eq('status', 'open');
    if (profileId) query = query.eq('student_id', profileId);
    query = query.order('id').limit(pageSize);
    if (cursor !== null) query = query.gt('id', cursor);
    const { data, error } = await query;
    if (error) throw error;
    return data;
  };
}
// The open-question population shared by the inbox and the legacy Home count: every open row
// (complete keyset scan), the row contract, and the declared account bridge split, oldest first.
// Fetch errors propagate unchanged; unprovable rows throw AdminPopulationError.
async function loadOpenQuestionPopulation(profileId = '') {
  const rows = assertQuestionRows(await collectIdKeyset(fetchOpenQuestionsPage(profileId), REMOTE_PAGE_SIZE), 'inbox');
  const { eligible, test } = partitionAccountRows(orderByCreatedAt(rows, 'asc'));
  return { eligible: populationRows(eligible), test: populationRows(test) };
}
async function loadAnsweredQuestionHistory(profileId) {
  let query = supabase.from('questions').select(QUESTIONS_SELECT).eq('status', 'answered');
  if (profileId) query = query.eq('student_id', profileId);
  const { data, error } = await query
    .order('created_at', { ascending: false }).order('id', { ascending: false })
    .limit(ANSWERED_HISTORY_LIMIT);
  if (error) throw error;
  if (!Array.isArray(data) || data.length > ANSWERED_HISTORY_LIMIT) throw new AdminRowContractError('answered page');
  const { eligible, test } = partitionAccountRows(orderByCreatedAt(assertQuestionRows(data, 'inbox'), 'desc'));
  return { eligible: populationRows(eligible), test: populationRows(test) };
}
// Legacy Home 미답변 질문 (only while admin_home_snapshot_v1 is not deployed): exactly the inbox's
// open population, counted. Rows that cannot prove it are 확인 불가 (null); permission, network and
// SQL errors propagate and show 불러오지 못했습니다. Never a head count, never zero by default.
async function loadHomeOpenQuestionCount() {
  try {
    return (await loadOpenQuestionPopulation()).eligible.length;
  } catch (error) {
    if (error instanceof AdminPopulationError) return null;
    throw error;
  }
}
const questionCardIsLive = (epoch) => epoch === questionInboxEpoch && questionInboxState === 'ready';
// Synchronously retire the published cards and their controls (load start, failure, exit).
function retireQuestionInbox(state, copy = '') {
  questionInboxEpoch += 1;
  questionInboxState = state;
  questionInbox = [];
  questionTestIds = new Set();
  questionPopulationCopy = copy;
}
// Navigation exit: retire the inbox, its in-flight loads and any in-flight mutation's authority.
function leaveQuestionInbox() {
  questionsRequestGate.begin();
  questionProcessingId = null;
  retireQuestionInbox('idle');
  showError(byId('questionsError'), '');
  renderQuestionInbox();
}

async function loadQuestionInbox(navigation = questionsNavigation) {
  questionsNavigation = navigation;
  const request = questionsRequestGate.begin();
  const owns = () => questionsRequestGate.isLatest(request) && navigation !== null && adminNavigationGate.isLatest(navigation);
  const status = questionStatusFilter;
  const profileId = questionStudentProfileId;
  retireQuestionInbox('loading', QUESTIONS_LOADING_COPY);
  showError(byId('questionsError'), '');
  renderQuestionInbox();
  let result;
  try {
    result = status === 'answered' ? await loadAnsweredQuestionHistory(profileId) : await loadOpenQuestionPopulation(profileId);
  } catch (error) {
    if (!owns()) return;
    if (error instanceof AdminPopulationError) {
      retireQuestionInbox('invalid', error.message);
    } else {
      retireQuestionInbox('error');
      showError(byId('questionsError'), error?.message || '질문 목록을 불러오지 못했습니다.');
    }
    renderQuestionInbox();
    return;
  }
  if (!owns()) return;
  questionInboxState = 'ready';
  questionInbox = [...result.eligible, ...result.test];
  questionTestIds = new Set(result.test.map((entry) => entry.id));
  questionPopulationCopy = result.test.length ? `가상 테스트 질문 ${result.test.length}건은 홈 집계에서 제외되어 목록 아래에 따로 표시합니다.` : '';
  renderQuestionInbox();
}

function openQuestionCard(entry, epoch) {
  const card = document.createElement('article');
  card.className = 'card';

  const heading = document.createElement('h3');
  heading.textContent = questionStudentName(entry) + ' · ' + entry.category;
  card.append(heading);

  const assignmentTitle = questionAssignmentTitle(entry);
  if (assignmentTitle) {
    const titleEl = document.createElement('p');
    titleEl.className = 'workflow-title';
    titleEl.textContent = assignmentTitle;
    card.append(titleEl);
  }

  const metaLine = document.createElement('p');
  metaLine.className = 'meta';
  metaLine.textContent = new Date(entry.created_at).toLocaleString('ko-KR');
  card.append(metaLine);

  const body = document.createElement('p');
  body.textContent = entry.body;
  card.append(body);

  const answerLabel = document.createElement('label');
  answerLabel.append('답변');
  const answerInput = document.createElement('textarea');
  answerInput.maxLength = 4000;
  answerInput.placeholder = '학생에게 보여줄 답변을 적어주세요.';
  answerInput.value = questionDrafts.get(entry.id) || '';
  answerLabel.append(answerInput);
  card.append(answerLabel);

  const busy = Boolean(questionProcessingId);

  // ── 답변 이미지 첨부 ─────────────────────────────────────────────────
  // student.js 의 제출 파일 미리보기와 같은 마크업·클래스(.thumbs/.thumb/.thumb-remove)를
  // 그대로 쓴다. 새 CSS 를 추가하지 않기 위해서다.
  const attachmentsBlock = document.createElement('div');
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = 'image/jpeg,image/png,image/webp';
  fileInput.multiple = true;
  fileInput.hidden = true;
  const pickButton = document.createElement('button');
  pickButton.type = 'button';
  pickButton.className = 'secondary small';
  const thumbs = document.createElement('div');
  thumbs.className = 'thumbs';
  const attachmentError = document.createElement('p');
  attachmentError.className = 'error';
  attachmentError.setAttribute('role', 'alert');

  const renderAttachments = () => {
    const selected = questionAnswerFiles.get(entry.id) || [];
    const model = answerImagesPreviewModel(selected);
    pickButton.textContent = model.pickLabel;
    pickButton.disabled = busy || !model.canAddMore;
    thumbs.replaceChildren(...model.items.map((item) => {
      const figure = document.createElement('figure');
      figure.className = 'thumb';
      const img = document.createElement('img');
      img.src = item.url;
      img.alt = item.label;
      figure.append(img);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'thumb-remove';
      remove.setAttribute('aria-label', item.label + ' 빼기');
      remove.textContent = '✕';
      remove.disabled = busy;
      remove.addEventListener('click', () => {
        const list = questionAnswerFiles.get(entry.id) || [];
        const target = list[item.index];
        if (target?.url) URL.revokeObjectURL(target.url);
        questionAnswerFiles.set(entry.id, list.filter((_, i) => i !== item.index));
        renderAttachments();
      });
      figure.append(remove);
      return figure;
    }));
  };
  renderAttachments();

  // 파일 선택과 붙여넣기(Ctrl+V) 둘 다 이 함수 하나로 첨부한다 — 매번
  // questionAnswerFiles 에서 현재 개수를 다시 읽으므로, 파일 선택 몇 장 +
  // 붙여넣기 몇 장을 섞어도 acceptAnswerImages 가 합쳐서 최대 3장으로 막는다.
  const addAnswerFiles = (files) => {
    const current = questionAnswerFiles.get(entry.id) || [];
    const { accepted, rejected } = acceptAnswerImages(current.length, files);
    if (accepted.length) {
      questionAnswerFiles.set(entry.id, [
        ...current,
        ...accepted.map((file) => ({ file, url: URL.createObjectURL(file) })),
      ]);
    }
    attachmentError.textContent = rejected.length ? rejected[0].message : '';
    renderAttachments();
  };

  pickButton.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    const chosen = [...fileInput.files];
    fileInput.value = '';
    addAnswerFiles(chosen);
  });

  const attachmentGuide = document.createElement('p');
  attachmentGuide.className = 'meta';
  attachmentGuide.textContent = '답변 칸에서 캡처 후 붙여넣기(Ctrl+V)로도 첨부할 수 있어요.';

  // 캡처 이미지를 답변 textarea 에 바로 붙여넣을 수 있게 한다. 클립보드에
  // 이미지가 없으면(순수 텍스트 붙여넣기 등) 아무것도 하지 않고 기존
  // textarea 기본 동작(텍스트 삽입)에 그대로 맡긴다 — 이미지가 있을 때만
  // preventDefault 해서 이미지 텍스트 표현이 답변 칸에 섞여 들어가지 않게 한다.
  answerInput.addEventListener('paste', (event) => {
    const pastedImages = extractPastedImageFiles(event.clipboardData?.items);
    if (!pastedImages.length) return;
    event.preventDefault();
    addAnswerFiles(pastedImages);
  });

  attachmentsBlock.append(fileInput, pickButton, attachmentGuide, thumbs, attachmentError);
  card.append(attachmentsBlock);

  const errorEl = document.createElement('p');
  errorEl.className = 'error';
  errorEl.setAttribute('role', 'alert');
  errorEl.textContent = questionErrors.get(entry.id) || '';
  card.append(errorEl);

  const actions = document.createElement('div');
  actions.className = 'decide';
  const closeButton = document.createElement('button');
  closeButton.type = 'button'; closeButton.className = 'secondary'; closeButton.textContent = '닫기';
  closeButton.disabled = busy;
  closeButton.addEventListener('click', () => closeQuestionEntry(entry.id, epoch));
  const answerButton = document.createElement('button');
  answerButton.type = 'button'; answerButton.textContent = '답변 보내기';
  // 답변 본문은 항상 필수다(첨부만으로는 답변할 수 없다). 입력할 때마다 다시 본다.
  answerButton.disabled = busy || !canSubmitAnswer(answerInput.value);
  answerInput.addEventListener('input', () => {
    questionDrafts.set(entry.id, answerInput.value);
    answerButton.disabled = Boolean(questionProcessingId) || !canSubmitAnswer(answerInput.value);
  });
  answerButton.addEventListener('click', () => answerQuestion(entry.id, answerInput.value, questionAnswerFiles.get(entry.id) || [], epoch));
  actions.append(closeButton, answerButton);
  card.append(actions);

  return card;
}

function answeredQuestionCard(entry) {
  const card = document.createElement('article');
  card.className = 'card';

  const heading = document.createElement('h3');
  heading.textContent = questionStudentName(entry) + ' · ' + entry.category;
  card.append(heading);

  const assignmentTitle = questionAssignmentTitle(entry);
  if (assignmentTitle) {
    const titleEl = document.createElement('p');
    titleEl.className = 'workflow-title';
    titleEl.textContent = assignmentTitle;
    card.append(titleEl);
  }

  const metaLine = document.createElement('p');
  metaLine.className = 'meta';
  metaLine.textContent = '질문 ' + new Date(entry.created_at).toLocaleString('ko-KR')
    + (entry.answered_at ? ' · 답변 ' + new Date(entry.answered_at).toLocaleString('ko-KR') : '');
  card.append(metaLine);

  const body = document.createElement('p');
  body.textContent = entry.body;
  card.append(body);

  const answerTitle = document.createElement('p');
  answerTitle.className = 'workflow-title';
  answerTitle.textContent = '답변';
  card.append(answerTitle);

  const answer = document.createElement('p');
  answer.textContent = entry.answer_body || '답변 내용 없음';
  card.append(answer);

  const fileCount = Math.min(3, Array.isArray(entry.answer_file_paths) ? entry.answer_file_paths.length : 0);
  const attachments = document.createElement('p');
  attachments.className = 'meta';
  attachments.textContent = fileCount ? '첨부 이미지 ' + fileCount + '장' : '첨부 이미지 없음';
  card.append(attachments);

  return card;
}

function renderQuestionInbox() {
  const copy = filteredAdminListCopy('questions', questionStudentFilter);
  byId('questionsSection').classList.toggle('question-section-filtered', Boolean(questionStudentFilter));
  byId('questionFilterStatus').textContent = copy.status;
  byId('questionFilterClear').textContent = copy.resetLabel;
  byId('questionFilterClear').setAttribute('aria-label', copy.resetAriaLabel);
  byId('questionFilterClear').hidden = copy.clearHidden;
  const emptyCopy = QUESTION_EMPTY_COPY[questionStatusFilter] || QUESTION_EMPTY_COPY.open;
  byId('questionShowOpen').setAttribute('aria-pressed', String(questionStatusFilter === 'open'));
  byId('questionShowAnswered').setAttribute('aria-pressed', String(questionStatusFilter === 'answered'));
  byId('questionsEmpty').querySelector('h3').textContent = questionStudentFilter ? copy.emptyTitle : emptyCopy.title;
  byId('questionsEmpty').querySelector('p').textContent = questionStudentFilter ? copy.emptyBody : emptyCopy.body;
  // Empty only when the published Home population is provably empty; loading, a failed or an
  // unprovable load shows its own state, never 'no questions'.
  byId('questionsEmpty').hidden = questionInboxState !== 'ready' || questionInbox.some((entry) => !questionTestIds.has(entry.id));
  byId('questionsPopulation').textContent = questionPopulationCopy;
  const cardFactory = questionStatusFilter === 'answered' ? answeredQuestionCard : openQuestionCard;
  const epoch = questionInboxEpoch;
  byId('questionsList').replaceChildren(...questionInbox.map((entry) => {
    const card = cardFactory(entry, epoch);
    card.dataset.questionId = entry.id;
    if (questionTestIds.has(entry.id)) {
      card.classList.add('question-test');
      const tag = document.createElement('span'); tag.className = 'population-tag'; tag.textContent = TEST_POPULATION_TAG;
      card.prepend(tag);
    }
    return card;
  }));
}
function setQuestionStudentFilter(profileId, studentName = '') {
  questionStudentProfileId = profileId || '';
  questionStudentFilter = questionStudentProfileId ? (studentName || '학생') : '';
  questionStatusFilter = 'open';
  switchAndScroll('questions', 'questionsList')
    .catch((error) => showError(byId('adminError'), error.message));
}
byId('questionFilterClear').addEventListener('click', () => setQuestionStudentFilter(''));
function setQuestionStatusFilter(status) {
  questionStatusFilter = status === 'answered' ? 'answered' : 'open';
  loadQuestionInbox(questionsNavigation).catch((error) => showError(byId('questionsError'), error.message));
}
byId('questionShowOpen').addEventListener('click', () => setQuestionStatusFilter('open'));
byId('questionShowAnswered').addEventListener('click', () => setQuestionStatusFilter('answered'));

// A question mutation acts only from a live card (its epoch is the published load) and writes
// state, reloads or renders only while the navigation it started under is still current.
async function answerQuestion(questionId, answerBody, attachments = [], epoch = questionInboxEpoch) {
  if (questionProcessingId || !questionCardIsLive(epoch)) return;
  const navigation = questionsNavigation;
  const owns = () => navigation !== null && adminNavigationGate.isLatest(navigation);
  const clean = String(answerBody ?? '').trim();
  // 답변 본문은 항상 필수다. 첨부 이미지가 있어도 이 검사를 건너뛰지 않는다
  // (questions_answer_files_answered_check 가 서버에서도 같은 규칙을 강제한다).
  if (!clean) { questionErrors.set(questionId, '답변 내용을 입력하세요.'); renderQuestionInbox(); return; }
  questionErrors.delete(questionId);
  questionProcessingId = questionId;
  renderQuestionInbox();

  const uploaded = [];
  try {
    for (const attachment of attachments) {
      // 경로 만들기 전에 질문 id 형식부터 확인한다. buildAnswerFilePath 가 던지면
      // 아래 catch 로 빠져 업로드를 하나도 하지 않는다.
      const path = buildAnswerFilePath(questionId, attachment.file.name, crypto.randomUUID());
      // 서버 정규식과 같은 조건을 한 번 더 확인한다. 어긋나면 업로드 자체를 하지 않는다.
      if (!isAnswerFilePathValid(path, questionId)) throw new Error('invalid answer file');
      const { error } = await supabase.storage.from('answer-files')
        .upload(path, attachment.file, { contentType: attachment.file.type });
      if (error) throw error;
      uploaded.push(path);
    }

    // 기존 2인자 호출과 같은 모양을 유지하되, 파일이 없을 때도 빈 배열을 명시해서 보낸다.
    // RPC 의 세 번째 인자는 기본값이 '{}' 라 생략해도 동작하지만, 값을 명시하는 편이
    // "이번 호출이 무엇을 보냈는지"를 코드에서 바로 알 수 있어 더 낫다.
    const { error } = await supabase.rpc('answer_question', {
      p_question_id: questionId,
      p_answer_body: clean,
      p_file_paths: uploaded,
    });
    if (error) throw error;

    questionDrafts.delete(questionId);
    clearAnswerAttachments(questionId);
    if (!owns()) return;
    questionProcessingId = null;
    await loadQuestionInbox(navigation); // status 가 open 이 아니게 되어 목록에서 빠진다
  } catch (error) {
    console.error(error);
    // DB 호출이 실패했으면 방금 올린 파일만 정리한다. 이전에 이미 답변된 첨부는 건드리지 않는다.
    let message = answerErrorMessage(error);
    if (uploaded.length) {
      const { error: cleanupError } = await supabase.storage.from('answer-files').remove(uploaded);
      if (cleanupError) {
        console.error('정리하지 못한 답변 이미지:', uploaded, cleanupError);
        message += ' 첨부 이미지 일부가 남아있을 수 있어요. 화면을 새로고침한 뒤 다시 시도해 주세요.';
      }
    }
    // 답변 본문과 첨부 선택은 지우지 않는다 — 실패해도 다시 입력할 필요가 없게 한다.
    questionErrors.set(questionId, message);
    if (!owns()) return;
    questionProcessingId = null;
    renderQuestionInbox();
  }
}

async function closeQuestionEntry(questionId, epoch = questionInboxEpoch) {
  if (questionProcessingId || !questionCardIsLive(epoch)) return;
  const navigation = questionsNavigation;
  const owns = () => navigation !== null && adminNavigationGate.isLatest(navigation);
  questionErrors.delete(questionId);
  questionProcessingId = questionId;
  renderQuestionInbox();
  try {
    const { error } = await supabase.rpc('close_question', { p_question_id: questionId });
    if (error) throw error;
    questionDrafts.delete(questionId);
    clearAnswerAttachments(questionId);
    if (!owns()) return;
    questionProcessingId = null;
    await loadQuestionInbox(navigation);
  } catch (error) {
    questionErrors.set(questionId, error.message || '질문 닫기에 실패했습니다.');
    if (!owns()) return;
    questionProcessingId = null;
    renderQuestionInbox();
  }
}

// ── 출결·보강 운영 ────────────────────────────────────────────────────────
const attendanceRequestGate = createLatestRequestGate();
let activeAttendanceNavigation = null;
const ATTENDANCE_SELECT = 'id,student_id,scheduled_at,status,checked_in_at,checked_out_at,absence_reason,guardian_contact_status,guardian_contacted_at,note,students!attendance_records_student_id_fkey(name,status),makeup_plans(id,status,scheduled_at,completed_at,method,note)';
const MAKEUP_SELECT = 'id,attendance_id,status,scheduled_at,completed_at,method,note,attendance_records!inner(id,student_id,scheduled_at,status,students!attendance_records_student_id_fkey(name,status))';
const attendanceStatusCopy = { scheduled: '예정', present: '출석', late: '지각', absent: '결석', excused: '사유 결석' };
const makeupStatusCopy = { planned: '예정', completed: '완료', cancelled: '취소' };
const makeupMethodCopy = { in_person: '대면 보강', video: '영상 보강', assignment: '과제 대체' };
let attendanceRows = [];
let makeupRows = [];

function dayKey(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}
function attendanceProfile(row) { return normalizeRelation(row?.students)[0]; }
function makeupAttendanceRecord(plan) { return normalizeRelation(plan?.attendance_records)[0]; }
function attendanceStudentName(row) { return attendanceProfile(row)?.name || '학생'; }
function attendanceDateText(value) { return new Date(value).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
function setAttendanceBackendAvailable(available) {
  byId('attendanceBackendNotice').hidden = available;
  setAttendanceInteractionEnabled(available);
  if (!available) {
    byId('attendanceList').replaceChildren();
    byId('makeupList').replaceChildren();
    byId('attendanceEmpty').hidden = true;
    byId('makeupEmpty').hidden = true;
  }
}
function setAttendanceInteractionEnabled(enabled) {
  for (const control of document.querySelectorAll('#attendanceRecordForm input, #attendanceRecordForm select, #attendanceRecordForm textarea, #attendanceRecordForm button, #makeupPlanForm input, #makeupPlanForm select, #makeupPlanForm textarea, #makeupPlanForm button')) {
    control.disabled = !enabled;
  }
}
function attendanceOption(row) {
  const option = document.createElement('option');
  option.value = row.id;
  option.textContent = attendanceStudentName(row) + ' · ' + attendanceDateText(row.scheduled_at);
  return option;
}
function renderAttendanceStudentOptions(rows) {
  const students = normalizeRelation(rows).filter((student) => ['active', 'returning'].includes(student.status));
  byId('attendanceStudent').replaceChildren(...students.map((student) => {
    const option = document.createElement('option');
    option.value = student.id;
    option.textContent = student.name;
    return option;
  }));
}
function renderMakeupAttendanceOptions() {
  const eligible = attendanceRows.filter((row) => {
    if (!['absent', 'excused'].includes(row.status)) return false;
    if (row.guardian_contact_status !== 'contacted') return false;
    const plans = normalizeRelation(row.makeup_plans);
    return !plans.some((plan) => plan.status === 'planned' || plan.status === 'completed');
  });
  const select = byId('makeupAttendance');
  select.replaceChildren(...eligible.map(attendanceOption));
  byId('makeupSubmit').disabled = eligible.length === 0;
}
async function refreshAttendanceAfterCommit(message, output, navigation) {
  if (!isCurrentAdminNavigation(navigation)) return;
  try {
    await loadAttendanceOperations(navigation);
    if (isCurrentAdminNavigation(navigation)) output.textContent = message;
  } catch (error) {
    if (!isCurrentAdminNavigation(navigation)) return;
    console.warn('출결·보강 처리 후 새로고침 실패:', error.message);
    output.textContent = message + ' 화면 새로고침에는 실패했습니다. 페이지를 새로고침해 주세요.';
  }
}
async function updateAttendanceRecord(recordId, expectedStatus, expectedContactStatus, patch, message, button, navigation) {
  if (!recordId || button?.disabled || !isCurrentAdminNavigation(navigation)) return;
  if (button) button.disabled = true;
  showError(byId('attendanceError'), '');
  let committed = false;
  try {
    let query = supabase.from('attendance_records').update(patch).eq('id', recordId).eq('status', expectedStatus);
    if (expectedContactStatus === null) query = query.is('guardian_contact_status', expectedContactStatus);
    else if (typeof expectedContactStatus === 'string') query = query.eq('guardian_contact_status', expectedContactStatus);
    const { data, error } = await query.select('id').single();
    if (error) throw error;
    if (!data?.id) throw new Error('수정된 출결 기록을 확인하지 못했습니다.');
    committed = true;
    await refreshAttendanceAfterCommit(message, byId('attendanceResult'), navigation);
  } catch (error) {
    if (isCurrentAdminNavigation(navigation)) {
      showError(byId('attendanceError'), committed ? '처리는 완료됐지만 화면 새로고침에 실패했습니다.' : error.message);
    }
  } finally {
    if (isCurrentAdminNavigation(navigation) && button && document.contains(button)) button.disabled = false;
  }
}
function attendanceActionButton(label, handler) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary small';
  button.textContent = label;
  button.addEventListener('click', () => handler(button));
  return button;
}
function renderAttendanceOperations(navigation) {
  const today = dayKey(new Date());
  const actionableRows = attendanceRows.filter((row) => {
    const nextAction = attendanceNextAction(row);
    return dayKey(row.scheduled_at) === today || ['check_in', 'guardian_contact', 'makeup_plan'].includes(nextAction);
  });
  const cards = actionableRows.map((row) => {
    const card = document.createElement('article'); card.className = 'card attendance-card attendance-' + row.status;
    const heading = document.createElement('h3'); heading.textContent = attendanceStudentName(row);
    const badge = document.createElement('span'); badge.className = 'attendance-status status-' + row.status; badge.textContent = attendanceStatusCopy[row.status] || row.status;
    const when = document.createElement('p'); when.className = 'meta'; when.textContent = attendanceDateText(row.scheduled_at);
    card.append(heading, badge, when);
    if (row.absence_reason) { const reason = document.createElement('p'); reason.textContent = '사유: ' + row.absence_reason; card.append(reason); }
    if (row.guardian_contact_status) {
      const contact = document.createElement('p');
      contact.className = 'meta';
      contact.textContent = '학부모 연락: ' + (row.guardian_contact_status === 'contacted' ? '완료' : '연락 안 됨 · 재연락 필요');
      card.append(contact);
    }
    if (row.note) { const note = document.createElement('p'); note.className = 'attendance-private-note'; note.textContent = '원장 메모: ' + row.note; card.append(note); }
    const actions = document.createElement('div'); actions.className = 'attendance-actions';
    if (row.status === 'scheduled') {
      actions.append(
        attendanceActionButton('출석', (button) => updateAttendanceRecord(row.id, row.status, undefined, { status: 'present', checked_in_at: new Date().toISOString(), checked_out_at: null }, '출석으로 기록했습니다.', button, navigation)),
        attendanceActionButton('지각', (button) => updateAttendanceRecord(row.id, row.status, undefined, { status: 'late', checked_in_at: new Date().toISOString(), checked_out_at: null }, '지각으로 기록했습니다.', button, navigation)),
        attendanceActionButton('결석', (button) => updateAttendanceRecord(row.id, row.status, undefined, { status: 'absent', checked_in_at: null, checked_out_at: null }, '결석으로 기록했습니다.', button, navigation)),
        attendanceActionButton('사유 결석', (button) => updateAttendanceRecord(row.id, row.status, undefined, { status: 'excused', checked_in_at: null, checked_out_at: null }, '사유 결석으로 기록했습니다.', button, navigation)),
      );
    }
    const nextAction = attendanceNextAction(row);
    if (nextAction === 'guardian_contact') {
      actions.append(attendanceActionButton(row.guardian_contact_status === 'unreachable' ? '재연락 완료' : '학부모 연락 완료', (button) => updateAttendanceRecord(row.id, row.status, row.guardian_contact_status ?? null, {
          guardian_contact_status: 'contacted', guardian_contacted_at: new Date().toISOString(),
        }, '학부모 연락 완료를 기록했습니다.', button, navigation)));
      if (!row.guardian_contact_status) actions.append(attendanceActionButton('학부모 연락 안 됨', (button) => updateAttendanceRecord(row.id, row.status, null, {
          guardian_contact_status: 'unreachable', guardian_contacted_at: new Date().toISOString(),
        }, '연락 안 됨을 기록했습니다. 재연락 대상을 확인해 주세요.', button, navigation)));
    } else if (nextAction === 'makeup_plan') {
      actions.append(attendanceActionButton('보강 계획 입력', () => {
        byId('makeupAttendance').value = row.id;
        byId('makeupScheduledAt').focus();
        byId('makeupPlanForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
      }));
    }
    if (actions.childElementCount) card.append(actions);
    return card;
  });
  byId('attendanceList').replaceChildren(...cards);
  byId('attendanceEmpty').hidden = cards.length !== 0;
  renderMakeupAttendanceOptions();
}
async function updateMakeupPlan(planId, expectedStatus, patch, message, button, navigation) {
  if (!planId || button?.disabled || !isCurrentAdminNavigation(navigation)) return;
  if (button) button.disabled = true;
  showError(byId('attendanceError'), '');
  let committed = false;
  try {
    const { data, error } = await supabase.from('makeup_plans').update(patch).eq('id', planId).eq('status', expectedStatus).select('id').single();
    if (error) throw error;
    if (!data?.id) throw new Error('수정된 보강 계획을 확인하지 못했습니다.');
    committed = true;
    await refreshAttendanceAfterCommit(message, byId('makeupResult'), navigation);
  } catch (error) {
    if (isCurrentAdminNavigation(navigation)) {
      showError(byId('attendanceError'), committed ? '처리는 완료됐지만 화면 새로고침에 실패했습니다.' : error.message);
    }
  } finally {
    if (isCurrentAdminNavigation(navigation) && button && document.contains(button)) button.disabled = false;
  }
}
function renderMakeupOperations(navigation) {
  const cards = makeupRows.map((plan) => {
    const attendance = makeupAttendanceRecord(plan);
    const card = document.createElement('article'); card.className = 'card attendance-card makeup-' + plan.status;
    const heading = document.createElement('h3'); heading.textContent = attendanceStudentName(attendance);
    const badge = document.createElement('span'); badge.className = 'attendance-status status-' + plan.status; badge.textContent = makeupStatusCopy[plan.status] || plan.status;
    const when = document.createElement('p'); when.className = 'meta'; when.textContent = attendanceDateText(plan.scheduled_at) + ' · ' + (makeupMethodCopy[plan.method] || plan.method);
    card.append(heading, badge, when);
    if (plan.note) { const note = document.createElement('p'); note.className = 'attendance-private-note'; note.textContent = '원장 메모: ' + plan.note; card.append(note); }
    if (plan.status === 'planned') {
      const actions = document.createElement('div'); actions.className = 'attendance-actions';
      actions.append(
        attendanceActionButton('보강 완료', (button) => updateMakeupPlan(plan.id, plan.status, { status: 'completed', completed_at: new Date().toISOString() }, '보강 완료를 기록했습니다.', button, navigation)),
        attendanceActionButton('계획 취소', (button) => updateMakeupPlan(plan.id, plan.status, { status: 'cancelled', completed_at: null }, '보강 계획을 취소했습니다.', button, navigation)),
      );
      card.append(actions);
    }
    return card;
  });
  byId('makeupList').replaceChildren(...cards);
  byId('makeupEmpty').hidden = cards.length !== 0;
}
async function settleAttendanceLoad(promise) {
  try { return { data: await promise, error: null }; }
  catch (error) { return { data: null, error }; }
}
function fetchAttendanceOperationsPage(rangeStart) {
  return async (cursor, pageSize) => {
    let query = supabase.from('attendance_records').select(ATTENDANCE_SELECT)
      .gte('scheduled_at', rangeStart.toISOString())
      .order('id').limit(pageSize);
    if (cursor !== null) query = query.gt('id', cursor);
    const { data, error } = await query;
    if (error) throw error;
    return data;
  };
}
function fetchHistoricalAttendanceFollowupPage(rangeStart) {
  return async (cursor, pageSize) => {
    let query = supabase.from('attendance_records').select(ATTENDANCE_SELECT)
      .lt('scheduled_at', rangeStart.toISOString())
      .in('status', ['scheduled', 'absent', 'excused'])
      .order('id').limit(pageSize);
    if (cursor !== null) query = query.gt('id', cursor);
    const { data, error } = await query;
    if (error) throw error;
    return data;
  };
}
async function fetchMakeupOperationsPage(cursor, pageSize) {
  let query = supabase.from('makeup_plans').select(MAKEUP_SELECT).order('id').limit(pageSize);
  if (cursor !== null) query = query.gt('id', cursor);
  const { data, error } = await query;
  if (error) throw error;
  return data;
}
async function loadAttendanceOperations(navigation = null) {
  const request = attendanceRequestGate.begin();
  activeAttendanceNavigation = null;
  attendanceRows = []; makeupRows = [];
  byId('attendanceList').replaceChildren();
  byId('makeupList').replaceChildren();
  byId('attendanceStudent').replaceChildren();
  byId('makeupAttendance').replaceChildren();
  setAttendanceInteractionEnabled(false);
  const now = new Date();
  const rangeStart = new Date(now); rangeStart.setDate(rangeStart.getDate() - 60); rangeStart.setHours(0, 0, 0, 0);
  const results = await Promise.all([
    supabase.from('students').select('id,name,status').order('name'),
    settleAttendanceLoad(collectKeysetPages(fetchAttendanceOperationsPage(rangeStart), REMOTE_PAGE_SIZE)),
    settleAttendanceLoad(collectKeysetPages(fetchHistoricalAttendanceFollowupPage(rangeStart), REMOTE_PAGE_SIZE)),
    settleAttendanceLoad(collectKeysetPages(fetchMakeupOperationsPage, REMOTE_PAGE_SIZE)),
  ]);
  if (!attendanceRequestGate.isLatest(request) || !isCurrentAdminNavigation(navigation)) return;
  activeAttendanceNavigation = navigation;
  const [studentsResult, recentAttendanceResult, historicalAttendanceResult, makeupResult] = results;
  if (studentsResult.error) throw studentsResult.error;
  const backendResults = [recentAttendanceResult, historicalAttendanceResult, makeupResult];
  const backendErrors = backendResults.map((result) => result.error).filter(Boolean);
  if (backendErrors.length) {
    if (!areAttendanceBackendErrorsMissing(backendErrors)) {
      throw backendErrors.find((error) => !isAttendanceBackendMissing(error)) || backendErrors[0];
    }
    attendanceRows = []; makeupRows = [];
    renderAttendanceStudentOptions(studentsResult.data);
    setAttendanceBackendAvailable(false);
    return;
  }
  const attendanceById = new Map([
    ...normalizeRelation(recentAttendanceResult.data),
    ...normalizeRelation(historicalAttendanceResult.data),
  ].map((row) => [row.id, row]));
  attendanceRows = [...attendanceById.values()].sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at));
  makeupRows = normalizeRelation(makeupResult.data).sort((a, b) => new Date(b.scheduled_at) - new Date(a.scheduled_at));
  renderAttendanceStudentOptions(studentsResult.data);
  setAttendanceBackendAvailable(true);
  renderAttendanceOperations(navigation);
  renderMakeupOperations(navigation);
}

byId('attendanceRecordForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const navigation = activeAttendanceNavigation;
  if (!isCurrentAdminNavigation(navigation)) return;
  const form = event.currentTarget; const button = byId('attendanceSubmit'); const output = byId('attendanceResult');
  const data = new FormData(form); const status = String(data.get('status') || 'scheduled');
  const scheduled = new Date(String(data.get('scheduled_at') || ''));
  if (!['scheduled', 'present', 'late', 'absent', 'excused'].includes(status) || Number.isNaN(scheduled.getTime())) { output.textContent = '학생·예정 일시·상태를 확인하세요.'; return; }
  button.disabled = true; output.textContent = ''; showError(byId('attendanceError'), '');
  let committed = false;
  try {
    const checkedIn = ['present', 'late'].includes(status) ? new Date().toISOString() : null;
    const { error } = await supabase.from('attendance_records').insert({
      student_id: data.get('student_id'), scheduled_at: scheduled.toISOString(), status,
      checked_in_at: checkedIn, checked_out_at: null,
      absence_reason: ['absent', 'excused'].includes(status)
        ? (String(data.get('absence_reason') || '').trim() || null)
        : null,
      note: String(data.get('note') || '').trim(), created_by: currentAdmin.id, updated_by: currentAdmin.id,
    });
    if (error) throw error;
    committed = true;
    if (!isCurrentAdminNavigation(navigation)) return;
    form.reset();
    await refreshAttendanceAfterCommit('수업 기록을 저장했습니다.', output, navigation);
  } catch (error) {
    if (isCurrentAdminNavigation(navigation)) {
      output.textContent = committed ? '수업 기록은 저장됐지만 화면 새로고침에 실패했습니다.' : error.message;
    }
  } finally {
    if (isCurrentAdminNavigation(navigation)) button.disabled = false;
  }
});

byId('makeupPlanForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const navigation = activeAttendanceNavigation;
  if (!isCurrentAdminNavigation(navigation)) return;
  const form = event.currentTarget; const button = byId('makeupSubmit'); const output = byId('makeupResult');
  const data = new FormData(form); const attendanceId = String(data.get('attendance_id') || '');
  const scheduled = new Date(String(data.get('scheduled_at') || ''));
  const method = String(data.get('method') || '');
  if (!attendanceId || Number.isNaN(scheduled.getTime()) || !['in_person', 'video', 'assignment'].includes(method)) { output.textContent = '결석 기록·보강 예정·방식을 확인하세요.'; return; }
  button.disabled = true; output.textContent = ''; showError(byId('attendanceError'), '');
  let committed = false;
  try {
    const existing = makeupRows.find((plan) => plan.attendance_id === attendanceId);
    const payload = { status: 'planned', scheduled_at: scheduled.toISOString(), completed_at: null, method, note: String(data.get('note') || '').trim() };
    const result = existing
      ? await supabase.from('makeup_plans').update(payload).eq('id', existing.id).eq('status', existing.status).select('id').single()
      : await supabase.from('makeup_plans').insert({ ...payload, attendance_id: attendanceId, created_by: currentAdmin.id, updated_by: currentAdmin.id }).select('id').single();
    if (result.error) throw result.error;
    if (!result.data?.id) throw new Error('저장된 보강 계획을 확인하지 못했습니다.');
    committed = true;
    if (!isCurrentAdminNavigation(navigation)) return;
    form.reset();
    await refreshAttendanceAfterCommit('보강 계획을 저장했습니다.', output, navigation);
  } catch (error) {
    if (isCurrentAdminNavigation(navigation)) {
      output.textContent = committed ? '보강 계획은 저장됐지만 화면 새로고침에 실패했습니다.' : error.message;
    }
  } finally {
    if (isCurrentAdminNavigation(navigation)) button.disabled = false;
  }
});

// ── 계정·과제 관리 (기존 동작 유지, 관계 정규화 적용) ─────────────────────
async function refreshAfterUserAction(action) {
  if (action === 'suspend' || action === 'reactivate') {
    await Promise.all([loadUsers(), loadQueue(), loadWorkflows(), loadOperationsSummary()]);
    return;
  }
  await loadUsers();
}
const usersRequestGate = createLatestRequestGate();
async function loadUsers() {
  const request = usersRequestGate.begin();
  let profilesResult;
  let rolesResult;
  try {
    [profilesResult, rolesResult] = await Promise.all([
      supabase.from('profiles').select('id,name,phone,suspended_at').order('name'),
      supabase.from('user_roles').select('user_id,role'),
    ]);
  } catch (error) {
    if (usersRequestGate.isLatest(request)) throw error;
    return;
  }
  if (!usersRequestGate.isLatest(request)) return;
  if (profilesResult.error) throw profilesResult.error;
  if (rolesResult.error) throw rolesResult.error;
  const roles = new Map(normalizeRelation(rolesResult.data).map((row) => [row.user_id, row.role]));
  const students = normalizeRelation(profilesResult.data)
    .filter((user) => roles.get(user.id) === 'student' && isActiveProfile(user));
  byId('assignmentStudent').replaceChildren(...students.map((student) => {
    const option = document.createElement('option'); option.value = student.id; option.textContent = student.name; return option;
  }));
  const cards = normalizeRelation(profilesResult.data).map((user) => {
    const role = roles.get(user.id) ?? '역할 없음';
    const roleKey = String(role || 'none').replace(/[^a-z0-9_-]/gi, '_');
    const card = document.createElement('article'); card.className = 'card admin-user-card user-role-' + roleKey;
    card.dataset.studentName = typeof user.name === 'string' ? user.name : '';
    card.dataset.userRole = role;
    const name = document.createElement('h3'); name.textContent = user.name;
    const badgeLine = document.createElement('p');
    badgeLine.className = 'user-badge-line';
    const roleBadge = document.createElement('span');
    roleBadge.className = 'account-status user-role-badge role-' + roleKey;
    roleBadge.textContent = role === 'student' ? '학생' : role === 'admin' ? '관리자' : role;
    const statusBadge = document.createElement('span');
    statusBadge.className = 'account-status ' + (user.suspended_at ? 'status-suspended' : 'status-open');
    statusBadge.textContent = user.suspended_at ? '정지' : '활성';
    badgeLine.append(roleBadge, statusBadge);
    const meta = document.createElement('p'); meta.className = 'meta'; meta.textContent = user.phone; card.append(name, badgeLine, meta);
    const actions = [[user.suspended_at ? 'reactivate' : 'suspend', user.suspended_at ? '재활성화' : '정지']];
    if (role === 'student') actions.unshift(['reset', 'PIN 재설정']);
    for (const [action, label] of actions) {
      const button = document.createElement('button'); button.type = 'button'; button.textContent = label;
      button.addEventListener('click', async () => {
        if (action === 'reset' && !confirm(user.name + ' 학생 PIN을 123456으로 초기화할까요? 학생은 로그인 후 새 PIN을 설정해야 합니다.')) return;
        button.disabled = true;
        try {
          await callAdmin({ action, userId: user.id });
          try {
            await refreshAfterUserAction(action);
          } catch (error) {
            console.warn('계정 작업 후 새로고침 실패:', error.message);
            showError(byId('adminError'), '계정 작업은 완료됐지만 화면 새로고침에 실패했습니다. 페이지를 새로고침해 주세요.');
          }
        } catch (error) { showError(byId('adminError'), error.message); }
        finally { button.disabled = false; }
      });
      card.append(button);
    }
    return card;
  });
  byId('users').replaceChildren(...cards);
  applyUserSearch();
}

function applyUserSearch() {
  const cards = Array.from(byId('users').querySelectorAll('.admin-user-card'));
  let visible = 0;
  for (const card of cards) {
    const matches = !userSearchQuery || (card.dataset.userRole === 'student' && studentSearchMatches(card.dataset.studentName, userSearchQuery));
    card.hidden = !matches;
    if (matches) visible += 1;
  }
  byId('userListSummaryCount').textContent = userSearchQuery
    ? `“${userSearchQuery}” 검색 결과 ${visible}명`
    : (cards.length ? '사용자 ' + cards.length + '명' : '사용자 없음');
}

async function download(bucket, path) {
  const { data, error } = await supabase.storage.from(bucket).createSignedUrl(path, 60);
  if (error) throw error;
  location.assign(data.signedUrl);
}

function assignmentProfile(item) {
  return normalizeRelation(item.profiles)[0];
}
function assignmentStudent(item) {
  return assignmentProfile(item)?.name || '학생';
}
function dueText(item) {
  return item.due_at ? '마감 ' + new Date(item.due_at).toLocaleString('ko-KR') : '마감 없음';
}
async function refreshAfterArchive() {
  await Promise.allSettled([loadWorkflows(), typeof loadOperationsSummary === 'function' ? loadOperationsSummary() : null]);
}
byId('workflowArchiveBulk').addEventListener('click', async () => {
  const before = byId('workflowArchiveBefore').value;
  const out = byId('workflowArchiveStatus');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(before)) { out.textContent = '기준 날짜를 선택해 주세요.'; return; }
  if (!window.confirm(before + ' 이전에 마감된 미제출 과제를 모두 종료할까요? 제출 기록이 있는 과제는 종료되지 않습니다.')) return;
  const button = byId('workflowArchiveBulk'); button.disabled = true;
  try {
    const { data, error } = await supabase.rpc('admin_archive_unsubmitted_before', { p_before: before });
    if (error) throw error;
    out.textContent = data + '건을 종료했습니다.';
    await refreshAfterArchive();
  } catch (error) { out.textContent = '종료하지 못했습니다: ' + error.message; } finally { button.disabled = false; }
});
function workflowCard(item) {
  const meta = adminWorkflowMeta(item);
  const card = document.createElement('article');
  card.className = 'card workflow-card workflow-' + meta.status;
  const heading = document.createElement('h3'); heading.textContent = assignmentStudent(item);
  const status = document.createElement('span'); status.className = 'workflow-status status-' + meta.status; status.textContent = meta.label;
  const title = document.createElement('p'); title.className = 'workflow-title'; title.textContent = item.title;
  const metaLine = document.createElement('p'); metaLine.className = 'meta'; metaLine.textContent = dueText(item);
  card.append(heading, status);
  if (assignmentProfile(item)?.suspended_at) {
    const accountStatus = document.createElement('span');
    accountStatus.className = 'account-status status-suspended';
    accountStatus.textContent = '정지 계정';
    card.append(accountStatus);
  }
  card.append(title, metaLine);
  const archive = document.createElement('button');
  archive.type = 'button'; archive.className = 'secondary small';
  archive.textContent = item.archived_at ? '종료 취소(되살리기)' : '과제 종료';
  archive.addEventListener('click', async () => {
    archive.disabled = true;
    try {
      const { error } = await supabase.rpc('admin_set_assignments_archived', { p_ids: [item.id], p_archived: !item.archived_at });
      if (error) throw error;
      await refreshAfterArchive();
    } catch (error) { showError(byId('adminError'), error.message); archive.disabled = false; }
  });
  if (item.archived_at) {
    const closed = document.createElement('span'); closed.className = 'account-status status-suspended'; closed.textContent = '종료됨(학생에게 안 보임)';
    card.append(closed);
  }
  card.append(archive);
  if (item.description) { const description = document.createElement('p'); description.textContent = item.description; card.append(description); }

  const attempts = normalizeRelation(item.submissions).sort((a, b) => b.attempt_no - a.attempt_no);
  if (!attempts.length) { const empty = document.createElement('p'); empty.textContent = '아직 제출하지 않았습니다.'; card.append(empty); }
  for (const attempt of attempts) {
    const details = document.createElement('details'); details.className = 'attempt attempt-history';
    const summary = document.createElement('summary');
    summary.textContent = attempt.attempt_no + '차 제출 · ' + ({ submitted: '검토 대기', needs_revision: '수정 필요', completed: '완료' }[attempt.status] || attempt.status);
    details.append(summary);
    if (attempt.body) { const body = document.createElement('p'); body.textContent = attempt.body; details.append(body); }
    for (const path of attempt.file_paths || []) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'secondary small'; button.textContent = '제출 파일 열기';
      button.addEventListener('click', async () => { button.disabled = true; try { await download('submission-files', path); } catch (error) { showError(byId('adminError'), error.message); button.disabled = false; } });
      details.append(button);
    }
    for (const internal of normalizeRelation(attempt.review_internal_notes)) {
      if (!internal?.note) continue;
      const box = document.createElement('p'); box.className = 'internal-note-history';
      box.textContent = '원장 내부 메모: ' + internal.note;
      details.append(box);
    }
    for (const note of normalizeRelation(attempt.feedback)) {
      const structured = normalizeRelation(note.feedback_items);
      for (const item of structured) {
        const text = document.createElement('p'); text.className = 'feedback';
        text.textContent = item.problem_ref + ' · ' + item.review_tag + (item.redo_required ? ' · 다시 풀기' : '') + (item.comment ? ' — ' + item.comment : '');
        details.append(text);
      }
      const autoComposed = isAutoComposedFeedback(note, structured);
      if (note.body && !autoComposed) { const text = document.createElement('p'); text.className = 'feedback'; text.textContent = '총평: ' + note.body; details.append(text); }
    }
    if (attempt.status === 'submitted') { const pending = document.createElement('p'); pending.className = 'meta'; pending.textContent = '과제 검토 탭에서 처리할 수 있습니다.'; details.append(pending); }
    card.append(details);
  }
  return card;
}

const OPERATIONS_SUMMARY_SELECT = `id,student_id,title,due_at,profiles!assignments_student_id_fkey(name,suspended_at,${ACCOUNT_LINK_EMBED}),submissions(attempt_no,status,submitted_at,reviewed_at)`;
const QUESTION_SUMMARY_SELECT = `id,student_id,profiles!questions_student_id_fkey(name,suspended_at,${ACCOUNT_LINK_EMBED})`;
const operationsSummaryRequestGate = createLatestRequestGate();
async function fetchOperationsSummaryPage(cursor, pageSize) {
  let query = supabase.from('assignments').select(OPERATIONS_SUMMARY_SELECT).is('archived_at', null)
    .order('id').limit(pageSize);
  if (cursor !== null) query = query.gt('id', cursor);
  const { data, error } = await query;
  if (error) throw error;
  return data;
}
async function fetchQuestionSummaryPage(cursor, pageSize) {
  let query = supabase.from('questions')
    .select(QUESTION_SUMMARY_SELECT)
    .eq('status', 'open')
    .order('id').limit(pageSize);
  if (cursor !== null) query = query.gt('id', cursor);
  const { data, error } = await query;
  if (error) throw error;
  return data;
}
async function fetchQuestionSummary() {
  const rows = assertQuestionRows(await collectIdKeyset(fetchQuestionSummaryPage, REMOTE_PAGE_SIZE), 'summary');
  return rows.filter((question) => isActiveProfile(normalizeRelation(question.profiles)[0]));
}
async function loadOperationsSummary(referenceNow = new Date()) {
  const request = operationsSummaryRequestGate.begin();
  let assignmentPopulation;
  let questionPopulation;
  try {
    const [assignments, questions] = await Promise.all([
      collectIdKeyset(fetchOperationsSummaryPage, REMOTE_PAGE_SIZE),
      fetchQuestionSummary(),
    ]);
    // The Home population: active accounts not linked to a 가상 테스트 student, by profile UUID,
    // from rows that satisfy the row contract.
    assignmentPopulation = learningPopulation(assignments, 'summary');
    questionPopulation = partitionOrError(questions);
  } catch (error) {
    if (!(error instanceof AdminPopulationError)) {
      if (operationsSummaryRequestGate.isLatest(request)) {
        operationsSummary = { counts: { principal_check: 0, submitted: 0, needs_revision: 0, overdue: 0 }, actionItems: [], studentItems: [], unavailable: error?.message || '운영 현황을 확인할 수 없습니다.' };
        renderActionItems();
        renderStudentStatusItems();
        throw error;
      }
      return;
    }
    assignmentPopulation = { error };
  }
  const error = assignmentPopulation.error || questionPopulation?.error;
  if (error) {
    if (!operationsSummaryRequestGate.isLatest(request)) throw error;
    // Never leave an older list (or an empty "nothing to do") standing for unprovable rows.
    operationsSummary = { counts: { principal_check: 0, submitted: 0, needs_revision: 0, overdue: 0 }, actionItems: [], studentItems: [], unavailable: error.message };
    renderActionItems();
    renderStudentStatusItems();
    throw error;
  }
  const activeAssignments = populationRows(assignmentPopulation.eligible);
  const nextSummary = summarizeAdminWorkflows(activeAssignments, referenceNow);
  nextSummary.studentItems = summarizeStudentOperations(activeAssignments, referenceNow, populationRows(questionPopulation.eligible));
  const testActions = summarizeAdminWorkflows(populationRows(assignmentPopulation.test), referenceNow).actionItems.length;
  const testQuestions = questionPopulation.test.length;
  nextSummary.populationNote = testActions || testQuestions
    ? `가상 테스트 계정의 후속 확인 ${testActions}건·질문 ${testQuestions}건은 홈 집계와 같이 제외했습니다.`
    : '';
  // The caller always gets this request's own summary; only the latest one is published.
  if (!operationsSummaryRequestGate.isLatest(request)) return nextSummary;
  operationsSummary = nextSummary;
  renderActionItems();
  renderStudentStatusItems();
  return nextSummary;
}
function actionCard(entry) {
  const { assignment, status: state, label } = entry;
  const card = document.createElement('article');
  card.className = 'card workflow-card workflow-' + state;
  const heading = document.createElement('h3'); heading.textContent = assignmentStudent(assignment);
  const status = document.createElement('span'); status.className = 'workflow-status status-' + state; status.textContent = label;
  const title = document.createElement('p'); title.className = 'workflow-title'; title.textContent = assignment.title;
  const metaLine = document.createElement('p'); metaLine.className = 'meta'; metaLine.textContent = dueText(assignment);
  card.append(heading, status, title, metaLine);
  if (entry.reason) {
    const reason = document.createElement('p');
    reason.className = 'action-reason';
    reason.textContent = '사유: ' + entry.reason;
    card.append(reason);
  }
  if (entry.nextAction) {
    const next = document.createElement('p');
    next.className = 'action-next';
    next.textContent = '다음 조치: ' + entry.nextAction;
    card.append(next);
  }
  const actions = document.createElement('div');
  actions.className = 'action-card-actions';
  const showHistory = document.createElement('button');
  showHistory.type = 'button';
  showHistory.className = 'secondary small';
  showHistory.textContent = '이 학생 기록 보기';
  showHistory.setAttribute('aria-label', assignmentStudent(assignment) + ' 학생 ' + assignment.title + ' 기록 보기');
  showHistory.addEventListener('click', () => setWorkflowStudentFilter(assignment.student_id, assignmentStudent(assignment)));
  actions.append(showHistory);
  card.append(actions);
  return card;
}
function renderActionItems() {
  const rows = operationsSummary.actionItems.filter((entry) => actionFilter === 'all' || entry.status === actionFilter);
  const copy = adminActionFilterCopy(actionFilter);
  const unavailable = operationsSummary.unavailable || '';
  byId('actionFilterStatus').textContent = copy.status;
  byId('actionSection').classList.toggle('action-section-filtered', actionFilter !== 'all');
  byId('actionShowAll').textContent = copy.resetLabel;
  byId('actionShowAll').setAttribute('aria-label', copy.resetAriaLabel);
  byId('actionShowAll').hidden = copy.clearHidden;
  byId('actionSummaryCount').textContent = unavailable ? '확인 불가' : adminSummaryCountCopy('actions', rows);
  byId('actionPopulation').textContent = unavailable || operationsSummary.populationNote || '';
  byId('actionEmpty').querySelector('h3').textContent = copy.emptyTitle;
  byId('actionEmpty').querySelector('p').textContent = copy.emptyBody;
  byId('actionEmpty').hidden = Boolean(rows.length) || Boolean(unavailable);
  byId('actionItems').replaceChildren(...rows.map(actionCard));
}
// Student actions identify the student by profile UUID; two students may share a display name.
async function openStudentReview(profileId) {
  // Entering review already reloads the queue under this navigation.
  const navigation = await switchTab('review');
  if (!adminNavigationGate.isLatest(navigation)) return;
  const index = queue.findIndex((entry) => !entry.test && entry.assignment.student_id === profileId);
  if (index >= 0) await openReview(index, navigation);
  if (!adminNavigationGate.isLatest(navigation)) return;
  byId('queue').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function openStudentQuestions(profileId, studentName) {
  setQuestionStudentFilter(profileId, studentName);
}
function studentStatusCard(entry) {
  const copy = studentOperationStatusCopy(entry);
  const actionCounts = studentOperationSafeCounts(entry);
  const safeCopyString = (value, fallback) => typeof value === 'string' && value.trim() ? value.trim() : fallback;
  const safeStudentName = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : '학생';
  const safeLabel = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : '상태 확인 필요';
  const safeNextAction = typeof entry.nextAction === 'string' && entry.nextAction.trim() ? entry.nextAction.trim() : '담당자가 상태를 확인하세요.';
  const card = document.createElement('article');
  const statusKey = String(entry.status || 'open').replace(/[^a-z0-9_-]/gi, '_');
  card.className = 'card student-status-card student-status-' + statusKey;
  const heading = document.createElement('h3'); heading.textContent = safeStudentName;
  const label = document.createElement('span'); label.className = 'workflow-status status-' + statusKey; label.textContent = safeLabel;
  const counts = document.createElement('p'); counts.className = 'meta';
  counts.textContent = safeCopyString(copy.summary, '처리할 항목 0건');
  const itemList = document.createElement('ul');
  itemList.className = 'student-status-items-list';
  const visibleItems = Array.isArray(entry.visibleItems) ? entry.visibleItems : [];
  const hiddenItemCount = Number.isInteger(entry.hiddenItemCount) && entry.hiddenItemCount > 0 ? entry.hiddenItemCount : 0;
  itemList.replaceChildren(...visibleItems.map((text) => {
    const item = document.createElement('li');
    item.textContent = typeof text === 'string' && text.trim() ? text.trim() : '상태 세부 항목 확인 필요';
    return item;
  }));
  if (hiddenItemCount) {
    const hidden = document.createElement('li');
    hidden.className = 'student-status-more';
    hidden.textContent = '외 ' + hiddenItemCount + '건은 이 학생 기록에서 확인';
    itemList.append(hidden);
  }
  const next = document.createElement('p'); next.className = 'action-next'; next.textContent = '다음 조치: ' + safeNextAction;
  const actions = document.createElement('div');
  actions.className = 'student-status-actions';
  const showHistory = document.createElement('button');
  showHistory.type = 'button';
  showHistory.className = 'secondary small';
  showHistory.textContent = safeCopyString(copy.historyLabel, '과제 이력 보기');
  showHistory.setAttribute('aria-label', safeStudentName + ' 학생 과제 이력 보기');
  showHistory.addEventListener('click', () => setWorkflowStudentFilter(entry.profileId, safeStudentName));
  const showReview = document.createElement('button');
  showReview.type = 'button';
  showReview.className = 'secondary small';
  showReview.textContent = safeCopyString(copy.reviewLabel, '검토 대기 열기');
  showReview.setAttribute('aria-label', safeStudentName + ' 학생 검토 대기 ' + actionCounts.submitted + '건 열기');
  showReview.hidden = !actionCounts.submitted;
  showReview.addEventListener('click', () => openStudentReview(entry.profileId).catch((error) => showError(byId('adminError'), error.message)));
  const showQuestions = document.createElement('button');
  showQuestions.type = 'button';
  showQuestions.className = 'secondary small';
  showQuestions.textContent = safeCopyString(copy.questionsLabel, '질문 보기');
  showQuestions.setAttribute('aria-label', safeStudentName + ' 학생 질문 ' + actionCounts.questions + '건 보기');
  showQuestions.hidden = !actionCounts.questions;
  showQuestions.addEventListener('click', () => openStudentQuestions(entry.profileId, safeStudentName));
  actions.append(showHistory, showReview, showQuestions);
  card.append(heading, label, counts, itemList, next, actions);
  return card;
}
function renderStudentStatusItems() {
  const rows = operationsSummary.studentItems || [];
  const unavailable = operationsSummary.unavailable || '';
  byId('studentStatusSummaryCount').textContent = unavailable ? '확인 불가' : adminSummaryCountCopy('students', rows);
  byId('studentStatusPopulation').textContent = unavailable || operationsSummary.populationNote || '';
  byId('studentStatusEmpty').hidden = Boolean(rows.length) || Boolean(unavailable);
  byId('studentStatusItems').replaceChildren(...rows.map(studentStatusCard));
}
// History filter: identity is the profile UUID; the name is display copy only.
function setWorkflowStudentFilter(profileId, studentName = '') {
  const navigation = adminNavigationGate.begin();
  workflowStudentProfileId = profileId || '';
  workflowStudentFilter = workflowStudentProfileId ? (studentName || '학생') : '';
  workflowPage = 0;
  const copy = filteredAdminListCopy('workflows', workflowStudentFilter);
  byId('workflowFilterStatus').textContent = copy.status;
  byId('workflowFilterClear').textContent = copy.resetLabel;
  byId('workflowFilterClear').setAttribute('aria-label', copy.resetAriaLabel);
  byId('workflowFilterClear').hidden = copy.clearHidden;
  loadWorkflows()
    .then(() => {
      if (!adminNavigationGate.isLatest(navigation)) return;
      byId('workflows').scrollIntoView({ behavior: 'smooth', block: 'start' });
    })
    .catch((error) => {
      if (adminNavigationGate.isLatest(navigation)) showError(byId('adminError'), error.message);
    });
}
byId('workflowFilterClear').addEventListener('click', () => setWorkflowStudentFilter(''));

const WORKFLOW_PAGE_SIZE = 50;
const WORKFLOW_SELECT = 'id,student_id,title,description,due_at,archived_at,profiles!assignments_student_id_fkey(name,suspended_at),submissions(id,attempt_no,status,body,file_paths,submitted_at,review_internal_notes(note,updated_at),feedback(body,auto_composed,created_at,feedback_items(problem_ref,review_tag,comment,redo_required)))';
const LEGACY_FEEDBACK_SELECT = 'id,student_id,title,description,due_at,archived_at,profiles!assignments_student_id_fkey(name,suspended_at),submissions(id,attempt_no,status,body,file_paths,submitted_at,feedback(body,created_at,feedback_items(problem_ref,review_tag,comment,redo_required)))';
let workflowPage = 0;
let workflowStudentFilter = '';
let workflowStudentProfileId = '';
const workflowsRequestGate = createLatestRequestGate();

function workflowQuery(select, from, to) {
  let query = supabase.from('assignments').select(select, { count: 'exact' });
  if (workflowStudentProfileId) query = filterWorkflowsByStudent(query, workflowStudentProfileId);
  return query.order('created_at', { ascending: false }).range(from, to);
}
function filterWorkflowsByStudent(query, profileId) {
  return query.eq('student_id', profileId);
}
async function loadWorkflows() {
  const request = workflowsRequestGate.begin();
  const page = workflowPage;
  byId('workflowPrev').disabled = true;
  byId('workflowNext').disabled = true;
  const from = page * WORKFLOW_PAGE_SIZE;
  const to = from + WORKFLOW_PAGE_SIZE - 1;
  let result;
  try {
    result = await workflowQuery(WORKFLOW_SELECT, from, to);
    if (!workflowsRequestGate.isLatest(request)) return;
    if (isMissingFeedbackSourceColumn(result.error)) {
      result = await workflowQuery(LEGACY_FEEDBACK_SELECT, from, to);
    }
  } catch (error) {
    if (workflowsRequestGate.isLatest(request)) throw error;
    return;
  }
  if (!workflowsRequestGate.isLatest(request) || page !== workflowPage) return;
  if (result.error) throw result.error;
  const { data, count } = result;
  const rows = normalizeRelation(data).filter((row) => !workflowStudentProfileId || row.student_id === workflowStudentProfileId);
  const copy = filteredAdminListCopy('workflows', workflowStudentFilter);
  byId('workflows').replaceChildren(...rows.map(workflowCard));
  byId('workflowFilterStatus').textContent = copy.status;
  byId('workflowFilterClear').textContent = copy.resetLabel;
  byId('workflowFilterClear').setAttribute('aria-label', copy.resetAriaLabel);
  byId('workflowFilterClear').hidden = copy.clearHidden;
  byId('workflowEmpty').querySelector('h3').textContent = copy.emptyTitle;
  byId('workflowEmpty').querySelector('p').textContent = copy.emptyBody;
  byId('workflowEmpty').hidden = Boolean(rows.length);
  const total = count || 0;
  const last = Math.min(from + rows.length, total);
  byId('workflowPageStatus').textContent = total ? (from + 1) + '–' + last + ' / ' + total : '과제 없음';
  byId('workflowHistorySummaryCount').textContent = total ? '과제 ' + total + '건' : '과제 없음';
  byId('workflowPrev').disabled = page === 0;
  byId('workflowNext').disabled = to + 1 >= total;
}
async function changeWorkflowPage(delta) {
  const previousPage = workflowPage;
  workflowPage += delta;
  try { await loadWorkflows(); }
  catch (error) {
    workflowPage = previousPage;
    byId('workflowPrev').disabled = workflowPage === 0;
    byId('workflowNext').disabled = false;
    throw error;
  }
}
byId('workflowPrev').addEventListener('click', () => {
  if (workflowPage > 0) changeWorkflowPage(-1).catch((error) => showError(byId('adminError'), error.message));
});
byId('workflowNext').addEventListener('click', () => {
  changeWorkflowPage(1).catch((error) => showError(byId('adminError'), error.message));
});

function renderMathflatAssignmentPreview() {
  const form = byId('assignmentForm');
  const data = new FormData(form);
  byId('mathflatAssignmentPreview').textContent = mathflatAssignmentPreview({
    unit: data.get('mathflat_unit'),
    range: data.get('mathflat_range'),
    note: data.get('mathflat_note'),
  });
}
byId('mathflatAssignmentBlock').addEventListener('input', renderMathflatAssignmentPreview);
renderMathflatAssignmentPreview();

byId('accountForm').addEventListener('submit', async (event) => {
  event.preventDefault(); const form = event.currentTarget; const output = byId('accountResult'); const button = form.querySelector('button'); button.disabled = true;
  try {
    const input = validateAccountInput(Object.fromEntries(new FormData(form)));
    await callAdmin({ action: 'create', ...input });
    output.textContent = '계정을 발급했습니다.';
    form.reset();
    try {
      await loadUsers();
    } catch (error) {
      console.warn('계정 발급 후 새로고침 실패:', error.message);
      output.textContent = '계정 발급은 완료됐지만 화면 새로고침에 실패했습니다. 페이지를 새로고침해 주세요.';
    }
  } catch (error) { output.textContent = error.message; } finally { button.disabled = false; }
});

byId('assignmentForm').addEventListener('submit', async (event) => {
  event.preventDefault(); const form = event.currentTarget; const output = byId('assignmentResult'); const button = form.querySelector('button');
  const data = new FormData(form); const file = data.get('attachment'); const paths = []; let inserted = false; button.disabled = true;
  try {
    const title = String(data.get('title') || '').trim();
    if (!title || title.length > 120) throw new Error('제목은 1~120자로 입력하세요.');
    if (file?.size) {
      const path = currentAdmin.id + '/' + crypto.randomUUID() + '-' + safeName(file.name);
      const { error } = await supabase.storage.from('assignment-files').upload(path, file);
      if (error) throw error; paths.push(path);
    }
    const due = data.get('due_at');
    const { error } = await supabase.from('assignments').insert({
      student_id: data.get('student_id'), created_by: currentAdmin.id, title,
      description: composeMathflatAssignmentDescription(data.get('description'), {
        unit: data.get('mathflat_unit'),
        range: data.get('mathflat_range'),
        note: data.get('mathflat_note'),
      }),
      due_at: due ? new Date(due).toISOString() : null, attachment_paths: paths,
    });
    if (error) throw error;
    inserted = true;
    workflowPage = 0;
    output.textContent = '과제를 등록했습니다.';
    form.reset();
    renderMathflatAssignmentPreview();
    try {
      await Promise.all([loadQueue(), loadWorkflows(), loadOperationsSummary()]);
    } catch (refreshError) {
      console.warn('과제 등록 후 새로고침 실패:', refreshError.message);
      output.textContent = '과제 등록은 완료됐지만 화면 새로고침에 실패했습니다. 페이지를 새로고침해 주세요.';
    }
  } catch (error) { if (!inserted) await cleanup('assignment-files', paths); output.textContent = error.message; }
  finally { button.disabled = false; }
});

// ── 로그인 / PIN / 부팅 ──────────────────────────────────────────────────
async function showAdmin(user) {
  currentAdmin = user; await ensureAdmin(user);
  const { data: profile, error } = await supabase.from('profiles').select('name,must_change_pin').eq('id', user.id).single();
  if (error) throw error;
  if (profile.must_change_pin) {
    byId('login').hidden = true; byId('logout').hidden = false;
    byId('admin').hidden = true; byId('pinChange').hidden = false; return;
  }
  // The home refresh loads the canonical student registry, the operations summary, the exact
  // open-question count and the snapshot; each source reports its own failure on the home.
  await switchTab('dashboard');
  await loadQueue();
  byId('login').hidden = true; byId('logout').hidden = false;
  byId('pinChange').hidden = true; byId('admin').hidden = false;
  document.body.classList.add('admin-authenticated');
}
byId('loginForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const output = byId('loginError'); showError(output, '');
  try {
    const input = validateLoginInput(byId('phone').value, byId('pin').value);
    const result = await signIn(input.phone, input.pin);
    await showAdmin(result.user);
  } catch (error) { showError(output, authErrorMessage(error)); }
});
byId('pinChangeForm').addEventListener('submit', async (event) => {
  event.preventDefault(); const form = event.currentTarget; const output = byId('pinChangeError'); const button = form.querySelector('button'); showError(output, '');
  try {
    const pin = validatePin(byId('newPin').value);
    if (pin !== byId('confirmPin').value) throw new Error('새 PIN이 일치하지 않습니다.');
    button.disabled = true;
    const { data: { user: currentUser }, error: userError } = await supabase.auth.getUser();
    if (userError) throw userError;
    if (!currentUser?.email) throw new Error('다시 로그인하세요.');
    await invokeAuthenticated('change-pin', { pin });
    const result = await signIn(currentUser.email.split('@')[0], pin);
    form.reset(); await showAdmin(result.user);
  } catch (error) { showError(output, authErrorMessage(error)); } finally { button.disabled = false; }
});
// Tear down realtime channels and polling before the admin session ends.
// The DOM bindings stay attached, so the instance is not re-created after teardown; both
// callers end the page (logout reloads, non-bfcache pagehide unloads).
function teardownTodayOperations() { todayOperations?.destroy(); sessionPilotAdmin?.destroy(); admissionsAdmin?.destroy(); }
// One-time attendance numbers never survive navigation, logout or any pagehide (bfcache included).
function clearAttendanceSecrets() {
  studentRegistry.clearSecret();
  todayOperations?.leaveTask();
}
window.addEventListener('pagehide', (event) => {
  clearAttendanceSecrets();
  if (!event.persisted) teardownTodayOperations();
});
byId('logout').addEventListener('click', async () => { clearAttendanceSecrets(); teardownTodayOperations(); await signOut(); location.reload(); });

try {
  const currentUser = await currentUserOrNull();
  if (currentUser) await showAdmin(currentUser);
} catch (error) {
  showError(byId('loginError'), authErrorMessage(error));
}
