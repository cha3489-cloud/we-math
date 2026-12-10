import { it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

it('publishes the current operating status and academy address', () => {
  const html = readFileSync('index.html', 'utf8');

  expect(html).toContain('병점에서 운영 중');
  expect(html).not.toContain('개원 예정');
  expect(html).toContain('경기도 화성시 병점구 병점서로 21, 상가1동 203호');
  expect(html).toContain('"streetAddress": "병점서로 21, 상가1동 203호 (병점역 센트럴허브시티)"');
  expect(html).not.toMatch(/병점 지역 개원 준비 중|상세 주소 추후 공개|사업자등록번호|계좌번호/);
  expect(html).not.toContain('og-byeongjeom-december-2026.png');
});

it('does not advertise the outdated opening status in social metadata', () => {
  const html = readFileSync('index.html', 'utf8');
  expect(html).not.toContain('og-byeongjeom-december-2026.png');
  expect(html).toContain('병점 개별 관리형 수학');
});
