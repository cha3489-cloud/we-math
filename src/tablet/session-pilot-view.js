// Session pilot (default OFF) on the student tablet: a short check-in before the lesson and a
// checkout at the end. Only server RPCs are used; the student is identified by the auth session.
// After check-in the student continues straight into the existing plan and MathFlat.
import {
  CHECKIN_GROUPS, CHECKOUT_GROUPS, buildCheckinArgs, buildCheckoutArgs, focusLabel, goalLabel, homeworkLabel,
  cautionLabel, isSessionPilotBackendMissing, pilotErrorCopy, studentRedoLabel,
} from '../portal/session-pilot.js';

const COPY = {
  loadFailed: '수업 체크를 불러오지 못했어요. 선생님께 알려 주세요.',
  checkinDone: '체크 완료! 아래 오늘 학습 순서대로 시작하고, 매쓰플랫은 위 버튼으로 열어요.',
  checkinRefreshFailed: '체크는 저장됐어요. 화면을 새로 고치지 못했으니 잠시 뒤 다시 열어 주세요.',
  checkoutDone: '마무리 체크 완료! 수고했어요.',
  checkoutRefreshFailed: '마무리 체크는 저장됐어요. 화면을 새로 고치지 못했으니 잠시 뒤 다시 열어 주세요.',
  refsInvalid: '문제 번호는 숫자·글자·쉼표로 60자까지 적어 주세요.',
};

function checkinSummary(row) {
  const focus = focusLabel(row.first_focus) + (row.first_focus === 'stuck_problem' && row.problem_refs ? `(${row.problem_refs})` : '');
  return `숙제 ${homeworkLabel(row.homework_status)} · 먼저: ${focus} · 주의: ${cautionLabel(row.caution)}`;
}
function checkoutSummary(row) {
  const parts = ['오늘 수업 체크 완료', `목표 ${goalLabel(row.goal_status)}`, `재풀이 ${studentRedoLabel(row.redo_result)}`];
  if (row.next_problem_refs) parts.push(`다음: ${row.next_problem_refs}`);
  return parts.join(' · ');
}

export function createSessionPilotController(document, {
  loadToday, submitCheckin, submitCheckout, currentUser = () => null,
  newRequestId = () => globalThis.crypto.randomUUID(), now = () => Date.now(), onContinue = () => {},
}) {
  const byId = (id) => document.getElementById(id);
  let session = 0;
  let request = 0;
  let view = null;
  let busy = false;
  let checkinSel = {};
  let checkoutSel = {};
  let checkinRequestId = null;
  let checkoutRequestId = null;
  let startedAt = null;
  let renderedRevision = null;
  const owner = () => ({ session, user: currentUser() });
  const isOwner = (claim) => claim.session === session && claim.user === currentUser();
  const setStatus = (text) => { byId('sessionPilotStatus').textContent = text; };

  function renderGroups(container, groups, selection) {
    container.replaceChildren(...groups.map((group) => {
      const fieldset = document.createElement('fieldset');
      fieldset.className = 'session-pilot-group';
      fieldset.dataset.group = group.key;
      const legend = document.createElement('legend');
      legend.textContent = group.legend;
      const options = document.createElement('div');
      options.className = 'session-pilot-options';
      options.append(...group.options.map((option) => {
        const label = document.createElement('label');
        label.className = 'session-pilot-chip';
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = 'pilot-' + group.key;
        input.value = option.value;
        input.checked = selection[group.key] === option.value;
        const text = document.createElement('span');
        text.textContent = option.label;
        label.append(input, text);
        return label;
      }));
      fieldset.append(legend, options);
      return fieldset;
    }));
  }

  function checkinGroups() {
    return view?.plan?.state === 'ready' ? CHECKIN_GROUPS : CHECKIN_GROUPS.filter((group) => group.key !== 'plan');
  }

  function hideAll() {
    byId('sessionPilotCheckin').hidden = true;
    byId('sessionPilotDone').hidden = true;
    byId('sessionPilotCheckout').hidden = true;
  }

  function render() {
    const section = byId('sessionPilot');
    if (!view || view.enabled !== true || view.status !== 'ready') {
      section.hidden = true;
      hideAll();
      return;
    }
    section.hidden = false;
    const revision = view.plan?.state === 'ready' && Number.isInteger(view.plan.revision) ? view.plan.revision : null;
    // A plan answer belongs to the revision it was given for; a republished plan clears it.
    if (revision !== renderedRevision) delete checkinSel.plan;
    renderedRevision = revision;
    if (!view.checkin) {
      byId('sessionPilotTitle').textContent = '수업 시작 체크';
      byId('sessionPilotDone').hidden = true;
      byId('sessionPilotCheckout').hidden = true;
      byId('sessionPilotCheckin').hidden = false;
      renderGroups(byId('sessionPilotCheckinGroups'), checkinGroups(), checkinSel);
      if (startedAt === null) startedAt = now();
      if (!checkinRequestId) checkinRequestId = newRequestId();
      return;
    }
    byId('sessionPilotCheckin').hidden = true;
    byId('sessionPilotCheckinGroups').replaceChildren();
    byId('sessionPilotDone').hidden = false;
    if (view.checkout) {
      byId('sessionPilotTitle').textContent = '수업 체크';
      byId('sessionPilotSummary').textContent = checkoutSummary(view.checkout);
      byId('sessionPilotCheckoutOpen').hidden = true;
      byId('sessionPilotCheckout').hidden = true;
      byId('sessionPilotCheckoutGroups').replaceChildren();
      return;
    }
    byId('sessionPilotTitle').textContent = '수업 체크';
    byId('sessionPilotSummary').textContent = checkinSummary(view.checkin);
    byId('sessionPilotCheckoutOpen').hidden = false;
    if (!byId('sessionPilotCheckout').hidden) renderGroups(byId('sessionPilotCheckoutGroups'), CHECKOUT_GROUPS, checkoutSel);
  }

  // Resolves true only when the latest response for the current student was applied.
  async function load() {
    const claim = owner();
    const mine = ++request;
    let result;
    try { result = await loadToday(); } catch (error) { result = { error }; }
    if (mine !== request || !isOwner(claim)) return false;
    const { data, error } = result || {};
    if (error) {
      if (isSessionPilotBackendMissing(error)) { view = null; render(); return false; }
      byId('sessionPilot').hidden = false;
      hideAll();
      setStatus(COPY.loadFailed);
      return false;
    }
    view = data && typeof data === 'object' ? data : null;
    render();
    return true;
  }

  function reportMissing(groups, missing) {
    const names = groups.filter((group) => missing.includes(group.key)).map((group) => group.legend);
    if (missing.includes('problemRefs') && !names.length) { setStatus(COPY.refsInvalid); return; }
    setStatus('아직 고르지 않았어요: ' + names.join(', '));
    const first = groups.find((group) => missing.includes(group.key));
    if (first) document.querySelector(`input[name="pilot-${first.key}"]`)?.focus();
  }

  async function runSubmit(kind) {
    if (busy || !view) return;
    const claim = owner();
    const isCheckin = kind === 'checkin';
    const built = isCheckin
      ? buildCheckinArgs(checkinSel, {
        requestId: checkinRequestId,
        planRevision: view.plan?.state === 'ready' ? view.plan.revision : null,
        problemRefs: byId('sessionPilotRefs').value,
        clientReportedDurationSeconds: startedAt === null ? null : (now() - startedAt) / 1000,
      })
      : buildCheckoutArgs(checkoutSel, { requestId: checkoutRequestId, problemRefs: byId('sessionPilotNextRefs').value });
    if (!built.ok) { reportMissing(isCheckin ? checkinGroups() : CHECKOUT_GROUPS, built.missing); return; }
    const button = byId(isCheckin ? 'sessionPilotCheckinSubmit' : 'sessionPilotCheckoutSubmit');
    busy = true;
    button.disabled = true;
    setStatus('');
    let error = null;
    try { ({ error } = (await (isCheckin ? submitCheckin : submitCheckout)(built.args)) || {}); } catch (thrown) { error = thrown; }
    if (!isOwner(claim)) return;
    busy = false;
    button.disabled = false;
    if (error) {
      setStatus(pilotErrorCopy(error));
      if (error.code === '40001' || /revision changed/.test(error.message || '')) await load();
      return;
    }
    // Committed: the request id is spent, so the next form instance gets a fresh one.
    if (isCheckin) { checkinRequestId = null; checkinSel = {}; startedAt = null; byId('sessionPilotRefs').value = ''; }
    else { checkoutRequestId = null; checkoutSel = {}; byId('sessionPilotNextRefs').value = ''; byId('sessionPilotCheckout').hidden = true; }
    const refreshed = await load();
    if (!isOwner(claim)) return;
    if (!refreshed) {
      // Never show the committed form again as if nothing happened.
      byId('sessionPilot').hidden = false;
      byId(isCheckin ? 'sessionPilotCheckin' : 'sessionPilotCheckout').hidden = true;
      setStatus(isCheckin ? COPY.checkinRefreshFailed : COPY.checkoutRefreshFailed);
    } else {
      setStatus(isCheckin ? COPY.checkinDone : COPY.checkoutDone);
    }
    if (isCheckin) { onContinue(); return; }
    // The checkout form is now hidden: move focus to what is visible — the completed summary, or the
    // status line when the refresh failed (it says the checkout was saved).
    (refreshed ? byId('sessionPilotSummary') : byId('sessionPilotStatus')).focus();
  }

  byId('sessionPilotCheckinGroups').addEventListener('change', (event) => {
    const key = event.target?.name?.replace(/^pilot-/, '');
    if (key) checkinSel[key] = event.target.value;
  });
  byId('sessionPilotCheckoutGroups').addEventListener('change', (event) => {
    const key = event.target?.name?.replace(/^pilot-/, '');
    if (key) checkoutSel[key] = event.target.value;
  });
  byId('sessionPilotCheckin').addEventListener('submit', (event) => { event.preventDefault(); runSubmit('checkin'); });
  byId('sessionPilotCheckout').addEventListener('submit', (event) => { event.preventDefault(); runSubmit('checkout'); });
  byId('sessionPilotCheckoutOpen').addEventListener('click', () => {
    if (!view?.checkin || view.checkout) return;
    if (!checkoutRequestId) checkoutRequestId = newRequestId();
    byId('sessionPilotCheckout').hidden = false;
    renderGroups(byId('sessionPilotCheckoutGroups'), CHECKOUT_GROUPS, checkoutSel);
    document.querySelector('input[name="pilot-goal"]')?.focus();
  });

  function reset() {
    session += 1;
    request += 1;
    view = null;
    busy = false;
    checkinSel = {};
    checkoutSel = {};
    checkinRequestId = null;
    checkoutRequestId = null;
    startedAt = null;
    renderedRevision = null;
    byId('sessionPilotCheckinGroups').replaceChildren();
    byId('sessionPilotCheckoutGroups').replaceChildren();
    byId('sessionPilotRefs').value = '';
    byId('sessionPilotNextRefs').value = '';
    byId('sessionPilotSummary').textContent = '';
    byId('sessionPilotCheckinSubmit').disabled = false;
    byId('sessionPilotCheckoutSubmit').disabled = false;
    setStatus('');
    hideAll();
    byId('sessionPilot').hidden = true;
  }

  return { load, reset, submitCheckin: () => runSubmit('checkin'), submitCheckout: () => runSubmit('checkout') };
}
