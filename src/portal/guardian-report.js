// Guardian view of one approved daily report, opened from /report/#access=<token>.
// The token is read once, removed from the address bar immediately, kept only in this closure (never in
// web storage or cookies) and sent to public.read_shared_daily_report. Every response is
// checked against an exact allowlist; the report body is rendered with textContent only. There is no
// navigation to other reports or students. Only the latest request may update the screen.

// 32 random bytes as unpadded base64url: the 43rd character carries 4 data bits (low 2 bits zero).
export const SHARE_TOKEN = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
export const isShareToken = (value) => typeof value === 'string' && SHARE_TOKEN.test(value);

const READY_KEYS = ['approved_at', 'lesson_date', 'rendered_body', 'revision', 'status', 'student_display_name'];
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

// Exactly one fragment parameter holding a well-formed token; fragments are never sent to the server.
export function readAccessToken(hash) {
  if (typeof hash !== 'string' || hash.length > 200 || !hash.startsWith('#')) return null;
  let params;
  try { params = new URLSearchParams(hash.slice(1)); } catch { return null; }
  const values = params.getAll('access');
  if (values.length !== 1) return null;
  return isShareToken(values[0]) ? values[0] : null;
}

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const hasExactKeys = (value, keys) => isPlainObject(value) && Object.keys(value).sort().join(',') === keys.join(',');

// 'ready' | 'unavailable' | null (malformed → treated as an error, never rendered).
export function classifySharedReport(data) {
  if (hasExactKeys(data, ['status'])) return data.status === 'unavailable' ? 'unavailable' : null;
  if (!hasExactKeys(data, READY_KEYS) || data.status !== 'ready') return null;
  const name = data.student_display_name;
  if (typeof name !== 'string' || name.trim().length < 1 || name.length > 80) return null;
  if (typeof data.lesson_date !== 'string' || !DATE.test(data.lesson_date)) return null;
  if (typeof data.rendered_body !== 'string' || data.rendered_body.length < 1 || data.rendered_body.length > 1000) return null;
  if (!Number.isInteger(data.revision) || data.revision < 1) return null;
  if (typeof data.approved_at !== 'string' || !Number.isFinite(Date.parse(data.approved_at))) return null;
  return 'ready';
}

export function lessonDateText(value) {
  const m = DATE.exec(value);
  return m ? `${Number(m[1])}년 ${Number(m[2])}월 ${Number(m[3])}일` : '';
}

export function mountGuardianReport(document, { hash, replaceState, api }) {
  const byId = (id) => document.getElementById(id);
  const token = readAccessToken(hash);
  // Remove the token from the address bar before any network request.
  if (typeof replaceState === 'function') replaceState();
  let seq = 0;

  function show(state) {
    byId('reportLoading').hidden = state !== 'loading';
    byId('reportInvalid').hidden = state !== 'invalid';
    byId('reportError').hidden = state !== 'error';
    byId('reportView').hidden = state !== 'ready';
    byId('reportRetry').disabled = state === 'loading';
    document.body.dataset.reportState = state;
  }
  function clearView() {
    byId('reportStudent').textContent = '';
    byId('reportDate').textContent = '';
    byId('reportBody').textContent = '';
  }

  async function load() {
    seq += 1;
    const mine = seq;
    clearView();
    if (!token) { show('invalid'); return; }
    show('loading');
    let data;
    try {
      data = await api.read(token);
    } catch {
      if (mine === seq) show('error');
      return;
    }
    if (mine !== seq) return;
    const kind = classifySharedReport(data);
    if (kind === 'unavailable') { show('invalid'); return; }
    if (kind !== 'ready') { show('error'); return; }
    byId('reportStudent').textContent = `${data.student_display_name.trim()} 학생`;
    byId('reportDate').textContent = lessonDateText(data.lesson_date);
    byId('reportBody').textContent = data.rendered_body;
    show('ready');
    byId('reportHeading').focus();
  }

  byId('reportRetry').addEventListener('click', () => { load(); });
  return load();
}
