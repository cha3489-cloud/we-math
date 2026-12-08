import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const docs = () => readFileSync(resolve(import.meta.dirname, '../docs/individual-recurring-schedules.md'), 'utf8');
describe('individual recurring schedules runbook', () => {
  it('documents modes, tick horizon, capacity, safe updates and the manual one-off boundary', () => {
    const text = docs();
    for (const phrase of ['기본', '집중', '오늘·내일', '동시 정원 6명', 'CAS', '임시·보강', '한 트랜잭션', '휴원·퇴원', '복학', '20261213000000_individual_recurring_schedules.sql']) {
      expect(text).toContain(phrase);
    }
  });
});
