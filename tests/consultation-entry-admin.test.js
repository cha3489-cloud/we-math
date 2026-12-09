import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { bindConsultationScheduleAdmin } from '../src/portal/consultation-schedule-admin.js';
import { occupancyGrid } from './helpers/schedule-occupancy-grid.js';

// Operator planner → 상담용 시간표: the operator explicitly picks one inquiry and opens the
// consultation page in a new tab. The post-consultation save stays closed for consult_scheduled.
const root = resolve(import.meta.dirname, '..');
const html = readFileSync(resolve(root, 'admin/index.html'), 'utf8');
const start = html.indexOf('<section id=consultationScheduleSection');
const sectionHtml = html.slice(start, html.indexOf('<!-- /consultationScheduleSection -->', start));
const flush = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setTimeout(r, 0)); };
const I1 = '10000000-0000-4000-8000-000000000001';
const I2 = '10000000-0000-4000-8000-000000000002';

async function bindPlanner() {
  const d = new JSDOM(`<main>${sectionHtml}</main>`).window.document;
  const client = { rpc: vi.fn(async (fn) => (fn === 'admin_schedule_planner' ? { data: {
    capacity: 6,
    inquiries: [
      { id: I1, student_name: '가상담비밀', grade: '중2', state: 'consult_scheduled', converted_student_id: null },
      { id: I2, student_name: '나상담비밀', grade: '고1', state: 'consulted', converted_student_id: null },
    ],
    assignments: [], occupancy: occupancyGrid(),
  }, error: null } : { data: null, error: { message: 'unexpected' } })) };
  const controller = bindConsultationScheduleAdmin(d, { client });
  await controller.refresh();
  await flush();
  return { d, client };
}
const chip = (d, id) => d.querySelector(`#scheduleStudentChips [data-inquiry-id="${id}"]`);
const pickBasic = async (d) => {
  for (const [weekday, time] of [[1, '15:00'], [3, '15:00'], [5, '15:00']]) {
    d.querySelector(`#scheduleWeeklyBody td[data-weekday="${weekday}"][data-time="${time}"] button`).click();
  }
  await flush();
};

describe('explicit consultation entry from the operator planner', () => {
  it('opens the consultation page only for the selected inquiry, in a new tab, by fragment UUID and no PII', async () => {
    const { d } = await bindPlanner();
    const link = d.getElementById('scheduleConsultationLink');
    expect(link.tagName).toBe('A');
    expect(link.hidden).toBe(true);
    expect(link.hasAttribute('href')).toBe(false);
    expect(link.textContent).toBe('선택한 상담 학생으로 상담용 시간표 열기');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    chip(d, I1).click();
    await flush();
    expect(link.hidden).toBe(false);
    expect(link.getAttribute('href')).toBe(`../consultation-schedule/#inquiry=${I1}`);
    chip(d, I2).click();
    await flush();
    expect(link.getAttribute('href')).toBe(`../consultation-schedule/#inquiry=${I2}`);
    expect(link.outerHTML).not.toContain('상담비밀');
    expect(link.getAttribute('href')).not.toContain('?');
  });

  it('lists consult_scheduled inquiries but keeps the post-consultation save disabled for them', async () => {
    const { d, client } = await bindPlanner();
    expect(chip(d, I1).textContent).toContain('상담 예약');
    chip(d, I1).click();
    await flush();
    await pickBasic(d);
    expect(d.getElementById('scheduleSave').disabled).toBe(true);
    expect(d.getElementById('scheduleDraftStatus').textContent).toContain('상담용 시간표');
    d.getElementById('scheduleCourse').value = '과정';
    d.getElementById('scheduleUnit').value = '단원';
    d.getElementById('scheduleMixReviewed').checked = true;
    d.getElementById('scheduleAssignmentForm').dispatchEvent(new d.defaultView.Event('submit', { cancelable: true }));
    await flush();
    expect(client.rpc.mock.calls.filter(([fn]) => fn === 'admin_save_schedule_assignment')).toEqual([]);
    // A consulted inquiry keeps the existing post-consultation save.
    chip(d, I2).click();
    await flush();
    await pickBasic(d);
    expect(d.getElementById('scheduleSave').disabled).toBe(false);
  });
});
