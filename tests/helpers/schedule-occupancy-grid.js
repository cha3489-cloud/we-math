// Mirrors private.schedule_occupancy_json() in 20261208500000_consultation_schedule_planner.sql:
// the complete unique grid of weekdays 1–5 at 15:00–21:30 and Saturday at 11:00–19:30, every
// 30 minutes, ordered by weekday then start time. Overrides are [weekday, start, confirmed,
// tentative, mix?] tuples; remaining follows the server rule greatest(0, capacity - confirmed - tentative).
const timeText = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

export function occupancyGrid(overrides = [], capacity = 6) {
  const byKey = new Map(overrides.map(([weekday, start, confirmed, tentative, mix = []]) => [`${weekday}@${start}`, { confirmed, tentative, mix }]));
  const rows = [];
  for (let weekday = 1; weekday <= 6; weekday += 1) {
    const [from, to] = weekday === 6 ? [11 * 60, 19 * 60 + 30] : [15 * 60, 21 * 60 + 30];
    for (let minute = from; minute <= to; minute += 30) {
      const start = timeText(minute);
      const { confirmed = 0, tentative = 0, mix = [] } = byKey.get(`${weekday}@${start}`) || {};
      rows.push({ weekday, start_time: start, confirmed, tentative, remaining: Math.max(0, capacity - confirmed - tentative), mix });
    }
  }
  return rows;
}
