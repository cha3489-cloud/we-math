import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { bindConsultationScheduleAdmin } from '../src/portal/consultation-schedule-admin.js';
import { activateAdminView } from '../src/portal/admin-shell.js';

const root = resolve(import.meta.dirname, '..');
const html = readFileSync(resolve(root, 'admin/index.html'), 'utf8');
const start = html.indexOf('<section id=consultationScheduleSection');
const sectionHtml = html.slice(start, html.indexOf('<!-- /consultationScheduleSection -->', start));
const flush = async () => { for (let i=0;i<8;i+=1) await new Promise((r)=>setTimeout(r,0)); };
const deferred = () => { let resolve; const promise = new Promise((r)=>{resolve=r;}); return { promise, resolve }; };
const payload = (name='학생') => ({ capacity: 6, inquiries: [{ id:'i1', student_name:name, grade:'중2', state:'consulted' }], assignments: [], occupancy: [{ weekday:1,start_time:'15:00',confirmed:2,tentative:1,remaining:3,mix:[{label:'중2 · 공통수학 · 함수',count:3}]}] });
function setup(responses=[{ data: payload() }], options={}) {
  const d = new JSDOM(`<main>${sectionHtml}</main>`).window.document;
  const calls=[];
  const client={rpc:vi.fn(async(fn,args)=>{calls.push([fn,args]); const next=responses.length>1?responses.shift():responses[0]; return typeof next==='function'?next(fn,args):next;})};
  let n=0;
  const controller=bindConsultationScheduleAdmin(d,{client,isCurrent:options.isCurrent,newRequestId:()=>`00000000-0000-4000-8000-${String(++n).padStart(12,'0')}`});
  return {d,calls,controller};
}

describe('학습시간 배정 admin view', () => {
  it('is a dedicated admin view with the full weekly table before the inquiry form', () => {
    expect(html).toContain('data-admin-view=consultation-schedule');
    expect(start).toBeGreaterThan(0);
    expect(sectionHtml.indexOf('id=scheduleWeeklyTable')).toBeLessThan(sectionHtml.indexOf('id=scheduleAssignmentForm'));
    const d=new JSDOM(`<button data-admin-view=consultation-schedule></button><section id=consultationScheduleSection hidden></section><section id=adminDashboard></section><h1 id=adminViewTitle></h1>`).window.document;
    expect(activateAdminView(d,'consultation-schedule')).toBe('consultation-schedule');
    expect(d.getElementById('consultationScheduleSection').hidden).toBe(false);
    expect(d.getElementById('adminViewTitle').textContent).toBe('학습시간 배정');
  });

  it('renders server occupancy and remote text safely, then reveals the form only after selection', async () => {
    const ctx=setup([{data:payload('<img src=x onerror=alert(1)>')}]);
    await ctx.controller.refresh();
    expect(ctx.d.querySelectorAll('#scheduleInquiry option')[1].textContent).toContain('<img');
    expect(ctx.d.querySelector('#consultationScheduleSection img')).toBeNull();
    expect(ctx.d.querySelector('[data-weekday="1"][data-time="15:00"]').textContent).toContain('확정 2');
    expect(ctx.d.querySelector('[data-weekday="1"][data-time="15:00"]').textContent).toContain('중2 · 공통수학 · 함수');
    expect(ctx.d.getElementById('scheduleAssignmentForm').hidden).toBe(true);
    ctx.d.getElementById('scheduleInquiry').value='i1';
    ctx.d.getElementById('scheduleInquiry').dispatchEvent(new ctx.d.defaultView.Event('change'));
    expect(ctx.d.getElementById('scheduleAssignmentForm').hidden).toBe(false);
  });

  it('publishes only the newest refresh and suppresses stale errors', async () => {
    const slow=deferred();
    const ctx=setup([()=>slow.promise,{data:payload('최신')}]);
    const first=ctx.controller.refresh();
    await ctx.controller.refresh();
    slow.resolve({error:{message:'오래된 실패'}});
    await first;
    expect(ctx.d.getElementById('scheduleInquiry').textContent).toContain('최신');
    expect(ctx.d.getElementById('scheduleError').textContent).toBe('');
  });

  it('validates mix review, saves with CAS/request id, and refreshes server truth after commit', async () => {
    const assigned={...payload(),assignments:[{id:'a1',inquiry_id:'i1',course_title:'중2 수학',unit_title:'함수',mode:'basic',status:'consulting',mix_reviewed:true,revision:1,slots:[{weekday:1,start_time:'15:00',end_time:'17:00'},{weekday:3,start_time:'17:00',end_time:'19:00'},{weekday:5,start_time:'20:00',end_time:'22:00'}]}]};
    const ctx=setup([{data:payload()},{data:{result:'saved'}},{data:assigned}]);
    await ctx.controller.refresh();
    const d=ctx.d; d.getElementById('scheduleInquiry').value='i1'; d.getElementById('scheduleInquiry').dispatchEvent(new d.defaultView.Event('change'));
    d.getElementById('scheduleCourse').value='중2 수학'; d.getElementById('scheduleUnit').value='함수';
    [...d.querySelectorAll('[data-slot-weekday]')].forEach((el,i)=>{el.value=['1','3','5'][i];});
    [...d.querySelectorAll('[data-slot-time]')].forEach((el,i)=>{el.value=['15:00','17:00','20:00'][i];});
    d.querySelector('[data-slot-time]').dispatchEvent(new d.defaultView.Event('change'));
    expect(d.querySelectorAll('.schedule-current-target')).toHaveLength(12);
    d.getElementById('scheduleAssignmentForm').dispatchEvent(new d.defaultView.Event('submit',{bubbles:true,cancelable:true})); await flush();
    expect(ctx.calls.filter(([fn])=>fn==='admin_save_schedule_assignment')).toHaveLength(0);
    expect(d.getElementById('scheduleResult').textContent).toContain('과정 구성');
    d.getElementById('scheduleMixReviewed').checked=true;
    d.getElementById('scheduleAssignmentForm').dispatchEvent(new d.defaultView.Event('submit',{bubbles:true,cancelable:true})); await flush();
    const save=ctx.calls.find(([fn])=>fn==='admin_save_schedule_assignment');
    expect(save[1]).toMatchObject({p_inquiry_id:'i1',p_expected_revision:0,p_mode:'basic',p_status:'consulting',p_mix_reviewed:true});
    expect(save[1].p_request_id).toMatch(/^00000000-/);
    expect(d.getElementById('scheduleResult').textContent).toContain('저장했습니다');
    expect(d.getElementById('scheduleMixReviewed').checked).toBe(false);
    expect(d.querySelectorAll('.schedule-current-target').length).toBeGreaterThan(0);
  });

  it('re-enables save after an in-flight save settles while the operator is on another view', async () => {
    const pending=deferred(); let current=true;
    const ctx=setup([{data:payload()},()=>pending.promise,{data:payload()}],{isCurrent:()=>current});
    await ctx.controller.refresh();
    const d=ctx.d; d.getElementById('scheduleInquiry').value='i1'; d.getElementById('scheduleInquiry').dispatchEvent(new d.defaultView.Event('change'));
    d.getElementById('scheduleCourse').value='중2 수학'; d.getElementById('scheduleUnit').value='함수'; d.getElementById('scheduleMixReviewed').checked=true;
    d.getElementById('scheduleAssignmentForm').dispatchEvent(new d.defaultView.Event('submit',{bubbles:true,cancelable:true}));
    await flush(); expect(d.getElementById('scheduleSave').disabled).toBe(true);
    current=false; pending.resolve({data:{result:'saved'}}); await flush();
    expect(d.getElementById('scheduleSave').disabled).toBe(false);
    current=true; await ctx.controller.refresh();
    expect(d.getElementById('scheduleSave').disabled).toBe(false);
  });

  it('gives each time input a distinct accessible label and 44px mobile target contract', () => {
    expect(sectionHtml).toContain('요일 1 시작<input data-slot-time');
    expect(sectionHtml).toContain('요일 2 시작<input data-slot-time');
    expect(sectionHtml).toContain('요일 3 시작<input data-slot-time');
    const css=readFileSync(resolve(root,'src/portal/portal.css'),'utf8');
    expect(css).toMatch(/\.schedule-planner (?:button|input|select)[^{]*\{[^}]*min-height:44px/);
  });

  it('uses DOM text APIs and contains no unsafe innerHTML sink', () => {
    const source=readFileSync(resolve(root,'src/portal/consultation-schedule-admin.js'),'utf8');
    expect(source).not.toMatch(/\.innerHTML\s*=/);
    expect(source).toContain('textContent');
  });
});
