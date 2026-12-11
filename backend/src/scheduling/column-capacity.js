import { db } from '../database/index.js';

export const maxScheduleColumns = 5;

export function capacityAfterColumnChange(capacity, action, column) {
  return action === 'OPEN' ? Math.max(capacity, column) : Math.min(capacity, column - 1);
}

export function saveDayColumnCapacities(competencyId, slots, userId, stamp) {
  const update = db.prepare('UPDATE service_slots SET current_capacity=?,updated_at=? WHERE id=?');
  const minimumByDate = new Map();
  for (const slot of slots) {
    update.run(slot.capacity, stamp, slot.id);
    minimumByDate.set(slot.service_date, Math.min(slot.capacity, minimumByDate.get(slot.service_date) ?? maxScheduleColumns));
  }
  // The legacy releases table mirrors columns 3 and 4. The current capacity
  // of each shift is authoritative, including for column 5.
  const save = db.prepare(`INSERT INTO schedule_pdf_column_releases
    (competency_id,service_date,third_column_open,fourth_column_open,updated_by,updated_at)
    VALUES (?,?,?,?,?,?) ON CONFLICT(competency_id,service_date) DO UPDATE SET
      third_column_open=excluded.third_column_open,fourth_column_open=excluded.fourth_column_open,
      updated_by=excluded.updated_by,updated_at=excluded.updated_at`);
  const remove = db.prepare('DELETE FROM schedule_pdf_column_releases WHERE competency_id=? AND service_date=?');
  for (const [date, capacity] of minimumByDate) {
    if (capacity >= 3) save.run(competencyId, date, 1, Number(capacity >= 4), userId, stamp);
    else remove.run(competencyId, date);
  }
  return [...minimumByDate].map(([serviceDate, capacity]) => ({
    serviceDate, openColumns: Array.from({ length: capacity }, (_, index) => index + 1)
  }));
}
