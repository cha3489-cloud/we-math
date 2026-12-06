import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const read = (path) => readFileSync(resolve(root, path), 'utf8');

describe('daily report documentation', () => {
  it('documents source of truth, field boundary, state flow, mixed version and known limits', () => {
    expect(existsSync(resolve(root, 'docs/daily-report.md'))).toBe(true);
    const doc = read('docs/daily-report.md');
    for (const heading of ['## 기준 데이터', '## 공개·비공개 필드 경계', '## 상태 흐름', '## 체크인당 리포트 하나', '## 혼합 버전 (마이그레이션 먼저)', '## 한계']) {
      expect(doc).toContain(heading);
    }
    expect(doc).toContain('20261207000000_daily_report.sql');
    expect(doc).toContain('session_checkins.id');
    expect(doc).toMatch(/draft → approved → queued → dry_run/);
    expect(doc).toContain('daily_report:<checkin_id>');
    for (const field of ['blocked_note', 'problem_refs', 'next_problem_refs', 'actual_progress', 'next_first_action', 'confirmed_homework']) expect(doc).toContain(field);
    expect(doc).toMatch(/학생당 KST 날짜별 체크인 하나/);
    expect(doc).toMatch(/PGlite는 연결이 하나/);
    expect(doc).toMatch(/실제 발송 아님/);
    // Status read failure fails report actions closed; a source-changed preview is never an approval basis.
    expect(doc).toContain('리포트 상태 확인 실패');
    expect(doc).toMatch(/미리보기가 `source_changed`/);
    expect(doc).toMatch(/개입 기록.*선택 세대/);
  });
});
