const toMinutes = (value) => {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value || ''));
  if (!match) return NaN;
  return Number(match[1]) * 60 + Number(match[2]);
};
const timeText = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

export function assignmentSlots(mode, input) {
  const rows = Array.isArray(input) ? input.map((row) => ({ weekday: Number(row.weekday), start_time: String(row.start_time || '') })) : [];
  if (mode === 'basic') {
    if (rows.length !== 3 || new Set(rows.map((r) => r.weekday)).size !== 3 || rows.some((r) => r.weekday < 1 || r.weekday > 5)) {
      throw new Error('기본 관리는 서로 다른 평일 3일을 선택해야 합니다.');
    }
  } else if (mode === 'intensive') {
    const weekdays = rows.filter((r) => r.weekday >= 1 && r.weekday <= 5);
    const saturday = rows.filter((r) => r.weekday === 6);
    if (rows.length !== 3 || new Set(rows.map((r) => r.weekday)).size !== 3 || weekdays.length !== 2 || saturday.length !== 1) {
      throw new Error('집중 관리는 서로 다른 평일 2일과 토요일을 선택해야 합니다.');
    }
  } else throw new Error('관리 방식을 선택해 주세요.');
  return rows.map((row) => {
    const start = toMinutes(row.start_time);
    if (!Number.isFinite(start) || start % 30 !== 0) throw new Error('시작 시각은 30분 단위로 선택해 주세요.');
    const duration = mode === 'intensive' && row.weekday === 6 ? 180 : 120;
    const min = row.weekday === 6 ? 11 * 60 : 15 * 60;
    const max = row.weekday === 6 ? 20 * 60 : 22 * 60;
    if (start < min || start + duration > max) throw new Error('선택한 시간이 학원 운영 시간 밖입니다.');
    return { ...row, end_time: timeText(start + duration) };
  });
}

export function weeklyTableModel(occupancy, targetSlots = []) {
  const times = [];
  for (let minute = 11 * 60; minute < 22 * 60; minute += 30) times.push(timeText(minute));
  const map = new Map((Array.isArray(occupancy) ? occupancy : []).map((row) => [`${row.weekday}:${row.start_time}`, row]));
  const targets = Array.isArray(targetSlots) ? targetSlots : [];
  return {
    times,
    cell(weekday, time) {
      const minute = toMinutes(time);
      const open = weekday === 6 ? minute >= 11 * 60 && minute < 20 * 60 : minute >= 15 * 60 && minute < 22 * 60;
      const source = map.get(`${weekday}:${time}`) || {};
      const current = targets.some((slot) => Number(slot.weekday) === weekday && toMinutes(slot.start_time) <= minute && toMinutes(slot.end_time) > minute);
      const mix = Array.isArray(source.mix) ? source.mix : [];
      return {
        open, current,
        confirmed: Number.isInteger(source.confirmed) ? source.confirmed : 0,
        tentative: Number.isInteger(source.tentative) ? source.tentative : 0,
        remaining: Number.isInteger(source.remaining) ? source.remaining : (open ? 6 : 0),
        mixText: mix.map((entry) => `${entry.label} ${entry.count}`).join(', '),
      };
    },
  };
}

export function scheduleErrorCopy(error) {
  const message = String(error?.message || '');
  if (message.includes('schedule capacity exceeded')) return '학원 동시 정원 6명을 초과합니다. 다른 시간을 선택해 주세요.';
  if (message.includes('schedule assignment changed')) return '다른 관리자가 먼저 변경했습니다. 최신 시간표를 다시 확인해 주세요.';
  if (message.includes('course mix review required')) return '현재 과정 구성을 확인하고 과정 구성 확인란에 체크해 주세요.';
  if (message.includes('admin required')) return '관리자 권한이 필요합니다. 다시 로그인해 주세요.';
  return message || '저장하지 못했습니다.';
}
