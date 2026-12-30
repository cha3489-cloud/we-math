
const DEFAULT_MEASUREMENT_ID = 'G-BXMYNFJFZ8';
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content'];
const GA_ID_PATTERN = /^G-[A-Z0-9]+$/;

export function captureInitialAttribution({ href }) {
  try {
    const params = new URL(href).searchParams;
    return Object.fromEntries(
      UTM_KEYS.filter((key) => params.has(key)).map((key) => [key, params.get(key)]),
    );
  } catch {
    return {};
  }
}

export function initAnalytics({ measurementId, windowObj, documentObj }) {
  captureInitialAttribution({
    href: windowObj?.location?.href ?? '',
  });

  if (!GA_ID_PATTERN.test(measurementId ?? '') || !windowObj || !documentObj) return false;
  if (documentObj.querySelector(`[data-sequence-analytics="${measurementId}"]`)) return true;

  const script = documentObj.createElement('script');
  script.async = true;
  script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(measurementId)}`;
  script.dataset.sequenceAnalytics = measurementId;
  documentObj.head.append(script);

  windowObj.dataLayer = windowObj.dataLayer || [];
  // gtag.js only recognises commands pushed as an `arguments` object (Google's documented
  // snippet). Pushing a plain array silently drops the command, so do not "modernise" this.
  windowObj.gtag = function gtag() {
    windowObj.dataLayer.push(arguments);
  };
  windowObj.gtag('js', new Date());
  windowObj.gtag('config', measurementId);
  return true;
}

/** Send a GA4 event. No-op until GA4 has been initialised. Never pass personal data. */
export function trackEvent(name, params = {}, windowObj = typeof window !== 'undefined' ? window : undefined) {
  if (typeof windowObj?.gtag !== 'function') return false;
  windowObj.gtag('event', name, params);
  return true;
}

const CONTACT_LINKS = [
  { method: 'tel', match: (href) => href.startsWith('tel:') },
  { method: 'kakao', match: (href) => href.includes('pf.kakao.com') },
  { method: 'naver_booking', match: (href) => /^https:\/\/m\.place\.naver\.com\/place\/\d+\/ticket/.test(href) },
  { method: 'naver_place', match: (href) => /^https:\/\/m\.place\.naver\.com\/place\/\d+\/home/.test(href) },
  { method: 'consultation_page', match: (href) => /^(https:\/\/sequencemath\.co\.kr)?\/consultation\/?(\?|#|$)/.test(href) },
];

export function contactMethodFor(href = '') {
  return CONTACT_LINKS.find((link) => link.match(href))?.method ?? null;
}

/** Count taps on phone / KakaoTalk / consultation links, and the first promo-video play. */
export function initContactTracking({ windowObj, documentObj }) {
  if (!windowObj || !documentObj?.addEventListener) return false;
  const page = windowObj.location?.pathname ?? '/';

  documentObj.addEventListener('click', (event) => {
    const link = event.target?.closest?.('a[href]');
    const method = contactMethodFor(link?.getAttribute('href') ?? '');
    if (method) {
      const placement = link.getAttribute('data-placement');
      trackEvent('contact_click', { contact_method: method, page_path: page, ...(placement ? { placement } : {}) }, windowObj);
    }
  });

  let played = false;
  documentObj.addEventListener('play', (event) => {
    if (played || event.target?.tagName !== 'VIDEO') return;
    played = true;
    trackEvent('promo_video_play', { page_path: page }, windowObj);
  }, true);
  return true;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  initAnalytics({
    measurementId: import.meta.env.VITE_GA_MEASUREMENT_ID || DEFAULT_MEASUREMENT_ID,
    windowObj: window,
    documentObj: document,
  });
  initContactTracking({ windowObj: window, documentObj: document });
}
