import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { captureInitialAttribution, initAnalytics, trackEvent, contactMethodFor, initContactTracking } from '../src/analytics.js';

const root = resolve(import.meta.dirname, '..');
const read = (path) => readFileSync(resolve(root, path), 'utf8');


const browser = (href = 'https://sequencemath.co.kr/') => {
  const appended = [];
  const documentObj = {
    createElement: vi.fn(() => ({ dataset: {} })),
    querySelector: vi.fn(() => null),
    head: { append: vi.fn((element) => appended.push(element)) },
  };
  const windowObj = { location: { href } };
  return { windowObj, documentObj, appended };
};

describe('방문 유입 분석', () => {
  it('UTM 유입값을 URL에서 읽고 브라우저 저장소에는 남기지 않는다', () => {
    const result = captureInitialAttribution({
      href: 'https://sequencemath.co.kr/blog/?utm_source=naver&utm_medium=blog&utm_campaign=homework-routine&ref=post',
    });

    expect(result).toEqual({
      utm_source: 'naver',
      utm_medium: 'blog',
      utm_campaign: 'homework-routine',
    });
    expect(read('src/analytics.js')).not.toContain('sessionStorage');
  });

  it('현재 URL에 없는 유입값을 저장소에서 복원하지 않는다', () => {
    expect(captureInitialAttribution({
      href: 'https://sequencemath.co.kr/?utm_source=naver',
    })).toEqual({ utm_source: 'naver' });
  });

  it('측정 ID가 없으면 외부 분석 스크립트를 로드하지 않는다', () => {
    const context = browser();
    expect(initAnalytics({ measurementId: '', ...context })).toBe(false);
    expect(context.documentObj.head.append).not.toHaveBeenCalled();
  });

  it('유효한 측정 ID가 있을 때만 GA4를 초기화한다', () => {
    const context = browser('https://sequencemath.co.kr/?utm_source=instagram&utm_medium=social&utm_campaign=blog-launch');
    expect(initAnalytics({ measurementId: 'G-ABC1234567', ...context })).toBe(true);
    expect(context.appended).toHaveLength(1);
    expect(context.appended[0].src).toContain('G-ABC1234567');
    expect(context.windowObj.dataLayer).toHaveLength(2);
  });

  it('gtag 명령은 배열이 아니라 arguments 객체로 전달한다(배열이면 GA4가 무시한다)', () => {
    const context = browser();
    initAnalytics({ measurementId: 'G-ABC1234567', ...context });
    for (const command of context.windowObj.dataLayer) {
      expect(Object.prototype.toString.call(command)).toBe('[object Arguments]');
    }
    expect(context.windowObj.dataLayer[1][0]).toBe('config');
    expect(context.windowObj.dataLayer[1][1]).toBe('G-ABC1234567');
  });

  it('GA4가 초기화되지 않으면 이벤트를 보내지 않는다', () => {
    expect(trackEvent('contact_click', {}, {})).toBe(false);
    const context = browser();
    initAnalytics({ measurementId: 'G-ABC1234567', ...context });
    expect(trackEvent('contact_click', { contact_method: 'tel' }, context.windowObj)).toBe(true);
    const sent = [...context.windowObj.dataLayer.at(-1)];
    expect(sent).toEqual(['event', 'contact_click', { contact_method: 'tel' }]);
  });

  it('전화·카카오톡 채널·상담 페이지 링크만 문의 클릭으로 분류한다', () => {
    expect(contactMethodFor('tel:010-2496-4031')).toBe('tel');
    expect(contactMethodFor('https://pf.kakao.com/_xgxhDxeX/chat')).toBe('kakao');
    expect(contactMethodFor('/consultation/')).toBe('consultation_page');
    expect(contactMethodFor('/consultation/#consultationForm')).toBe('consultation_page');
    expect(contactMethodFor('https://sequencemath.co.kr/consultation/')).toBe('consultation_page');
    expect(contactMethodFor('/blog/')).toBeNull();
    expect(contactMethodFor('https://example.com/consultation/')).toBeNull();
    expect(contactMethodFor('')).toBeNull();
  });

  it('문의 링크 클릭과 홍보영상 첫 재생만 이벤트로 보내고 개인정보는 싣지 않는다', () => {
    const context = browser('https://sequencemath.co.kr/');
    initAnalytics({ measurementId: 'G-ABC1234567', ...context });
    const listeners = {};
    context.documentObj.addEventListener = vi.fn((type, handler) => { listeners[type] = handler; });
    expect(initContactTracking(context)).toBe(true);

    const link = (href, placement = null) => ({ closest: () => ({ getAttribute: (name) => (name === 'href' ? href : placement) }) });
    listeners.click({ target: link('tel:010-2496-4031') });
    listeners.click({ target: link('/blog/') });
    listeners.click({ target: link('https://m.place.naver.com/place/3658319227/ticket', 'mobile_bar') });
    listeners.play({ target: { tagName: 'VIDEO' } });
    listeners.play({ target: { tagName: 'VIDEO' } });

    const events = context.windowObj.dataLayer.slice(2).map((c) => [...c]);
    expect(events).toEqual([
      ['event', 'contact_click', { contact_method: 'tel', page_path: '/' }],
      ['event', 'contact_click', { contact_method: 'naver_booking', page_path: '/', placement: 'mobile_bar' }],
      ['event', 'promo_video_play', { page_path: '/' }],
    ]);
  });

  it('개인 포털을 제외한 공개 페이지가 분석 모듈을 불러온다', () => {
    for (const page of [
      'index.html',
      'blog/index.html',
      'blog/choosing-math-academy/index.html',
      'blog/homework-routine-recovery/index.html',
      'consultation/index.html',
    ]) {
      expect(read(page), page).toContain('<script type="module" src="/src/analytics.js"></script>');
    }
  });

  it('운영 기본값으로 GA4 측정 ID를 제공한다', () => {
    expect(read('src/analytics.js')).toContain("const DEFAULT_MEASUREMENT_ID = 'G-BXMYNFJFZ8'");
  });
});

describe('Naver booking and place clicks are measured', () => {
  it('classifies Naver ticket and place links', () => {
    expect(contactMethodFor('https://m.place.naver.com/place/3658319227/ticket')).toBe('naver_booking');
    expect(contactMethodFor('https://m.place.naver.com/place/3658319227/home')).toBe('naver_place');
    expect(contactMethodFor('https://example.com/place/1/ticket')).toBeNull();
  });
});
