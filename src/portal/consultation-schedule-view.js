// 상담용 시간표 — client contract for public.consultation_schedule_view_v1 /
// public.consultation_save_candidate_v1. The consultation surface sees only coarse per-cell
// availability (open/few/full, the target's own candidate already excluded by the server) and the
// selected inquiry's own candidate. No name, contact, grade, course, status, id, count or mix label is
// part of this contract; any extra or malformed key fails closed. The server stays the authority.
import { assignmentSlots, isStartAllowed, slotDuration } from './consultation-schedule.js';

export const VIEW_VERSION = 'consultation_schedule_view.v1';
export const AVAILABILITY_LABELS = Object.freeze({ open: '가능', few: '마감 임박', full: '마감', unknown: '확인 불가' });
const LEVELS = ['open', 'few', 'full'];
const VIEW_KEYS = ['candidate', 'cells', 'version'];
const CELL_KEYS = ['availability', 'start_time', 'weekday'];
const CANDIDATE_KEYS = ['counted', 'editable', 'mode', 'revision', 'slots'];
const SLOT_KEYS = ['end_time', 'start_time', 'weekday'];
const SAVE_KEYS = ['candidate', 'result', 'version'];
const GRID_SIZE = 5 * 14 + 18;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const plainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const exactKeys = (value, keys) => {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
};
const toMinutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
const timeText = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const isGridCell = (weekday, time) => {
  if (!Number.isInteger(weekday) || typeof time !== 'string' || !/^\d{2}:\d{2}$/.test(time)) return false;
  const minute = toMinutes(time);
  if (minute % 30 !== 0 || timeText(minute) !== time) return false;
  if (weekday === 6) return minute >= 11 * 60 && minute <= 19 * 60 + 30;
  return weekday >= 1 && weekday <= 5 && minute >= 15 * 60 && minute <= 21 * 60 + 30;
};
const cellKey = (weekday, time) => `${weekday}@${time}`;
const slotKey = (slots) => JSON.stringify([...slots].map((s) => [s.weekday, s.start_time, s.end_time]).sort((a, b) => a[0] - b[0]));

// Stored candidate slots: exact keys, integer weekdays, the shared slot domain and derived end times.
function canonicalSlots(mode, slots) {
  if (!Array.isArray(slots) || !slots.every((slot) => plainObject(slot) && exactKeys(slot, SLOT_KEYS)
    && Number.isInteger(slot.weekday) && typeof slot.start_time === 'string')) return false;
  let derived;
  try { derived = assignmentSlots(mode, slots); } catch { return false; }
  return slotKey(slots) === slotKey(derived);
}
// null (no candidate), the candidate, or undefined (malformed → whole view rejected).
function canonicalCandidate(value) {
  if (value === null) return null;
  if (!plainObject(value) || !exactKeys(value, CANDIDATE_KEYS) || !Number.isInteger(value.revision) || value.revision <= 0
    || typeof value.editable !== 'boolean' || typeof value.counted !== 'boolean' || !canonicalSlots(value.mode, value.slots)) return undefined;
  return value;
}

// { cells: Map(weekday@HH:MM → level), candidate } or null. A partial, duplicated or decorated grid is
// never accepted.
export function canonicalConsultationView(data) {
  if (!plainObject(data) || !exactKeys(data, VIEW_KEYS) || data.version !== VIEW_VERSION
    || !Array.isArray(data.cells) || data.cells.length !== GRID_SIZE) return null;
  const cells = new Map();
  for (const cell of data.cells) {
    if (!plainObject(cell) || !exactKeys(cell, CELL_KEYS) || !isGridCell(cell.weekday, cell.start_time) || !LEVELS.includes(cell.availability)) return null;
    const key = cellKey(cell.weekday, cell.start_time);
    if (cells.has(key)) return null;
    cells.set(key, cell.availability);
  }
  const candidate = canonicalCandidate(data.candidate);
  if (candidate === undefined) return null;
  return { cells, candidate };
}

// The worst level across every 30-minute cell of the start's automatic interval (Mon–Fri 120,
// Saturday 180 minutes); 'unknown' for an illegal start, a missing view or a missing cell.
export function startAvailability(view, weekday, time) {
  if (!view || !isStartAllowed(weekday, time)) return 'unknown';
  let worst = 0;
  const start = toMinutes(time);
  for (let minute = start; minute < start + slotDuration(weekday); minute += 30) {
    const level = view.cells.get(cellKey(weekday, timeText(minute)));
    if (!level) return 'unknown';
    worst = Math.max(worst, LEVELS.indexOf(level));
  }
  return LEVELS[worst];
}

// '#inquiry=<uuid>' and nothing else. Any other fragment — extra parameters included — is ignored.
export function readConsultationFragment(hash) {
  const match = /^#inquiry=([0-9A-Fa-f-]{36})$/.exec(typeof hash === 'string' ? hash : '');
  return match && UUID.test(match[1]) ? match[1].toLowerCase() : '';
}

// intent: { expected, mode, slots: [{ weekday, start_time }] }. The candidate proves it only when it is
// the editable, counted row written by exactly this save (revision expected + 1), same mode and slots.
export function candidateMatchesIntent(candidate, intent) {
  if (!plainObject(candidate) || !canonicalCandidate(candidate) || !plainObject(intent) || !Number.isInteger(intent.expected)) return false;
  let expected;
  try { expected = assignmentSlots(intent.mode, intent.slots); } catch { return false; }
  return candidate.revision === intent.expected + 1 && candidate.mode === intent.mode
    && candidate.editable === true && candidate.counted === true && slotKey(candidate.slots) === slotKey(expected);
}

export function validCandidateSaveEnvelope(data, intent) {
  return plainObject(data) && exactKeys(data, SAVE_KEYS) && data.version === VIEW_VERSION && data.result === 'saved'
    && candidateMatchesIntent(data.candidate, intent);
}
