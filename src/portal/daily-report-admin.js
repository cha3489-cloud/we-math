// Daily report workbench inside the session queue (#sessionPilotSection).
// One editable parent-public body; source facts are read-only. Every mutation captures its immutable
// target {checkinId, messageId, expected revision/hash} before the await and is applied only if the
// same selection is still open (latest-only), the admin is still on this screen, and it was not closed.
// Remote text is rendered with textContent / textarea.value only. No provider or dispatch endpoint is
// reachable from here: publication only queues the message for the existing dry-run dispatcher.
import { REFRESH_FAILED_COPY, CONFLICT_COPY } from './operations-dashboard.js';
import {
  DRY_RUN_COPY, SHAREABLE_STATUSES, isCanonicalUuid, isDailyReportBackendMissing, isDailyReportHash, isDailyReportPayload, isDailyReportTransition,
  isShareBackendMissing, isShareIssueResponse, reportErrorCopy, reportStatusCopy, shareExpiryText, shareLink, sourceSummaryRows,
} from './daily-report.js';

// Guardian share links: issued only for the exact (message, revision, body hash) currently loaded, never
// for a draft, a dirty editor or a preview that disagreed with the loaded report. The raw token lives only
// in this closure while the same report stays open; the link is copied, not printed on screen.
export function bindDailyReportWorkbench(document, {
  client, isCurrent = () => true, getGeneration = () => 0, onCommitted = async () => true, now = () => new Date(),
  getOrigin = () => document.defaultView?.location?.origin, getClipboard = () => document.defaultView?.navigator?.clipboard,
}) {
  const byId = (id) => document.getElementById(id);
  const el = (tag, text) => {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
  };
  // seq: selection token. Any open/close/destroy bumps it, invalidating every in-flight read or write.
  const state = { seq: 0, generation: null, target: null, preview: null, previewConflict: false, editVersion: 0, busyOp: null, destroyed: false, share: null };
  const active = () => !state.destroyed && isCurrent();
  const editor = () => byId('dailyReportEditor');
  const setResult = (text) => { byId('dailyReportResult').textContent = text; };

  async function call(fn, args) {
    const response = await client.rpc(fn, args);
    if (response?.error) throw response.error;
    return response?.data;
  }

  const report = () => state.target?.report || null;
  const dirty = () => { const r = report(); return !!r && editor().value !== r.body; };
  const previewMatches = () => {
    const r = report();
    const p = state.preview;
    return !!(r && p && p.messageId === r.messageId && p.revision === r.revision && p.bodyHash === r.bodyHash && !dirty());
  };

  const shareable = () => {
    const r = report();
    return !!r && SHAREABLE_STATUSES.includes(r.status) && isCanonicalUuid(r.messageId) && Number.isInteger(r.revision) && r.revision >= 1
      && isDailyReportHash(r.bodyHash) && !dirty() && !state.previewConflict;
  };

  function updateButtons() {
    const r = report();
    const busy = !!state.busyOp;
    const draft = r?.status === 'draft';
    byId('dailyReportSave').disabled = !draft || busy;
    byId('dailyReportPreviewOpen').disabled = !r || busy;
    byId('dailyReportApprove').disabled = !draft || busy || !previewMatches();
    byId('dailyReportPublish').disabled = r?.status !== 'approved' || busy;
    byId('dailyReportRegenerate').disabled = !draft || busy;
    byId('dailyReportShareCreate').disabled = busy || !shareable();
    byId('dailyReportShareCopy').disabled = busy || !state.share;
    editor().readOnly = !draft || busy;
  }

  function clearShare() {
    state.share = null;
    byId('dailyReportShareResult').hidden = true;
    byId('dailyReportShareExpiry').textContent = '';
    byId('dailyReportShareFallback').hidden = true;
    byId('dailyReportShareInput').value = '';
  }

  function clearPreview() {
    state.preview = null;
    byId('dailyReportPreview').hidden = true;
    byId('dailyReportPreviewBody').textContent = '';
    byId('dailyReportPreviewRecipient').textContent = '';
  }

  // A syntactically successful but malformed mutation response is not retryable authority. Drop the
  // trusted snapshot so an old status or preview cannot authorize another transition.
  function failClosedResponse() {
    if (state.target) state.target.report = null;
    clearPreview();
    clearShare();
    editor().value = '';
    byId('dailyReportStatus').textContent = '';
    setResult('응답 상태를 확인하지 못했습니다. 리포트를 닫고 다시 열어 주세요.');
    updateButtons();
  }

  function renderStatus() {
    const r = report();
    if (!r) { byId('dailyReportStatus').textContent = ''; return; }
    const recipient = r.recipientLabel || r.last4 ? ` · 받는 분: ${r.recipientLabel || '보호자'}${r.last4 ? ` (끝자리 ${r.last4})` : ''}` : '';
    const template = r.status === 'draft' && !r.templateApproved ? ' · 템플릿 승인 전' : '';
    byId('dailyReportStatus').textContent = `상태: ${reportStatusCopy(r.status)} · 수정 ${r.revision}회차${recipient}${template}`;
  }

  function applyReport(data) {
    state.target.report = {
      messageId: data.message_id, status: data.status, revision: data.revision, bodyHash: data.body_hash, body: String(data.rendered_body ?? ''),
      recipientLabel: data.recipient_label || '', last4: data.recipient_phone_last4 || '', templateApproved: data.template_approved === true,
    };
    editor().value = state.target.report.body;
    state.editVersion += 1;
    clearPreview();
    clearShare();
    // A fresh server snapshot supersedes any earlier preview disagreement.
    state.previewConflict = false;
    byId('dailyReportSourceSummary').replaceChildren(...sourceSummaryRows(data.source).flatMap(([term, value]) => [el('dt', term), el('dd', value)]));
    byId('dailyReportSourceChanged').hidden = !(data.source_changed === true && data.status === 'draft');
    renderStatus();
    updateButtons();
  }

  function resetView() {
    byId('dailyReportTitle').textContent = '';
    editor().value = '';
    byId('dailyReportSourceSummary').replaceChildren();
    byId('dailyReportSourceChanged').hidden = true;
    byId('dailyReportNotice').hidden = true;
    byId('dailyReportStatus').textContent = '';
    setResult('');
    clearPreview();
    clearShare();
    state.previewConflict = false;
  }

  function focusLost() {
    const activeEl = document.activeElement;
    return !activeEl || activeEl === document.body || !activeEl.isConnected || byId('dailyReportWorkbench').contains(activeEl);
  }
  function restoreFocus(checkinId) {
    if (!active() || !focusLost()) return;
    const card = [...byId('sessionPilotQueue').children].find((li) => li.dataset.checkinId === checkinId);
    (card?.querySelector('.session-pilot-report') || byId('sessionPilotRefresh')).focus();
  }

  // Same-selection, same-screen check for a token captured before an await.
  const still = (token) => token === state.seq && state.generation === getGeneration() && active();

  async function open(item) {
    if (!active() || !item?.checkin_id) return;
    state.seq += 1;
    const token = state.seq;
    state.generation = getGeneration();
    state.busyOp = null;
    state.target = { checkinId: item.checkin_id, report: null };
    resetView();
    byId('dailyReportTitle').textContent = `${item.student_name || ''} · 데일리 리포트`;
    byId('dailyReportStatus').textContent = '불러오는 중…';
    byId('dailyReportWorkbench').hidden = false;
    updateButtons();
    byId('dailyReportTitle').focus();
    let data;
    try {
      data = await call('admin_create_or_get_daily_report_draft', { p_checkin_id: item.checkin_id });
    } catch (error) {
      if (!still(token)) return;
      byId('dailyReportStatus').textContent = '';
      if (isDailyReportBackendMissing(error)) byId('dailyReportNotice').hidden = false;
      else setResult('리포트를 불러오지 못했습니다: ' + reportErrorCopy(error));
      updateButtons();
      return;
    }
    if (!still(token)) return;
    if (!isDailyReportPayload(data, item.checkin_id) || !['created', 'existing'].includes(data.result)
      || (data.result === 'created' && data.status !== 'draft')) {
      byId('dailyReportStatus').textContent = '';
      setResult('리포트를 불러오지 못했습니다.');
      return;
    }
    applyReport(data);
    if (data.result === 'created') {
      setResult('수업 기록으로 초안을 만들었습니다. 문구를 확인해 주세요.');
      const refreshed = await onCommitted();
      if (still(token) && !refreshed) setResult('수업 기록으로 초안을 만들었습니다. ' + REFRESH_FAILED_COPY);
    }
  }

  // Runs one mutation against the captured target. Returns the response, or null when it failed or
  // the selection changed meanwhile (stale success and stale failure are both dropped).
  async function mutate(fn, args, token) {
    const op = {};
    state.busyOp = op;
    updateButtons();
    setResult('');
    try {
      const data = await call(fn, args);
      if (state.busyOp === op) state.busyOp = null;
      if (!still(token)) return null;
      return data;
    } catch (error) {
      if (state.busyOp === op) state.busyOp = null;
      if (!still(token)) return null;
      setResult(reportErrorCopy(error));
      updateButtons();
      return null;
    }
  }

  async function save() {
    const r = report();
    if (state.busyOp || !active() || r?.status !== 'draft') return;
    const token = state.seq;
    const target = { messageId: r.messageId, expectedRevision: r.revision, body: editor().value };
    const data = await mutate('admin_update_daily_report_draft', { p_message_id: target.messageId, p_expected_revision: target.expectedRevision, p_rendered_body: target.body }, token);
    if (!data) return;
    const validRevision = data?.result === 'saved'
      ? data.revision === target.expectedRevision + 1
      : data?.result === 'unchanged' && data.revision >= target.expectedRevision;
    if (!isDailyReportPayload(data, state.target.checkinId) || data.message_id !== target.messageId || data.status !== 'draft' || !validRevision) { failClosedResponse(); return; }
    applyReport(data);
    setResult(data.result === 'unchanged' ? '바뀐 내용이 없습니다.' : '초안을 저장했습니다. 미리보기로 확인한 뒤 승인해 주세요.');
  }

  async function regenerate() {
    const r = report();
    if (state.busyOp || !active() || r?.status !== 'draft') return;
    const token = state.seq;
    const target = { messageId: r.messageId, expectedRevision: r.revision };
    const data = await mutate('admin_regenerate_daily_report_draft', { p_message_id: target.messageId, p_expected_revision: target.expectedRevision }, token);
    if (!data) return;
    const validRevision = data?.result === 'regenerated'
      ? data.revision === target.expectedRevision + 1
      : data?.result === 'unchanged' && data.revision >= target.expectedRevision;
    if (!isDailyReportPayload(data, state.target.checkinId) || data.message_id !== target.messageId || data.status !== 'draft' || !validRevision) { failClosedResponse(); return; }
    applyReport(data);
    setResult(data.result === 'unchanged' ? '바뀐 내용이 없습니다.' : '새 수업 기록으로 초안을 다시 만들었습니다. 문구를 다시 확인해 주세요.');
  }

  async function openPreview() {
    const r = report();
    if (state.busyOp || !active() || !r) return;
    if (dirty()) { setResult('수정한 문구를 먼저 저장해 주세요. 미리보기는 저장된 내용만 보여 줍니다.'); return; }
    const token = state.seq;
    const editVersion = state.editVersion;
    const target = { messageId: r.messageId, revision: r.revision, bodyHash: r.bodyHash, status: r.status };
    let data;
    try {
      data = await call('admin_daily_report_preview', { p_message_id: target.messageId });
    } catch (error) {
      if (!still(token) || editVersion !== state.editVersion) return;
      setResult('미리보기를 불러오지 못했습니다: ' + reportErrorCopy(error));
      return;
    }
    if (!still(token) || editVersion !== state.editVersion) return;
    if (!isDailyReportPayload(data, state.target.checkinId) || data.message_id !== target.messageId) {
      setResult('미리보기 응답을 확인하지 못했습니다. 다시 시도해 주세요.');
      clearPreview();
      clearShare();
      state.previewConflict = true;
      updateButtons();
      return;
    }
    byId('dailyReportPreviewBody').textContent = data.rendered_body;
    byId('dailyReportPreviewRecipient').textContent = `받는 분: ${data.recipient_label || '보호자'} (끝자리 ${data.recipient_phone_last4 || '-'}) · ${DRY_RUN_COPY}`;
    byId('dailyReportPreview').hidden = false;
    if (data.source_changed === true) {
      // The lesson record moved on since this draft: never a valid approval basis. Only an explicit
      // regenerate (which returns a new revision) can lead to a new preview and approval.
      state.preview = null;
      state.previewConflict = true;
      clearShare();
      byId('dailyReportSourceChanged').hidden = target.status !== 'draft';
      setResult('초안 이후 수업 기록이 바뀌었습니다. 초안을 다시 만들어 확인해 주세요.');
    } else if (data.revision === target.revision && data.body_hash === target.bodyHash && data.status === target.status) {
      state.preview = { messageId: data.message_id, revision: data.revision, bodyHash: data.body_hash };
      setResult('');
    } else {
      state.preview = null;
      state.previewConflict = true;
      clearShare();
      setResult(CONFLICT_COPY);
    }
    updateButtons();
  }

  async function approve() {
    const r = report();
    if (state.busyOp || !active() || r?.status !== 'draft' || !previewMatches()) return;
    const token = state.seq;
    const target = { messageId: state.preview.messageId, revision: state.preview.revision, bodyHash: state.preview.bodyHash };
    const data = await mutate('admin_approve_daily_report', { p_message_id: target.messageId, p_expected_revision: target.revision, p_expected_body_hash: target.bodyHash }, token);
    if (!data) return;
    if (!isDailyReportTransition(data, target, ['approved'], ['approved', 'already_approved'])) { failClosedResponse(); return; }
    report().status = data.status;
    renderStatus();
    updateButtons();
    setResult('승인했습니다.');
    const refreshed = await onCommitted();
    if (still(token) && !refreshed) setResult('승인했습니다. ' + REFRESH_FAILED_COPY);
  }

  async function publish() {
    const r = report();
    if (state.busyOp || !active() || r?.status !== 'approved') return;
    const token = state.seq;
    const target = { messageId: r.messageId, revision: r.revision, bodyHash: r.bodyHash };
    const data = await mutate('admin_publish_daily_report', { p_message_id: target.messageId, p_expected_revision: target.revision, p_expected_body_hash: target.bodyHash }, token);
    if (!data) return;
    const validPublishPair = data?.result === 'published'
      ? data.status === 'queued'
      : data?.result === 'already_published' && ['queued', 'sent', 'delivered', 'failed'].includes(data.status);
    if (!isDailyReportTransition(data, target, ['queued', 'sent', 'delivered', 'failed'], ['published', 'already_published']) || !validPublishPair || data.dry_run_expected !== true) { failClosedResponse(); return; }
    report().status = data.status;
    clearPreview();
    renderStatus();
    updateButtons();
    const done = data.result === 'already_published' ? `이미 발행된 리포트입니다 (${DRY_RUN_COPY}).` : `발행 대기열에 넣었습니다 (${DRY_RUN_COPY}).`;
    setResult(done);
    const refreshed = await onCommitted();
    if (still(token) && !refreshed) setResult(done + ' ' + REFRESH_FAILED_COPY);
  }

  async function issueShare() {
    const r = report();
    if (state.busyOp || !active() || !shareable()) return;
    const token = state.seq;
    const target = { messageId: r.messageId, revision: r.revision, bodyHash: r.bodyHash };
    clearShare();
    let data;
    const op = {};
    state.busyOp = op;
    updateButtons();
    setResult('');
    try {
      data = await call('admin_issue_daily_report_share', { p_message_id: target.messageId, p_expected_revision: target.revision, p_expected_body_hash: target.bodyHash });
    } catch (error) {
      if (state.busyOp === op) state.busyOp = null;
      if (!still(token)) return;
      setResult(isShareBackendMissing(error) ? '보호 링크 DB 적용 전입니다. 리포트 승인·발행은 그대로 사용할 수 있습니다.' : '보호 링크를 만들지 못했습니다: ' + reportErrorCopy(error));
      updateButtons();
      return;
    }
    if (state.busyOp === op) state.busyOp = null;
    // A late answer for another report, a closed workbench or another screen is dropped.
    if (!still(token)) return;
    const current = report();
    const link = isShareIssueResponse(data, now()) ? shareLink(getOrigin(), data.token) : null;
    if (!link || !current || current.messageId !== target.messageId || current.revision !== target.revision || current.bodyHash !== target.bodyHash) {
      setResult('보호 링크 응답을 확인하지 못했습니다. 이전 링크는 폐기되었을 수 있으니 다시 만들어 주세요.');
      updateButtons();
      return;
    }
    state.share = { link, messageId: target.messageId };
    byId('dailyReportShareExpiry').textContent = `만료: ${shareExpiryText(data.expires_at)} (KST) · 다시 만들면 이전 링크는 폐기됩니다.`;
    byId('dailyReportShareResult').hidden = false;
    setResult(`보호 링크를 만들었습니다. '링크 복사'로 복사해 전달해 주세요. 링크 생성은 발송이 아닙니다 (${DRY_RUN_COPY}).`);
    updateButtons();
    byId('dailyReportShareCopy').focus();
  }

  async function copyShare() {
    const share = state.share;
    if (!share || !active()) return;
    const token = state.seq;
    let copied = false;
    try {
      const clipboard = getClipboard();
      if (clipboard && typeof clipboard.writeText === 'function') {
        await clipboard.writeText(share.link);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!still(token) || state.share !== share) return;
    if (copied) {
      byId('dailyReportShareFallback').hidden = true;
      byId('dailyReportShareInput').value = '';
      setResult('링크를 복사했습니다. 보호자에게 직접 전달해 주세요 (자동 발송 없음).');
      return;
    }
    const input = byId('dailyReportShareInput');
    input.value = share.link;
    byId('dailyReportShareFallback').hidden = false;
    input.focus();
    input.select();
    setResult('자동 복사가 되지 않았습니다. 표시된 칸의 링크를 복사해 주세요.');
  }

  function close({ focus = true } = {}) {
    const origin = state.target?.checkinId;
    state.seq += 1;
    state.busyOp = null;
    state.target = null;
    state.editVersion += 1;
    resetView();
    byId('dailyReportWorkbench').hidden = true;
    updateButtons();
    if (focus) restoreFocus(origin);
  }

  // Called after every queue render: the open report closes if its card disappeared.
  function sync(items) {
    if (!state.target) return false;
    if ((Array.isArray(items) ? items : []).some((i) => i.checkin_id === state.target.checkinId)) return false;
    close();
    return true;
  }

  const onInput = () => {
    state.editVersion += 1;
    clearPreview();
    updateButtons();
  };
  const onPreviewClose = () => { clearPreview(); updateButtons(); byId('dailyReportPreviewOpen').focus(); };
  const onClose = () => close();
  const listeners = [
    ['dailyReportEditor', 'input', onInput], ['dailyReportSave', 'click', save], ['dailyReportPreviewOpen', 'click', openPreview],
    ['dailyReportPreviewClose', 'click', onPreviewClose], ['dailyReportApprove', 'click', approve], ['dailyReportPublish', 'click', publish],
    ['dailyReportRegenerate', 'click', regenerate], ['dailyReportClose', 'click', onClose],
    ['dailyReportShareCreate', 'click', issueShare], ['dailyReportShareCopy', 'click', copyShare],
  ];
  for (const [id, type, fn] of listeners) byId(id).addEventListener(type, fn);

  function destroy() {
    close({ focus: false });
    state.destroyed = true;
    for (const [id, type, fn] of listeners) byId(id).removeEventListener(type, fn);
  }

  return { open, close, sync, destroy, isOpenFor: (checkinId) => state.target?.checkinId === checkinId };
}
