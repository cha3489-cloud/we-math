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

  it('makes no Notion or external network calls from pilot code', () => {
    for (const file of PILOT_FILES) {
      const text = read(file);
      expect([file, /notion/i.test(text.replace(/^\s*--.*$/gm, ''))]).toEqual([file, false]);
      expect([file, /fetch\(|http_post|net\.http|pg_net/.test(text)]).toEqual([file, false]);
    }
  });
});
