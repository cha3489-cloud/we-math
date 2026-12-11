import { it, expect } from 'vitest';
import { existsSync, readFileSync, statSync } from 'node:fs';

const html = readFileSync('index.html', 'utf8');
const css = readFileSync('src/style.css', 'utf8');

it('places the promo main video in the homepage hero with a poster and captions-safe controls', () => {
  const hero = html.slice(html.indexOf('id="home"'), html.indexOf('<!-- ── TRUST BAR'));
  expect(hero).toContain('<video');
  expect(hero).toContain('/video/sequence-math-promo.mp4');
  expect(hero).toContain('poster="/video/sequence-math-promo-poster.jpg"');
  expect(hero).toContain('controls');
  expect(hero).toContain('playsinline');
  expect(hero).toContain('preload="metadata"');
  expect(hero).not.toMatch(/\sautoplay/);
  expect(hero).toContain('aria-label=');
});

it('ships the video assets under the Pages file-size limit', () => {
  for (const p of ['public/video/sequence-math-promo.mp4', 'public/video/sequence-math-promo-poster.jpg']) {
    expect(existsSync(p)).toBe(true);
    expect(statSync(p).size).toBeLessThan(25 * 1024 * 1024);
  }
});

it('keeps the video visible on mobile instead of hiding the hero-right column', () => {
  const mobile = css.slice(css.indexOf('@media (max-width: 900px)'));
  expect(mobile).not.toMatch(/\.hero-right\s*\{\s*display:\s*none/);
  expect(css).toContain('.hero-video');
  expect(mobile).toMatch(/\.hero-right\s*\{\s*order:\s*-1/);
});
