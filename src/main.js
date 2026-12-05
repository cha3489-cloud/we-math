import './style.css';
import { signIn, signOut, onAuthChange, getProfile } from './auth.js';
import { validateLoginInput, authErrorMessage } from './portal/domain.js';
import { supabase } from './portal/client.js';
import { initMathLearningCheck } from './math-learning-check.js';
import { requestIdFor } from './request-id.js';

// ── Nav 스크롤 ─────────────────────────────────
function initNav() {
  const nav       = document.getElementById('mainNav');
  const scrollBtn = document.getElementById('scrollTopBtn');
  if (!nav) return;
  window.addEventListener('scroll', () => {
    nav.classList.toggle('scrolled', window.scrollY > 40);
    if (scrollBtn) scrollBtn.style.opacity = window.scrollY > 300 ? '1' : '0.4';
  }, { passive: true });
}

// ── 모바일 햄버거 ──────────────────────────────
function initHamburger() {
  const btn  = document.getElementById('hamburger');
  const menu = document.getElementById('mobileMenu');
  if (!btn || !menu) return;
  btn.addEventListener('click', () => {
    btn.classList.toggle('open');
    menu.classList.toggle('open');
  });
  menu.querySelectorAll('.m-link').forEach(a =>
    a.addEventListener('click', () => {
      btn.classList.remove('open');
      menu.classList.remove('open');
    })
  );
}

// ── 스크롤 리빌 ────────────────────────────────
function initReveal() {
  const obs = new IntersectionObserver(
    entries => entries.forEach(e => {
      if (e.isIntersecting) { e.target.classList.add('visible'); obs.unobserve(e.target); }
    }),
    { threshold: 0.1 }
  );
  document.querySelectorAll('.reveal').forEach(el => obs.observe(el));
}

// ── 카운터 애니메이션 ──────────────────────────
function animateCounter(el, target, isDecimal) {
  const DURATION = 1800;
  const start    = performance.now();
  const tick = now => {
    const p = Math.min((now - start) / DURATION, 1);
    const e = 1 - Math.pow(1 - p, 3);
    el.textContent = isDecimal ? (e * target).toFixed(1) : Math.round(e * target);
    if (p < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function initCounters() {
  const obs = new IntersectionObserver(
    entries => entries.forEach(e => {
      if (e.isIntersecting) {
        const el  = e.target;
        const dec = el.classList.contains('count-up-dec');
        animateCounter(el, parseFloat(el.dataset.target), dec);
        obs.unobserve(el);
      }
    }),
    { threshold: 0.5 }
  );
  document.querySelectorAll('.count-up, .count-up-dec').forEach(el => obs.observe(el));
}

// ── 커리큘럼 탭 ────────────────────────────────
function initTabs() {
  document.querySelectorAll('.tab-btn').forEach(btn =>
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const panel = btn.dataset.tab;
      document.querySelectorAll('.curriculum-panel').forEach(p =>
        p.classList.toggle('active', p.dataset.panel === panel)
      );
    })
  );
}

// ── 토스트 ─────────────────────────────────────
function showToast(msg, duration = 4000) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  toast.textContent = msg;
  toast.classList.add('show');
  setTimeout(() => toast.classList.remove('show'), duration);
}

// ── 상담 신청 폼 ────────────────────────────────
function initForm() {
  const form = document.getElementById('consultationForm');
  const submitButton = document.getElementById('formSubmit');
  if (!form || !submitButton) return;
  const submissionStorageKey = 'sequence-consultation-submission-id';
  // The submission id is the server idempotency key: it is reused only while the content is
  // identical. An id restored from this tab (content unknown) is adopted once.
  const storedSubmissionId = sessionStorage.getItem(submissionStorageKey);
  let pending = storedSubmissionId ? { id: storedSubmissionId, fingerprint: null } : null;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const difficulties = [...form.querySelectorAll('input[name="difficulty"]:checked')]
      .map((input) => input.value);
    if (difficulties.length === 0) {
      showToast('⚠️ 현재 어려움을 한 가지 이상 선택해주세요.', 3000);
      return;
    }
    if (difficulties.length > 3) {
      showToast('⚠️ 현재 어려움은 최대 3개까지 선택할 수 있습니다.', 3000);
      return;
    }

    const contactTime = document.getElementById('f-contact-time').value;
    const content = {
      studentName: document.getElementById('f-name').value,
      parentPhone: document.getElementById('f-phone').value,
      grade: document.getElementById('f-grade').value,
      learningType: document.getElementById('f-type').value,
      difficulties,
      studyHabit: document.getElementById('f-habit').value,
      learningGoal: document.getElementById('f-goal').value,
      message: document.getElementById('f-msg').value,
      contactTimes: contactTime ? [contactTime] : [],
      privacyConsent: document.getElementById('f-privacy').checked,
      website: document.getElementById('f-website').value,
    };
    pending = requestIdFor(pending, content, () => crypto.randomUUID());
    sessionStorage.setItem(submissionStorageKey, pending.id);
    const body = { ...content, submissionId: pending.id };

    submitButton.disabled = true;
    submitButton.setAttribute('aria-busy', 'true');
    try {
      const { data, error } = await supabase.functions.invoke('consultation-intake', {
        body,
        signal: AbortSignal.timeout(15_000),
      });
      if (error) throw error;
      if (!data?.ok) throw new Error('consultation intake failed');
      form.reset();
      pending = null;
      sessionStorage.removeItem(submissionStorageKey);
      showToast('✅ 상담 신청이 접수되었습니다. 확인 후 연락드리겠습니다.');
    } catch (error) {
      const failure = await error?.context?.clone?.().json().catch(() => null);
      if (failure?.conflict === true) {
        // The id was already used for different content: never resend it with this content.
        pending = null;
        sessionStorage.removeItem(submissionStorageKey);
        showToast('⚠️ 내용이 변경되어 새 신청으로 접수해야 합니다. 내용을 확인한 뒤 다시 신청해주세요.', 6000);
      } else {
        showToast('❌ 상담 신청이 접수되지 않았습니다. 잠시 후 다시 시도하거나 010-2496-4031로 문자를 남겨주세요.', 6000);
      }
    } finally {
      submitButton.disabled = false;
      submitButton.removeAttribute('aria-busy');
    }
  });
}

// ── FAQ 아코디언 ────────────────────────────────
function initFAQ() {
  document.querySelectorAll('.faq-q').forEach(btn => {
    btn.addEventListener('click', () => {
      const item   = btn.closest('.faq-item');
      const isOpen = item.classList.contains('open');
      document.querySelectorAll('.faq-item').forEach(i => {
        i.classList.remove('open');
        i.querySelector('.faq-q').setAttribute('aria-expanded', 'false');
      });
      if (!isOpen) {
        item.classList.add('open');
        btn.setAttribute('aria-expanded', 'true');
      }
    });
  });
}

// ── 맨 위로 ────────────────────────────────────
function initScrollTop() {
  const btn = document.getElementById('scrollTopBtn');
  if (!btn) return;
  btn.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
}

// ── AUTH
async function portalPath(userId) {
  const { data, error } = await supabase.from('user_roles').select('role').eq('user_id', userId).single();
  if (error) throw error;
  return data.role === 'admin' ? './admin/' : './student/';
}

function initAuth() {
  const overlay = document.getElementById('authOverlay');
  const close = document.getElementById('authClose');
  const navButton = document.getElementById('navAuthBtn');
  const dropdown = document.getElementById('authDropdown');
  const error = document.getElementById('loginError');
  if (!overlay) return;
  const hide = () => overlay.classList.remove('open');
  close.addEventListener('click', hide);
  overlay.addEventListener('click', (event) => { if (event.target === overlay) hide(); });
  navButton.addEventListener('click', () => navButton.classList.contains('logged-in') ? dropdown.classList.toggle('open') : overlay.classList.add('open'));
  document.getElementById('loginSubmit').addEventListener('click', async () => {
    error.textContent = '';
    try {
      const input = validateLoginInput(document.getElementById('loginPhone').value, document.getElementById('loginPin').value);
      const result = await signIn(input.phone, input.pin);
      const path = await portalPath(result.user.id);
      hide();
      location.href = path;
    } catch (cause) { error.textContent = authErrorMessage(cause); }
  });
  document.getElementById('navLogoutBtn').addEventListener('click', async () => { await signOut(); location.reload(); });
  onAuthChange(async (user) => {
    if (!user) { navButton.textContent = '로그인'; navButton.classList.remove('logged-in'); return; }
    let name = user.email?.split('@')[0] || '사용자';
    const portalLink = document.getElementById('navPortalLink');
    try {
      const [profile, path] = await Promise.all([getProfile(user.id), portalPath(user.id)]); name = profile.name || name;
      portalLink.href = path; portalLink.textContent = path === './admin/' ? '관리자 포털' : '학생 포털'; portalLink.hidden = false;
    } catch { portalLink.hidden = true; }
    navButton.textContent = name + ' ▾'; navButton.classList.add('logged-in');
  });
}

// ── 부트스트랩 ─────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  initNav();
  initHamburger();
  initReveal();
  initCounters();
  initTabs();
  initForm();
  initMathLearningCheck();
  initFAQ();
  initScrollTop();
  initAuth();
});
