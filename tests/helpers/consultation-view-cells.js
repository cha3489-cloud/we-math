// Mirrors private.consultation_cells_json() in 20261219000000_consultation_schedule_page_v1.sql: the
// complete 88-cell grid (weekdays 1–5 at 15:00–21:30, Saturday 11:00–19:30, every 30 minutes) with a
// coarse availability level per cell. overrides: { 'weekday@HH:MM': 'open' | 'few' | 'full' }.
const timeText = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

export function consultationCells(overrides = {}) {
  const rows = [];
  for (let weekday = 1; weekday <= 6; weekday += 1) {
    const [from, to] = weekday === 6 ? [11 * 60, 19 * 60 + 30] : [15 * 60, 21 * 60 + 30];
    for (let m = from; m <= to; m += 30) {
      const start = timeText(m);
      rows.push({ weekday, start_time: start, availability: overrides[`${weekday}@${start}`] || 'open' });
    }
  }
  return rows;
}
