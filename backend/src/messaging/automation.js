import dayjs from 'dayjs';
import { db, now } from '../database/index.js';
import { buildSchedulePdf } from './schedule-pdf.js';
import {
  advanceExpiredMarkingTurn, getWhatsAppStatus, notifyCurrentMarkingTurn,
  sendMarkingSchedule, sendWhatsAppDocument, sendWhatsAppText
} from './whatsapp.js';
import { ensureCompetencySchedule, generateNextMonthSchedule, generateOrdinaryAssignments } from '../scheduling/monthly.js';

const weekdayNames = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
const readSetting = (key) => db.prepare('SELECT value FROM system_settings WHERE key=?').get(key)?.value ?? '';
const writeSetting = (key, value, userId = null) => db.prepare(`INSERT INTO system_settings (key,value,updated_by,updated_at) VALUES (?,?,?,?)
  ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_by=excluded.updated_by,updated_at=excluded.updated_at`).run(key, String(value), userId, now());

export function getAutomationSettings() {
  return {
    dailyEnabled: readSetting('automation_daily_enabled') === '1',
    dailyTime: readSetting('automation_daily_time') || '18:00',
    monthlyEnabled: readSetting('automation_monthly_enabled') === '1',
    monthlyDay: Number(readSetting('automation_monthly_day') || 25),
    monthlyTime: readSetting('automation_monthly_time') || '07:00',
    markingReminderEnabled: readSetting('automation_marking_reminder_enabled') !== '0',
    markingReminderMinutes: Number(readSetting('automation_marking_reminder_minutes') || 60),
    lastMarkingReminderAt: readSetting('automation_last_marking_reminder_at') || null,
    lastDailyRun: readSetting('automation_last_daily_run') || null,
    lastMonthlyRun: readSetting('automation_last_monthly_run') || null,
    lastMonthlyQueueStarted: readSetting('automation_last_monthly_queue_started') || null,
    activeMarkingColumn: Number(readSetting('bot_active_marking_column') || 2)
  };
}

export function saveAutomationSettings(input, userId) {
  const previous = getAutomationSettings();
  const dailyChanged = previous.dailyEnabled !== input.dailyEnabled || previous.dailyTime !== input.dailyTime;
  const monthlyChanged = previous.monthlyEnabled !== input.monthlyEnabled || previous.monthlyDay !== input.monthlyDay || previous.monthlyTime !== input.monthlyTime;
  writeSetting('automation_daily_enabled', input.dailyEnabled ? '1' : '0', userId);
  writeSetting('automation_daily_time', input.dailyTime, userId);
  writeSetting('automation_monthly_enabled', input.monthlyEnabled ? '1' : '0', userId);
  writeSetting('automation_monthly_day', input.monthlyDay, userId);
  writeSetting('automation_monthly_time', input.monthlyTime, userId);
  writeSetting('automation_marking_reminder_enabled', input.markingReminderEnabled ? '1' : '0', userId);
  writeSetting('automation_marking_reminder_minutes', input.markingReminderMinutes, userId);
  if (dailyChanged) writeSetting('automation_last_daily_run', '', userId);
  if (monthlyChanged) writeSetting('automation_last_monthly_run', '', userId);
  return getAutomationSettings();
}

function scheduleRows(competencyId, empty = false) {
  return db.prepare(`SELECT s.*,COUNT(a.id) confirmed_count,
      (SELECT GROUP_CONCAT(name, ' | ') FROM (SELECT m.rank || ' ' || m.operational_name || COALESCE(' (' || NULLIF(TRIM(a2.display_prefix),'') || ')', '') name
       FROM assignments a2 JOIN members m ON m.id=a2.member_id WHERE a2.service_slot_id=s.id
       AND a2.status='CONFIRMED' ORDER BY a2.position_number)) members
    FROM service_slots s LEFT JOIN assignments a ON a.service_slot_id=s.id AND a.status='CONFIRMED'
    WHERE s.competency_id=? GROUP BY s.id
    ORDER BY s.service_date,CASE s.period WHEN 'DIURNO' THEN 0 ELSE 1 END`).all(competencyId).map((row) => ({
      ...row,
      confirmed_count: empty ? 0 : Number(row.confirmed_count),
      available_positions: empty ? row.current_capacity : row.current_capacity - Number(row.confirmed_count),
      members: empty || !row.members ? [] : row.members.split(' | ')
    }));
}

function eligibleMembers() {
  return db.prepare(`SELECT m.id,m.seniority_position,d.deadline_at
    FROM members m JOIN marking_deadlines d ON d.member_id=m.id
    WHERE m.seniority_position IS NOT NULL AND m.active=1 AND m.operational_status IN ('ACTIVE','VACATION','LEAVE')
      AND m.authorization_status='AUTHORIZED' ORDER BY m.seniority_position`).all();
}

function rebaseDeadlinesForRound(userId, deadlineDate = null) {
  const members = eligibleMembers();
  if (!members.length || members.some((member) => !member.deadline_at)) return false;
  const current = dayjs();
  let previous = null;
  const rebased = [];
  const fixedDate = deadlineDate ? dayjs(deadlineDate).startOf('day') : null;
  if (fixedDate && !fixedDate.isValid()) return false;
  for (const member of members) {
    const template = dayjs(member.deadline_at);
    let candidate = (fixedDate ?? current.startOf('day')).hour(template.hour()).minute(template.minute()).second(0).millisecond(0);
    if (!fixedDate && !previous && !candidate.isAfter(current)) candidate = candidate.add(1, 'day');
    while (!fixedDate && previous && !candidate.isAfter(previous)) candidate = candidate.add(1, 'day');
    if (previous && !candidate.isAfter(previous)) return false;
    rebased.push({ id: member.id, deadlineAt: candidate.toISOString() });
    previous = candidate;
  }
  const update = db.prepare('UPDATE marking_deadlines SET deadline_at=?,updated_by=?,updated_at=? WHERE member_id=?');
  db.transaction(() => {
    for (const item of rebased) update.run(item.deadlineAt, userId, now(), item.id);
  })();
  return true;
}

function openPreparedMarkingSequence(competency, administratorId, skipExpired = false) {
  const members = eligibleMembers().filter((member) => !skipExpired || dayjs(member.deadline_at).isAfter(dayjs()));
  if (!administratorId || !members.length || members.some((member) => !member.deadline_at)) return false;
  for (let index = 1; index < members.length; index += 1) {
    if (new Date(members[index].deadline_at) <= new Date(members[index - 1].deadline_at)) return false;
  }
  if (new Date(members[0].deadline_at) <= new Date()) return false;
  const stamp = now();
  db.transaction(() => {
    db.prepare('UPDATE marking_turns SET active=0,closed_at=? WHERE active=1').run(stamp);
    db.prepare('INSERT INTO marking_turns (member_id,deadline_at,active,created_by,created_at) VALUES (?,?,1,?,?)')
      .run(members[0].id, members[0].deadline_at, administratorId, stamp);
  })();
  writeSetting('bot_active_competency_id', competency.id, administratorId);
  return true;
}

export async function startColumnMarkingRound({ competencyId, column, userId = null, reason = 'COLUMN_OPEN', rebaseDeadlines = true, startsAt = null, deadlineDate = null,
  useSavedSchedule = false }, delivery = { getStatus: getWhatsAppStatus, sendSchedule: sendMarkingSchedule, notify: notifyCurrentMarkingTurn }) {
  if (delivery.getStatus().status !== 'CONNECTED') return { started: false, reason: 'WhatsApp desconectado.' };
  const competency = db.prepare('SELECT * FROM competencies WHERE id=?').get(competencyId);
  if (!competency) return { started: false, reason: 'Mês não encontrado.' };
  const administratorId = userId || db.prepare(`SELECT id FROM users WHERE role='ADMIN' AND active=1 ORDER BY id LIMIT 1`).get()?.id;
  if (!administratorId) return { started: false, reason: 'Administrador não encontrado.' };
  if (useSavedSchedule) {
    if (!competency.generated_at || competency.status === 'HOMOLOGATED') return { started: false, reason: 'Escolha uma escala já gerada e não homologada para iniciar a fila.' };
    if (db.prepare('SELECT 1 FROM marking_turns WHERE active=1 LIMIT 1').get()) return { started: false, reason: 'Já existe uma fila aberta ou programada. Consulte /cronograma. Para substituir a fila, use iniciar cronograma com data e coluna.' };
    if (![2, 3, 4, 5].includes(column)) return { started: false, reason: 'Coluna inválida no cronograma.' };
    if (column > 2 && !db.prepare('SELECT 1 FROM service_slots WHERE competency_id=? AND current_capacity>=? LIMIT 1').get(competency.id, column)) {
      return { started: false, reason: `A ${column}ª coluna ainda não está aberta nesse mês.` };
    }
    const members = eligibleMembers();
    if (!members.length) return { started: false, reason: 'Preencha o cronograma com datas e horários na página Antiguidade.' };
    const first = dayjs(members[0].deadline_at);
    const start = first.startOf('day').hour(6).minute(0).second(0).millisecond(0);
    if (!first.isValid() || members.some((member, index) => {
      const deadline = dayjs(member.deadline_at);
      return !deadline.isValid() || deadline.format('YYYY-MM-DD') !== first.format('YYYY-MM-DD')
        || !deadline.isAfter(start) || (index > 0 && !deadline.isAfter(dayjs(members[index - 1].deadline_at)));
    })) return { started: false, reason: 'Os prazos do cronograma precisam estar em ordem crescente, após as 06h e no mesmo dia. Ajuste a página Antiguidade.' };
    if (!members.some((member) => dayjs(member.deadline_at).isAfter(dayjs()))) return { started: false, reason: 'Todos os prazos do cronograma já venceram. Atualize as datas e os horários na Antiguidade.' };
    startsAt = start.toISOString();
    rebaseDeadlines = false;
  }
  if (rebaseDeadlines && !rebaseDeadlinesForRound(administratorId, deadlineDate)) return { started: false, reason: 'Os horários precisam estar preenchidos, em ordem crescente e dentro do mesmo dia.' };
  if (!openPreparedMarkingSequence(competency, administratorId, useSavedSchedule)) return { started: false, reason: 'Não foi possível abrir a fila.' };
  if (useSavedSchedule) writeSetting('bot_active_selection_month', dayjs().format('YYYY-MM'), administratorId);
  const scheduledStart = startsAt && dayjs(startsAt).isAfter(dayjs()) ? dayjs(startsAt).toISOString() : '';
  writeSetting('bot_active_marking_column', column, administratorId);
  writeSetting('bot_marking_round_starts_at', scheduledStart, administratorId);
  writeSetting('automation_last_marking_reminder_at', '', administratorId);
  let schedule = { sent: false };
  let reminder = false;
  try { schedule = await delivery.sendSchedule({ competencyId: competency.id, column, started: true, startsAt: scheduledStart || null }); }
  catch (error) { console.warn('Fila iniciada, mas o cronograma não foi enviado:', error.message); }
  if (!scheduledStart) {
    try { reminder = await delivery.notify(); }
    catch (error) { console.warn('Fila iniciada, mas a chamada não foi enviada:', error.message); }
  }
  writeSetting(`marking_round_${competency.id}_${column}`, `${reason}:${now()}`, administratorId);
  return { started: true, scheduled: Boolean(scheduledStart), startsAt: scheduledStart || null, scheduleSent: schedule.sent, reminderSent: reminder, column };
}

function tomorrowScheduleMessage(serviceDate) {
  const slots = db.prepare(`SELECT * FROM service_slots WHERE service_date=?
    ORDER BY CASE period WHEN 'DIURNO' THEN 0 ELSE 1 END`).all(serviceDate);
  if (!slots.length) return `*ESCALA DE AMANHÃ — ${dayjs(serviceDate).format('DD/MM/YYYY')}*\n\nNenhum horário cadastrado.`;
  const sections = slots.map((slot) => {
    const assignments = db.prepare(`SELECT a.position_number,a.display_prefix,m.rank,m.operational_name
      FROM assignments a JOIN members m ON m.id=a.member_id
      WHERE a.service_slot_id=? AND a.status='CONFIRMED' ORDER BY a.position_number`).all(slot.id);
    const names = new Map(assignments.map((assignment) => [assignment.position_number, `${assignment.rank} ${assignment.operational_name}${assignment.display_prefix ? ` (${assignment.display_prefix})` : ''}`]));
    const lines = Array.from({ length: slot.current_capacity }, (_, index) => `${index + 1}. ${names.get(index + 1) ?? 'VAGA'}`);
    const period = slot.period === 'DIURNO' ? 'DIA — 07h às 19h' : 'NOITE — 19h às 07h';
    return `*${period}*\n${lines.join('\n')}`;
  });
  const date = dayjs(serviceDate);
  return `*ESCALA DE AMANHÃ — ${date.format('DD/MM/YYYY')}*\n${weekdayNames[date.day()].toUpperCase()}\n\n${sections.join('\n\n')}`;
}

export async function sendDailySchedule({ force = false } = {}) {
  if (getWhatsAppStatus().status !== 'CONNECTED') return { sent: false, reason: 'WhatsApp desconectado.' };
  const todayKey = dayjs().format('YYYY-MM-DD');
  if (!force && readSetting('automation_last_daily_run') === todayKey) return { sent: false, reason: 'A escala de amanhã já foi enviada hoje.' };
  const tomorrow = dayjs().add(1, 'day');
  const { competency } = ensureCompetencySchedule(tomorrow);
  generateOrdinaryAssignments({ competencyId: competency.id, reason: 'Preparação automática da escala diária' });
  await sendWhatsAppText(tomorrowScheduleMessage(tomorrow.format('YYYY-MM-DD')));
  writeSetting('automation_last_daily_run', todayKey);
  return { sent: true };
}

export async function sendMonthlyOpening({ force = false, advance = false, confirmOrdinaryReset = false, groupJid } = {}) {
  if (getWhatsAppStatus().status !== 'CONNECTED') return { sent: false, reason: 'WhatsApp desconectado.' };
  const nextMonth = dayjs().add(1, 'month').startOf('month');
  const advancedGeneration = advance
    ? generateNextMonthSchedule({ confirmOrdinaryReset, reason: 'Geração ou regeneração do próximo mês solicitada pelo grupo' })
    : null;
  const competency = advancedGeneration?.competency ?? ensureCompetencySchedule(nextMonth).competency;
  const monthKey = `${competency.year}-${String(competency.month).padStart(2, '0')}`;
  if (!force && readSetting('automation_last_monthly_run') === monthKey) return { sent: false, reason: 'A abertura do próximo mês já foi enviada.' };
  const firstOpening = readSetting('automation_last_monthly_run') !== monthKey;
  const administrator = db.prepare(`SELECT id FROM users WHERE role='ADMIN' AND active=1 ORDER BY id LIMIT 1`).get();
  if (administrator && firstOpening && advancedGeneration?.action !== 'REGENERATE') {
    const stamp = now();
    db.transaction(() => {
      db.prepare('DELETE FROM schedule_pdf_column_releases WHERE competency_id=?').run(competency.id);
      db.prepare('UPDATE service_slots SET minimum_required=2,normal_capacity=2,current_capacity=2,updated_at=? WHERE competency_id=?').run(stamp, competency.id);
    })();
  }
  const generation = advancedGeneration ?? generateOrdinaryAssignments({
      competencyId: competency.id,
      userId: administrator?.id ?? null,
      reason: 'Geração e publicação do próximo mês no WhatsApp'
    });
  const pdf = await buildSchedulePdf({ competency, slots: scheduleRows(competency.id) });
  await sendWhatsAppDocument({
    groupJid,
    buffer: pdf,
    fileName: `escala-${monthKey}.pdf`,
    caption: `*ESCALA — ${competency.name.toUpperCase()}*\n\nServiços ordinários em preto; vagas restantes serão preenchidas como extras.`
  });
  writeSetting('automation_last_monthly_run', monthKey);
  return { sent: true, sequenceStarted: false, competency, generation };
}

export async function sendMarkingReminder({ force = false } = {}) {
  const settings = getAutomationSettings();
  if (!settings.markingReminderEnabled) return { sent: false, reason: 'Lembrete de vagas desativado.' };
  if (getWhatsAppStatus().status !== 'CONNECTED') return { sent: false, reason: 'WhatsApp desconectado.' };
  if (!db.prepare('SELECT id FROM marking_turns WHERE active=1 LIMIT 1').get()) return { sent: false, reason: 'Não há uma vez de marcação aberta.' };
  if (!force && settings.lastMarkingReminderAt && dayjs().diff(dayjs(settings.lastMarkingReminderAt), 'minute', true) < settings.markingReminderMinutes) {
    return { sent: false, reason: 'O próximo lembrete ainda não está no horário.' };
  }
  return { sent: await notifyCurrentMarkingTurn() };
}

let automationRunning = false;
async function automationTick() {
  if (automationRunning) return;
  automationRunning = true;
  try {
    const settings = getAutomationSettings();
    await advanceExpiredMarkingTurn();
    const current = dayjs(); const currentTime = current.format('HH:mm');
    if (settings.dailyEnabled && currentTime >= settings.dailyTime && settings.lastDailyRun !== current.format('YYYY-MM-DD')) await sendDailySchedule();
    const scheduledDay = Math.min(settings.monthlyDay, current.daysInMonth());
    const monthlyDue = current.date() > scheduledDay || (current.date() === scheduledDay && currentTime >= settings.monthlyTime);
    const nextMonthKey = current.add(1, 'month').format('YYYY-MM');
    if (settings.monthlyEnabled && monthlyDue) {
      if (settings.lastMonthlyRun !== nextMonthKey) await sendMonthlyOpening();
    }
    await sendMarkingReminder();
  } finally {
    automationRunning = false;
  }
}

let automationTimer = null;
export function refreshWhatsAppAutomation() { return automationTick(); }
export function startWhatsAppAutomation() {
  if (automationTimer) return;
  const run = () => refreshWhatsAppAutomation().catch((error) => console.error('Falha na automação do WhatsApp:', error));
  run();
  automationTimer = setInterval(run, 60_000);
  automationTimer.unref?.();
}
