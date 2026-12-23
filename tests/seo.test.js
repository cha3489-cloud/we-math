import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const read = (path) => readFileSync(resolve(root, path), 'utf8');

describe('검색엔진 소유권과 크롤링', () => {
  it('Google Search Console 소유권 인증 코드를 제공한다', () => {
    const homepage = read('index.html');
    expect(homepage).toContain(
      '<meta name="google-site-verification" content="jFqvcGrjnuEDrPYh2Sz7RuwU8RBDBuG9AoWlAAK_G9g" />',
    );
    expect(homepage).not.toContain('GOOGLE_VERIFICATION_CODE');
  });

  it('네이버 서치어드바이저 소유권 인증 코드를 제공한다', () => {
    const homepage = read('index.html');
    expect(homepage).toContain(
      '<meta name="naver-site-verification" content="d3f09923b03eeb3233217f02106f88820dda882c" />',
    );
    expect(homepage).not.toContain('NAVER_VERIFICATION_CODE');
  });

  it('robots.txt가 공개 사이트맵을 안내한다', () => {
    expect(read('public/robots.txt')).toContain('Sitemap: https://sequencemath.co.kr/sitemap.xml');
  });
});

describe('Naver booking CTA, consultation share card and sitemap freshness', () => {
  const TICKET = 'https://m.place.naver.com/place/3658319227/ticket';
  const PLACE = 'https://m.place.naver.com/place/3658319227/home';
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  const naverLinks = (html) => [...html.matchAll(/<a\b([^>]*href="https:\/\/m\.place\.naver\.com[^"]*"[^>]*)>/g)].map((m) => m[1]);

  it('offers Naver booking next to phone and Kakao on the home page and the consultation page', () => {
    const home = read('index.html');
    const consultation = read('consultation/index.html');
    expect(home).toContain(`href="${TICKET}"`);
    expect(home).toContain(`href="${PLACE}"`);
    expect(home).toContain('float-naver');
    expect(home).toContain('tel:010-2496-4031');
    expect(consultation).toContain(`href="${TICKET}"`);
    expect(consultation).toContain('네이버 예약으로 30분 진단상담 잡기');
    for (const attributes of [...naverLinks(home), ...naverLinks(consultation)]) {
      expect(attributes).toContain('target="_blank"');
      expect(attributes).toContain('rel="noopener noreferrer"');
      expect(attributes).toContain('aria-label=');
    }
  });

  it('gives the consultation page a full Open Graph and Twitter card', () => {
    const html = read('consultation/index.html');
    for (const tag of ['og:type', 'og:url', 'og:site_name', 'og:title', 'og:description', 'og:image', 'twitter:card', 'twitter:title', 'twitter:description', 'twitter:image']) {
      expect(html, tag).toMatch(new RegExp(`<meta (?:property|name)="${tag}" content="[^"]+"`));
    }
    expect(html).toContain('<meta property="og:url" content="https://sequencemath.co.kr/consultation/" />');
    expect(html).toContain('content="https://sequencemath.co.kr/img/og-sequence-math.png"');
  });

  it('lists the consultation page in the sitemap and dates the home page after the opening-copy fix', () => {
    const sitemap = read('public/sitemap.xml');
    const block = (loc) => sitemap.split('<url>').find((entry) => entry.includes(`<loc>${loc}</loc>`)) || '';
    expect(block('https://sequencemath.co.kr/consultation/')).toContain('<lastmod>2026-12-22</lastmod>');
    expect(block('https://sequencemath.co.kr/')).toContain('<lastmod>2026-12-22</lastmod>');
  });
});

describe('directions, 404 page, sitemap coverage and stale share images', () => {
  const html = read('index.html');
  it('tells visitors how to get there, including the stairs and parking facts', () => {
    expect(html).toContain('id="directions"');
    expect(html).toContain('병점역 1번 출구에서 약 1km');
    expect(html).toContain("엘리베이터가 없어 계단");
    expect(html).toContain('주차가 어렵습니다');
    expect(html).toMatch(/href="https:\/\/m\.place\.naver\.com\/place\/3658319227\/home"[^>]*rel="noopener noreferrer"/);
  });

  it('ships a noindex 404 page with a way back home', () => {
    const page = read('public/404.html');
    expect(page).toContain('noindex');
    expect(page).toContain('href="/"');
    expect(page).toContain('href="/consultation/"');
  });

  it('lists the public school map in the sitemap', () => {
    expect(read('public/sitemap.xml')).toContain('<loc>https://sequencemath.co.kr/school-map/</loc>');
  });

  it('no share image still says the academy is only preparing to open', async () => {
    const { readdirSync, readFileSync: rf } = await import('node:fs');
    const current = rf(resolve(root, 'public/img/og-sequence-math.png'));
    for (const name of ['og-image.png', 'og-byeongjeom.png', 'og-byeongjeom-december-2026.png']) {
      expect(rf(resolve(root, 'public/img', name)).equals(current), name).toBe(true);
    }
    expect(readdirSync(resolve(root, 'public/img')).includes('og-sequence-math.png')).toBe(true);
  });
});

describe('real photos on the home page', () => {
  const html = read('index.html');
  it('shows the director and the signboard with alt text, sizes and lazy loading', () => {
    for (const src of ['/img/director-profile.jpg', '/img/academy-signboard.jpg']) {
      const tag = html.match(new RegExp(`<img[^>]*src="${src}"[^>]*>`))?.[0] || '';
      expect(tag, src).toMatch(/alt="[^"]{6,}"/);
      expect(tag).toMatch(/width="\d+"/);
      expect(tag).toMatch(/height="\d+"/);
      expect(tag).toContain('loading="lazy"');
    }
    expect(html).toContain('2층입니다');
  });
});
