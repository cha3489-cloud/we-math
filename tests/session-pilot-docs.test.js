import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const read = (path) => readFileSync(resolve(root, path), 'utf8');
const PILOT_FILES = ['src/portal/session-pilot.js', 'src/portal/session-pilot-admin.js', 'src/tablet/session-pilot-view.js', 'supabase/migrations/20261116000000_session_pilot.sql'];

describe('session pilot documentation and boundaries', () => {
  it('documents rollout, data model, metrics and the future summary-only export boundary', () => {
    expect(existsSync(resolve(root, 'docs/session-pilot.md'))).toBe(true);
    const doc = read('docs/session-pilot.md');
    for (const heading of ['## 기본값과 켜기/끄기', '## 학생 체크인', '## 학생 체크아웃', '## 개입 대기열 우선순위', '## 데이터·보안', '## 지표 (집계만)', '## 향후 Notion 요약 내보내기 경계', '## 롤백']) {
      expect(doc).toContain(heading);
    }
    expect(doc).toContain('20261116000000_session_pilot.sql');
    expect(doc).toMatch(/반복 막힘.*재풀이 실패.*미완료/s);
    expect(doc).toMatch(/이 MVP는 Notion을 호출하지 않/);
  });

  it('documents the check-in duration as client-reported, non-authoritative telemetry', () => {
    const doc = read('docs/session-pilot.md');
    expect(doc).toContain('client_reported_checkin_seconds');
    expect(doc).not.toContain('checkin_duration_seconds');
    expect(doc).toMatch(/기기 보고값/);
    expect(doc).toMatch(/서버가 측정한 값이 아닙니다/);
    expect(doc).not.toMatch(/서버(가|에서) 측정한 (체크인 )?소요/);
  });

  it('states honestly that duplicate protection was not tested from separate DB connections', () => {
    const doc = read('docs/session-pilot.md');
    expect(doc).toContain('### 동시 요청 검증의 한계');
    expect(doc).toMatch(/PGlite는 연결이 하나/);
    expect(doc).toMatch(/별도 연결에서 동시에 보낸 요청은 테스트하지 않았습니다/);
    expect(doc).toMatch(/for update/);
    expect(doc).toMatch(/unique/);
    expect(doc).toMatch(/운영 적용 전에 실제 Postgres/);
  });

  it('makes no Notion or external network calls from pilot code', () => {
    for (const file of PILOT_FILES) {
      const text = read(file);
      expect([file, /notion/i.test(text.replace(/^\s*--.*$/gm, ''))]).toEqual([file, false]);
      expect([file, /fetch\(|http_post|net\.http|pg_net/.test(text)]).toEqual([file, false]);
    }
  });
});
