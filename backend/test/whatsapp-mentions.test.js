import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Import only after selecting an isolated database. Never use the real roster/session.
const testDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'escala-mentions-'));
process.env.DATABASE_PATH = path.join(testDirectory, 'test.sqlite');
process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'isolated-test-session-secret';
process.env.ADMIN_EMAIL = 'test@example.com';
process.env.ADMIN_INITIAL_PASSWORD = 'isolated-test-password';
const { db, now } = await import('../src/database/index.js');
const { runMigrations } = await import('../src/database/migrations.js');
const { ensureCompetencySchedule } = await import('../src/scheduling/monthly.js');
const { activeCompetency, setActiveWhatsAppCompetency, buildMarkingSchedule, handleIncomingMessages, parseMarkingSchedulePlan, parseMemberStatusCommand, parseNaturalChoices } = await import('../src/messaging/whatsapp.js');
const { assignmentCellsBySlot } = await import('../src/messaging/schedule-pdf.js');
runMigrations();

const group = '120000000000001@g.us';
const bot = '5511991111111@s.whatsapp.net';
const sender = '5511992222222@s.whatsapp.net';
const alex = '5511993333333@s.whatsapp.net';
const other = '5511994444444@s.whatsapp.net';
const lid = '214000000000018@lid';
const stamp = now();
db.prepare(`INSERT INTO users (id,name,email,password_hash,role,active,must_change_password,created_at,updated_at)
  VALUES (1,'Administrador de teste','admin-test@example.com','test-hash','ADMIN',1,0,?,?)`).run(stamp, stamp);
const add = db.prepare(`INSERT INTO members (id,rank,operational_name,phone_number,whatsapp_jid,unit_type,created_at,updated_at)
  VALUES (?,'Sgt',?,?,?,'CICC',?,?)`);
add.run(1, 'Remetente', sender.split('@')[0], sender, stamp, stamp);
add.run(18, 'Alex', alex.split('@')[0], alex, stamp, stamp);
add.run(19, 'Outro', other.split('@')[0], other, stamp, stamp);
const futureYear = new Date().getFullYear() + 1;
const { competency } = ensureCompetencySchedule(`${futureYear}-09-01`);
db.prepare('UPDATE competencies SET generated_at=? WHERE id=?').run(stamp, competency.id);
const setting = db.prepare('INSERT OR REPLACE INTO system_settings (key,value,updated_at) VALUES (?,?,?)');
setting.run('whatsapp_group_jids', JSON.stringify([group]), stamp);
setting.run('bot_active_competency_id', String(competency.id), stamp);

let sequence = 0;
let replies;
let socket;
beforeEach(() => {
  db.exec(`DELETE FROM whatsapp_command_history;
    DELETE FROM hidden_hours_report_members;
    DELETE FROM assignments;
    DELETE FROM processed_messages;
    DELETE FROM whatsapp_messages;
    DELETE FROM member_whatsapp_identities;
    DELETE FROM marking_turns;
    DELETE FROM marking_deadlines;
    DELETE FROM schedule_pdf_column_releases;
    UPDATE service_slots SET current_capacity=2;`);
  db.prepare("UPDATE members SET active=1,operational_status='ACTIVE',authorization_status='AUTHORIZED',ordinary_eligible=1").run();
  db.prepare("UPDATE members SET operational_name=CASE id WHEN 1 THEN 'Remetente' WHEN 18 THEN 'Alex' ELSE 'Outro' END,monthly_hour_limit=NULL,hour_limit_exempt=0").run();
  db.exec(`UPDATE members SET seniority_position=NULL;
    UPDATE members SET seniority_position=1 WHERE id=1;
    UPDATE members SET seniority_position=2 WHERE id=18;
    UPDATE members SET seniority_position=3 WHERE id=19;`);
  setting.run('bot_active_competency_id', String(competency.id), stamp);
  setting.run('bot_active_selection_month', '', stamp);
  setting.run('whatsapp_admin_member_ids', '[]', stamp);
  setting.run('bot_marking_round_starts_at', '', stamp);
  setting.run('bot_pending_vacation_confirmation', '', stamp);
  db.prepare("DELETE FROM system_settings WHERE key LIKE 'bot_pending_month_generation:%'").run();
  replies = [];
  socket = {
    user: { id: bot, lid: '212000000000001@lid' },
    signalRepository: { lidMapping: { getPNForLID: async (value) => value === lid ? alex : null } },
    groupMetadata: async () => ({ participants: [] }),
    sendMessage: async (_group, payload) => { replies.push(payload); return { key: { id: `out-${++sequence}` } }; }
  };
});
after(() => {
  db.close();
  // Remove only this test's known file names inside its own temporary directory.
  for (const name of ['test.sqlite', 'test.sqlite-wal', 'test.sqlite-shm']) {
    fs.rmSync(path.join(testDirectory, name), { force: true });
  }
  fs.rmdirSync(testDirectory);
});

async function receive(text, mentionedJid = [bot, alex], extraContext = {}) {
  await handleIncomingMessages(socket, { messages: [{
    key: { id: `in-${++sequence}`, remoteJid: group, participant: sender, fromMe: false },
    message: { extendedTextMessage: { text, contextInfo: { mentionedJid, ...extraContext } } }
  }] });
}
function assignedIds() {
  return db.prepare("SELECT member_id FROM assignments WHERE status='CONFIRMED' ORDER BY service_slot_id").all().map(row => row.member_id);
}
let assignmentSequence = 0;
function addConfirmedAssignment({ memberId = 18, day = 20, period = 'NOTURNO', serviceType = 'ORDINARY', displayPrefix = null }) {
  const serviceDate = `${futureYear}-09-${String(day).padStart(2, '0')}`;
  const slot = db.prepare('SELECT id FROM service_slots WHERE competency_id=? AND service_date=? AND period=?')
    .get(competency.id, serviceDate, period);
  const occupied = new Set(db.prepare("SELECT position_number FROM assignments WHERE service_slot_id=? AND status='CONFIRMED'")
    .all(slot.id).map((item) => item.position_number));
  const position = [1, 2, 3, 4].find((candidate) => !occupied.has(candidate));
  db.prepare(`INSERT INTO assignments
    (service_slot_id,position_number,member_id,service_type,status,display_prefix,protocol,confirmed_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(slot.id, position, memberId, serviceType, 'CONFIRMED', displayPrefix,
    `TEST-ASSIGNMENT-${++assignmentSequence}`, stamp, stamp, stamp);
}
const phrase = '@Escalante marque @Alex Bombeiro no dia 20, 24 horas';

test('recognizes a colonel assignment, books an extra and emphasizes the selected shift', async () => {
  await receive('@Escalante escalado pelo coronol edenio @Alex Bombeiro dia 25 dia');

  const assignment = db.prepare('SELECT member_id,service_type,display_prefix,service_slot_id FROM assignments').get();
  assert.equal(assignment.member_id, 18);
  assert.equal(assignment.service_type, 'EXTRAORDINARY');
  assert.equal(assignment.display_prefix, 'Escalado pelo TC Edênio');
  const cells = assignmentCellsBySlot(competency.id).get(assignment.service_slot_id);
  assert.equal(cells.names[0], 'Sgt Alex (escalado pelo TC Edênio)');
  assert.equal(cells.colonelExtras[0], true);
  assert.match(replies[0].text, /\*Dia 25 dia 12hrs\* — confirmado\./);
  assert.doesNotMatch(replies[0].text, /Use .*\/minhas/);
});

test('accepts short colonel commands with the same label after the member name', async () => {
  for (const text of [
    '@Escalante TC Edenio @Alex dia 25',
    '@Escalante Ten Cel Edênio @Alex dia 26 noite',
    '@Escalante pelo coronel Edênio @Alex dia 27 dia',
    '@Escalante marque @Alex dia 28 dia (T.C. Edênio)',
    '/coronel Edênio @Alex dia 29 noite'
  ]) {
    await receive(text);
    assert.match(replies.at(-1).text, /\*Sgt Alex \(escalado pelo TC Edênio\)\*/);
    assert.match(replies.at(-1).text, /confirmado/);
  }
  assert.deepEqual(assignedIds(), [18, 18, 18, 18, 18, 18]);
  const cells = [...assignmentCellsBySlot(competency.id).values()];
  assert.ok(cells.every((cell) => cell.names[0] === 'Sgt Alex (escalado pelo TC Edênio)' && cell.colonelExtras[0]));
});

test('keeps TC Edênio as the written recipient of a regular booking', async () => {
  db.prepare("UPDATE members SET operational_name='TC Edênio' WHERE id=18").run();
  await receive('/marcar TC Edênio dia 25 noite', []);
  assert.deepEqual(assignedIds(), [18]);
  assert.equal(db.prepare('SELECT display_prefix FROM assignments').get().display_prefix, null);
});

test('records the colonel on an existing extra in a full shift and leaves the ordinary assignment in place', async () => {
  addConfirmedAssignment({ memberId: 19, serviceType: 'ORDINARY' });
  addConfirmedAssignment({ memberId: 18, serviceType: 'EXTRAORDINARY' });

  await receive('@Escalante marque @Alex dia 20 noite (escalado pelo TC Edênio)');
  await receive('@Escalante designado pelo tenente-coronel Edênio @Outro dia 20 noite', [bot, other]);

  assert.deepEqual(db.prepare('SELECT member_id,position_number,service_type,display_prefix FROM assignments ORDER BY position_number').all(), [
    { member_id: 19, position_number: 1, service_type: 'ORDINARY', display_prefix: null },
    { member_id: 18, position_number: 2, service_type: 'EXTRAORDINARY', display_prefix: 'Escalado pelo TC Edênio' }
  ]);
  assert.match(replies[0].text, /\*Dia 20 noite 12hrs\* — confirmado\./);
  assert.match(replies[1].text, /somente para serviços extras/);
});

test('accepts full-day colonel bookings by written name and abbreviates both full-day confirmations', async () => {
  await receive('/colocado pelo Ten Cel Edênio Sgt Alex dia 25', []);
  await receive('/marcar dia 26 24h', []);

  assert.deepEqual(assignedIds(), [18, 18, 1, 1]);
  assert.match(replies[0].text, /\*Dia 25\* — confirmado\./);
  assert.match(replies[1].text, /\*Dia 26\* — confirmado\./);
  assert.doesNotMatch(replies[1].text, /12hrs|24 horas|Use .*\/minhas/);
});

for (const undoCommand of ['/desfazer', '@Escalante última forma', '/desfaz ultima marcacao']) {
  test(`${undoCommand} restores the whole previous 24h booking and sends its PDF`, async () => {
    await receive('@Escalante marque @Alex dia 20 24h', [bot, alex]);
    assert.deepEqual(assignedIds(), [18, 18]);
    await receive('/escala', []);
    await receive(undoCommand, undoCommand.startsWith('/') ? [] : [bot]);
    assert.deepEqual(assignedIds(), []);
    assert.match(replies.filter((item) => item.text).at(-1).text, /ÚLTIMA AÇÃO DESFEITA/);
    assert.ok(replies.at(-1).document);
    await receive('/desfazer', []);
    assert.match(replies.at(-1).text, /não tem alteração/);
  });
}

test('ultima forma replying to a previous bot command does not repeat the quoted booking', async () => {
  await receive('@Escalante marque @Alex dia 20 dia', [bot, alex]);
  await receive('última forma', [], { participant: bot, quotedMessage: { conversation: '@Escalante marque @Alex dia 20 dia' } });
  assert.deepEqual(assignedIds(), []);
  assert.match(replies.filter((item) => item.text).at(-1).text, /ÚLTIMA AÇÃO DESFEITA/);
});

test('undo restores a removed extra in exactly the same column and type', async () => {
  addConfirmedAssignment({ memberId: 18, day: 20, serviceType: 'EXTRAORDINARY' });
  const before = db.prepare('SELECT * FROM assignments').all();
  await receive('@Escalante retirar @Alex dia 20 noite', [bot, alex]);
  assert.deepEqual(assignedIds(), []);
  await receive('/desfazer ultima mudanca', []);
  assert.deepEqual(db.prepare('SELECT * FROM assignments').all(), before);
});

test('undo reverts a two-member swap as one command', async () => {
  addConfirmedAssignment({ memberId: 18, day: 20, serviceType: 'EXTRAORDINARY' });
  addConfirmedAssignment({ memberId: 19, day: 21, period: 'DIURNO', serviceType: 'EXTRAORDINARY' });
  const before = db.prepare('SELECT * FROM assignments ORDER BY id').all();
  await receive('@Escalante troque @Alex dia 20 noite com @Outro dia 21 dia', [bot, alex, other]);
  assert.notDeepEqual(db.prepare('SELECT * FROM assignments ORDER BY id').all(), before);
  await receive('@Escalante ultima forma', [bot]);
  assert.deepEqual(db.prepare('SELECT * FROM assignments ORDER BY id').all(), before);
});

test('undo restores vacation status and removed ordinary services while retaining extras', async () => {
  socket.groupMetadata = async () => ({ participants: [{ id: sender, admin: 'admin' }] });
  addConfirmedAssignment({ memberId: 18, day: 20, serviceType: 'ORDINARY' });
  addConfirmedAssignment({ memberId: 18, day: 21, serviceType: 'EXTRAORDINARY' });
  const before = db.prepare('SELECT * FROM assignments ORDER BY id').all();
  await receive('@Escalante férias @Alex', [bot, alex]);
  assert.equal(db.prepare('SELECT operational_status FROM members WHERE id=18').get().operational_status, 'VACATION');
  await receive('/desfazer', []);
  assert.equal(db.prepare('SELECT operational_status FROM members WHERE id=18').get().operational_status, 'ACTIVE');
  assert.deepEqual(db.prepare('SELECT * FROM assignments ORDER BY id').all(), before);
});

test('undo preserves another sender changes to the same assignment', async () => {
  await receive('@Escalante marque @Alex dia 20 noite', [bot, alex]);
  db.prepare("UPDATE assignments SET display_prefix='ATESTADO' WHERE member_id=18").run();
  const before = db.prepare('SELECT * FROM assignments').all();
  await receive('/desfazer', []);
  assert.match(replies.at(-1).text, /Não foi possível desfazer/);
  assert.deepEqual(db.prepare('SELECT * FROM assignments').all(), before);
});

test('undo uses the recorded month even after querying another scale', async () => {
  const { competency: target } = ensureCompetencySchedule(`${futureYear}-11-01`);
  db.prepare('UPDATE competencies SET generated_at=? WHERE id=?').run(stamp, target.id);
  await receive(`@Escalante marque @Alex dia 20 noite mês 11/${futureYear}`, [bot, alex]);
  await receive('/escala', []);
  await receive('/desfazer', []);
  assert.deepEqual(assignedIds(), []);
  assert.equal(activeCompetency().id, competency.id);
  assert.equal(replies.at(-1).fileName, `escala-${futureYear}-11.pdf`);
});

test('undo restores column releases without changing the selected month', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  const before = db.prepare('SELECT * FROM service_slots WHERE competency_id=? ORDER BY id').all(competency.id);
  await receive('@Escalante abrir quarta coluna dias 5 e 10', [bot]);
  await receive('/desfazer', []);
  assert.deepEqual(db.prepare('SELECT * FROM service_slots WHERE competency_id=? ORDER BY id').all(competency.id), before);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM schedule_pdf_column_releases').get().n, 0);
  assert.equal(activeCompetency().id, competency.id);
});

test('undo of an explicit WhatsApp month selection restores the previous selection', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  const { competency: target } = ensureCompetencySchedule(`${futureYear}-11-01`);
  db.prepare('UPDATE competencies SET generated_at=? WHERE id=?').run(stamp, target.id);
  await receive(`/escala zap 11/${futureYear}`, []);
  assert.equal(activeCompetency().id, target.id);
  await receive('/desfazer', []);
  assert.equal(activeCompetency().id, competency.id);
  assert.match(replies.at(-1).text, /ÚLTIMA AÇÃO DESFEITA/);
});

test('direct PN mention records both shifts for Alex, never the sender', async () => {
  await receive(`@${bot.split('@')[0]} marque @${alex.split('@')[0]} no dia 20, 24 horas`);
  assert.deepEqual(assignedIds(), [18, 18]);
  assert.match(replies[0].text, /ALEX/);
});
test('direct LID mention resolves the registered phone', async () => {
  await receive(`@${bot.split('@')[0]} marque @${lid.split('@')[0]} no dia 20, 24 horas`, [bot, lid]);
  assert.deepEqual(assignedIds(), [18, 18]);
});
test('an explicit request for Alex takes precedence over a quoted request from sender', async () => {
  await receive(phrase, [bot, alex], { participant: sender, quotedMessage: { conversation: 'dia 20, 24 horas' } });
  assert.deepEqual(assignedIds(), [18, 18]);
});
test('missing target with slash refuses instead of booking sender', async () => {
  await receive('/marcar @Alex Bombeiro dia 20, 24 horas', [bot, '219999999999999@lid']);
  assert.deepEqual(assignedIds(), []);
});
test('multiple targets refuse instead of silently selecting the first', async () => {
  await receive('@Escalante marque @Alex e @Outro dia 20, 24 horas', [bot, alex, other]);
  assert.deepEqual(assignedIds(), []);
});
test('bare dates addressed to bot still book the sender', async () => {
  await receive('@Escalante 20 noite', [bot]);
  assert.deepEqual(assignedIds(), [1]);
});
test('/marcar without a target still books the sender', async () => {
  await receive('/marcar 20 noite', []);
  assert.deepEqual(assignedIds(), [1]);
});
test('the displayed phrase works without target metadata when Alex is unambiguous', async () => {
  await receive(phrase, [bot]);
  assert.deepEqual(assignedIds(), [18, 18]);
});
test('a missing typed target never falls back to the sender', async () => {
  await receive('@Escalante marque @Desconhecido dia 20, 24 horas', [bot]);
  assert.deepEqual(assignedIds(), []);
  assert.match(replies[0].text, /Nenhuma marcação/);
});
test('an unresolved slash target cannot book sender', async () => {
  await receive('/marcar @219999999999999 dia 20, 24 horas', ['219999999999999@lid']);
  assert.deepEqual(assignedIds(), []);
});
test('numeric text fallback looks up PN without inventing LID identities', async () => {
  const before = db.prepare('SELECT whatsapp_jid,phone_number FROM members WHERE id=18').get();
  await receive(`@${bot.split('@')[0]} marque @${alex.split('@')[0]} no dia 20, 24 horas`, [bot]);
  assert.deepEqual(assignedIds(), [18, 18]);
  assert.deepEqual(db.prepare('SELECT whatsapp_jid,phone_number FROM members WHERE id=18').get(), before);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM member_whatsapp_identities WHERE member_id=18').get().n, 0);
});
test('quoting Alex and only mentioning the bot still books Alex', async () => {
  await receive('@Escalante', [bot], { participant: alex, quotedMessage: { conversation: 'dia 20, 24 horas' } });
  assert.deepEqual(assignedIds(), [18, 18]);
});
test('a new night request overrides the day requested in the quote', async () => {
  await receive('@Escalante marque @Alex dia 21 noite', [bot, alex], {
    participant: sender, quotedMessage: { conversation: 'dia 20, 24 horas' }
  });
  assert.deepEqual(assignedIds(), [18]);
  assert.deepEqual(db.prepare(`SELECT s.service_date,s.period FROM assignments a
    JOIN service_slots s ON s.id=a.service_slot_id`).get(), { service_date: `${futureYear}-09-21`, period: 'NOTURNO' });
});
test('ephemeral messages follow the same recipient resolution', async () => {
  await handleIncomingMessages(socket, { messages: [{
    key: { id: `in-${++sequence}`, remoteJid: group, participant: sender },
    message: { ephemeralMessage: { message: { extendedTextMessage: {
      text: phrase, contextInfo: { mentionedJid: [bot, alex] }
    } } } }
  }] });
  assert.deepEqual(assignedIds(), [18, 18]);
});
test('repeating the request cannot create a second position for Alex in a shift', async () => {
  await receive(phrase);
  await receive(phrase);
  assert.deepEqual(assignedIds(), [18, 18]);
});
test('an inactive target does not cause booking in sender name', async () => {
  db.prepare('UPDATE members SET active=0 WHERE id=18').run();
  await receive(phrase);
  assert.deepEqual(assignedIds(), []);
  assert.match(replies[0].text, /não permite/);
});

test('a member on leave can book both extra shifts without a wing', async () => {
  db.prepare("UPDATE members SET operational_status='LEAVE' WHERE id=1").run();
  await receive('/marcar dia 20 24h', []);
  assert.deepEqual(assignedIds(), [1, 1]);
  assert.deepEqual(db.prepare('SELECT DISTINCT service_type FROM assignments').all(), [{ service_type: 'EXTRAORDINARY' }]);
});
test('a member excluded from ordinary generation can still use the bot and book an extra shift', async () => {
  db.prepare('UPDATE members SET ordinary_eligible=0 WHERE id=18').run();

  await receive('@Escalante marque @Alex no dia 20 noite');

  assert.deepEqual(assignedIds(), [18]);
  assert.deepEqual(db.prepare('SELECT service_type FROM assignments').all(), [{ service_type: 'EXTRAORDINARY' }]);
});
test('a natural self request with only the bot mention remains supported', async () => {
  await receive('@Escalante põe dia 20 noite', [bot]);
  assert.deepEqual(assignedIds(), [1]);
});

test('a polite 12-hour request using today books only the daytime shift', async () => {
  const current = new Date();
  const currentDate = [
    current.getFullYear(),
    String(current.getMonth() + 1).padStart(2, '0'),
    String(current.getDate()).padStart(2, '0')
  ].join('-');
  const { competency: currentCompetency } = ensureCompetencySchedule(`${currentDate.slice(0, 7)}-01`);
  db.prepare('UPDATE competencies SET generated_at=? WHERE id=?').run(stamp, currentCompetency.id);
  setting.run('bot_active_competency_id', String(currentCompetency.id), stamp);

  await receive('@Sgt Vieira, por gentileza coloque 12h "dia" hoje?', [bot]);

  assert.deepEqual(db.prepare(`SELECT a.member_id,s.service_date,s.period FROM assignments a
    JOIN service_slots s ON s.id=a.service_slot_id`).all(), [
    { member_id: 1, service_date: currentDate, period: 'DIURNO' }
  ]);
});

test('direct parenthetical justification never creates a marking when no ordinary assignment exists', async () => {
  await receive('@Escalante @Alex no dia 20, noite (licença)');

  assert.deepEqual(assignedIds(), []);
  assert.match(replies[0].text, /nenhuma escala ordinária encontrada/i);
});

test('/justificar updates the existing ordinary shifts without creating assignments', async () => {
  addConfirmedAssignment({ period: 'DIURNO' });
  addConfirmedAssignment({ period: 'NOTURNO' });

  await receive('/justificar @Alex no dia 20 (afastado)', [alex]);

  assert.deepEqual(db.prepare(`SELECT a.display_prefix,a.service_type,s.period FROM assignments a
    JOIN service_slots s ON s.id=a.service_slot_id ORDER BY s.period`).all(), [
    { display_prefix: 'afastado', service_type: 'ORDINARY', period: 'DIURNO' },
    { display_prefix: 'afastado', service_type: 'ORDINARY', period: 'NOTURNO' }
  ]);
  assert.equal(replies[0].text, `*JUSTIFICATIVA REGISTRADA*\nData: 20/09/${futureYear}\nMilitar: Sgt Alex\n\n*Mês alterado: ${competency.name}*`);
});

test('bot and military mentions with date, shift and parentheses justify an existing ordinary assignment', async () => {
  addConfirmedAssignment({ period: 'DIURNO' });

  await receive('@Escalante @Alex no dia 20 dia (LICENÇA)', [bot, alex]);

  assert.deepEqual(db.prepare('SELECT member_id,service_type,display_prefix FROM assignments').all(), [
    { member_id: 18, service_type: 'ORDINARY', display_prefix: 'LICENÇA' }
  ]);
  assert.equal(replies[0].text, `*JUSTIFICATIVA REGISTRADA*\nData: 20/09/${futureYear}\nMilitar: Sgt Alex\n\n*Mês alterado: ${competency.name}*`);
});

test('/marcar with a justification redirects to /justificar without creating a service', async () => {
  await receive('/marcar @Alex no dia 20 (afastado)', [alex]);

  assert.deepEqual(assignedIds(), []);
  assert.match(replies[0].text, /use ´?\*?\/justificar/i);
});

test('/justificar does nothing when the ordinary assignment does not exist', async () => {
  await receive('/justificar @Alex no dia 20 noite (afastado)', [alex]);

  assert.deepEqual(assignedIds(), []);
  assert.match(replies[0].text, /nenhuma escala ordinária encontrada/i);
});

test('/justificar never labels an extraordinary assignment', async () => {
  addConfirmedAssignment({ period: 'NOTURNO', serviceType: 'EXTRAORDINARY' });

  await receive('/justificar @Alex no dia 20 noite (afastado)', [alex]);

  assert.deepEqual(db.prepare('SELECT service_type,display_prefix FROM assignments').all(), [
    { service_type: 'EXTRAORDINARY', display_prefix: null }
  ]);
  assert.match(replies[0].text, /nenhuma escala ordinária encontrada/i);
});

for (const [command, label, heading] of [
  ['permuta', 'Sgt Pedro Neto', 'PERMUTA REGISTRADA'],
  ['atestado', 'ATESTADO', 'ATESTADO REGISTRADO'],
  ['dispensado', 'DISPENSADO', 'DISPENSA REGISTRADA']
]) {
  test(`${command} annotates existing services without changing member, position, type or hours`, async () => {
    addConfirmedAssignment({ memberId: 19, day: 28, period: 'DIURNO', serviceType: 'EXTRAORDINARY' });
    addConfirmedAssignment({ memberId: 18, day: 28, period: 'DIURNO', serviceType: 'ORDINARY' });
    addConfirmedAssignment({ memberId: 18, day: 28, period: 'NOTURNO', serviceType: 'EXTRAORDINARY' });
    const before = db.prepare('SELECT * FROM assignments ORDER BY id').all();

    await receive(`@Escalante ${command} @Alex dia 28${command === 'permuta' ? ` (${label})` : ''}`, [bot, alex]);

    const after = db.prepare('SELECT * FROM assignments ORDER BY id').all();
    assert.deepEqual(after.map(({ display_prefix, updated_at, ...rest }) => rest),
      before.map(({ display_prefix, updated_at, ...rest }) => rest));
    assert.deepEqual(after.map(row => row.display_prefix), [null, label, label]);
    const daySlot = db.prepare(`SELECT id FROM service_slots WHERE competency_id=? AND service_date=? AND period='DIURNO'`)
      .get(competency.id, `${futureYear}-09-28`);
    assert.equal(assignmentCellsBySlot(competency.id).get(daySlot.id).names[1], `Sgt Alex (${label})`);
    assert.equal(replies.at(-1).text, `*${heading}*\nData: 28/09/${futureYear}\nMilitar: Sgt Alex (${label})\n\n*Mês alterado: ${competency.name}*`);
  });

  test(`${command} does not create an assignment when no service exists`, async () => {
    await receive(`/ ${command} @Alex dia 28${command === 'permuta' ? ` (${label})` : ''}`, [alex]);

    assert.deepEqual(assignedIds(), []);
    assert.match(replies.at(-1).text, /NÃO REGISTRAD[AO]/);
    assert.match(replies.at(-1).text, /Nenhum serviço encontrado/);
  });
}

for (const [monthText, botLast] of [['deste mês', false], ['este mês', true]]) {
  test(`permuta accepts por before the note with ${monthText} and bot ${botLast ? 'last' : 'first'}`, async () => {
    const today = new Date();
    const monthKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`;
    const { competency: current } = ensureCompetencySchedule(`${monthKey}-01`);
    const next = new Date(today.getFullYear(), today.getMonth() + 1, 1);
    const { competency: selected } = ensureCompetencySchedule(`${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-01`);
    db.prepare('UPDATE competencies SET generated_at=? WHERE id IN (?,?)').run(stamp, current.id, selected.id);
    setting.run('bot_active_competency_id', String(selected.id), stamp);
    const daySlot = db.prepare("SELECT id FROM service_slots WHERE competency_id=? AND service_date=? AND period='DIURNO'").get(current.id, `${monthKey}-28`);
    const nightSlot = db.prepare("SELECT id FROM service_slots WHERE competency_id=? AND service_date=? AND period='NOTURNO'").get(current.id, `${monthKey}-28`);
    for (const [slot, type] of [[daySlot, 'ORDINARY'], [nightSlot, 'EXTRAORDINARY']]) {
      db.prepare(`INSERT INTO assignments(service_slot_id,position_number,member_id,service_type,status,protocol,confirmed_at,created_at,updated_at)
        VALUES (?,1,18,?,'CONFIRMED',?,?,?,?)`).run(slot.id, type, `PERMUTA-POR-${slot.id}`, stamp, stamp, stamp);
    }
    const before = db.prepare('SELECT * FROM assignments ORDER BY id').all();
    const body = `Permuta @~Deus ... Meu Salvador ! dia 28 dia ${monthText} por (Sgt Jomar)`;
    await receive(botLast ? `${body} @Escalante` : `@Escalante ${body}`, botLast ? [alex, bot] : [bot, alex]);
    assert.match(replies.at(-1).text, /PERMUTA REGISTRADA/);
    const after = db.prepare('SELECT * FROM assignments ORDER BY id').all();
    assert.deepEqual(after.map(({display_prefix,updated_at,...rest})=>rest),before.map(({display_prefix,updated_at,...rest})=>rest));
    assert.equal(after.find(row=>row.service_slot_id===daySlot.id).display_prefix,'Sgt Jomar');
    assert.equal(after.find(row=>row.service_slot_id===nightSlot.id).display_prefix,null);
    assert.equal(activeCompetency().id,selected.id);
    assert.equal(assignmentCellsBySlot(current.id).get(daySlot.id).names[0],'Sgt Alex (Sgt Jomar)');
  });
}

test('a permuta note with a shift changes only that service and leaves other duties intact', async () => {
  addConfirmedAssignment({ day: 28, period: 'DIURNO' });
  addConfirmedAssignment({ day: 28, period: 'NOTURNO' });

  await receive('@Escalante permuta @Alex dia 28 noite (Sgt Pedro Neto)', [bot, alex]);

  assert.deepEqual(db.prepare(`SELECT s.period,a.display_prefix FROM assignments a
    JOIN service_slots s ON s.id=a.service_slot_id ORDER BY s.period`).all(), [
    { period: 'DIURNO', display_prefix: null },
    { period: 'NOTURNO', display_prefix: 'Sgt Pedro Neto' }
  ]);
});

test('permuta with two mentioned contacts no longer swaps their services', async () => {
  addConfirmedAssignment({ memberId: 18, day: 28, period: 'DIURNO', serviceType: 'EXTRAORDINARY' });
  addConfirmedAssignment({ memberId: 19, day: 29, period: 'DIURNO', serviceType: 'EXTRAORDINARY' });
  const before = db.prepare('SELECT * FROM assignments ORDER BY id').all();

  await receive('@Escalante permuta @Alex dia 28 dia com @Outro dia 29 dia', [bot, alex, other]);

  assert.deepEqual(db.prepare('SELECT * FROM assignments ORDER BY id').all(), before);
});

test('a permuta annotation cannot silently turn into a new extra marking', async () => {
  await receive('@Escalante permuta @Alex dia 28', [bot, alex]);

  assert.deepEqual(assignedIds(), []);
  assert.match(replies.at(-1).text, /entre parênteses/);
});

test('a label in a quoted request is applied to the quoted member', async () => {
  addConfirmedAssignment({ period: 'NOTURNO' });
  await receive('@Escalante', [bot], {
    participant: alex,
    quotedMessage: { conversation: 'justificar dia 20 noite (licença médica)' }
  });

  assert.deepEqual(db.prepare(`SELECT a.member_id,a.display_prefix,s.period FROM assignments a
    JOIN service_slots s ON s.id=a.service_slot_id`).all(), [
    { member_id: 18, display_prefix: 'licença médica', period: 'NOTURNO' }
  ]);
});

test('a new labeled request in a reply targets the quoted member', async () => {
  addConfirmedAssignment({ period: 'NOTURNO' });
  await receive('@Escalante justificar no dia 20 noite (licença)', [bot], {
    participant: alex,
    quotedMessage: { conversation: 'Preciso ficar fora da escala.' }
  });

  assert.deepEqual(db.prepare(`SELECT a.member_id,a.display_prefix,s.period FROM assignments a
    JOIN service_slots s ON s.id=a.service_slot_id`).all(), [
    { member_id: 18, display_prefix: 'licença', period: 'NOTURNO' }
  ]);
});

test('one message can book two mentioned members in different shifts today', async () => {
  const current = new Date();
  const currentDate = [
    current.getFullYear(),
    String(current.getMonth() + 1).padStart(2, '0'),
    String(current.getDate()).padStart(2, '0')
  ].join('-');
  const { competency: currentCompetency } = ensureCompetencySchedule(`${currentDate.slice(0, 7)}-01`);
  db.prepare('UPDATE competencies SET generated_at=? WHERE id=?').run(stamp, currentCompetency.id);
  setting.run('bot_active_competency_id', String(currentCompetency.id), stamp);

  await receive('/@1Escalante escalar @Sgt Fragoso hoje 12 horas dia e @Gelson 12 horas noite', [bot, alex, other]);

  assert.deepEqual(db.prepare(`SELECT a.member_id,s.service_date,s.period FROM assignments a
    JOIN service_slots s ON s.id=a.service_slot_id ORDER BY s.period`).all(), [
    { member_id: 18, service_date: currentDate, period: 'DIURNO' },
    { member_id: 19, service_date: currentDate, period: 'NOTURNO' }
  ]);
  assert.match(replies[0].text, /RESULTADO PARA 2 MILITARES/);
});

test('retirar a daytime shift removes only that extra shift from the mentioned member', async () => {
  await receive('@Escalante marque @Alex no dia 20, 24 horas');
  await receive('@Escalante retirar @Alex do dia 20, dia');

  assert.deepEqual(db.prepare(`SELECT a.member_id,a.service_type,s.period FROM assignments a
    JOIN service_slots s ON s.id=a.service_slot_id ORDER BY s.period`).all(), [
    { member_id: 18, service_type: 'EXTRAORDINARY', period: 'NOTURNO' }
  ]);
  assert.match(replies.at(-1).text, /20 dia: serviço extra retirado/i);
});

test('tirar with only a date removes every extra shift on that date', async () => {
  await receive('@Escalante marque @Alex no dia 20, 24 horas');
  await receive('@Escalante tirar @Alex do dia 20');

  assert.deepEqual(assignedIds(), []);
  assert.match(replies.at(-1).text, /20 dia: serviço extra retirado/i);
  assert.match(replies.at(-1).text, /20 noite: serviço extra retirado/i);
});

for (const misspelledRemoval of ['retir', 'exclur', 'remov']) {
  test(`a one-letter removal typo "${misspelledRemoval}" is accepted`, async () => {
    await receive('@Escalante marque @Alex no dia 20 noite');
    await receive(`@Escalante ${misspelledRemoval} @Alex do dia 20 noite`);

    assert.deepEqual(assignedIds(), []);
    assert.match(replies.at(-1).text, /serviço extra retirado/i);
  });
}

test('excluir by date never removes an ordinary service', async () => {
  const slot = db.prepare("SELECT id FROM service_slots WHERE competency_id=? AND service_date=? AND period='DIURNO'")
    .get(competency.id, `${futureYear}-09-20`);
  db.prepare(`INSERT INTO assignments
    (service_slot_id,position_number,member_id,service_type,status,protocol,confirmed_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(slot.id, 1, 18, 'ORDINARY', 'CONFIRMED', 'ORDINARY-PRESERVED', stamp, stamp, stamp);

  await receive('@Escalante marque @Alex do dia 20, noite');
  await receive('@Escalante excluir @Alex do dia 20, 24hrs');

  assert.deepEqual(db.prepare('SELECT member_id,service_type,protocol FROM assignments').all(), [
    { member_id: 18, service_type: 'ORDINARY', protocol: 'ORDINARY-PRESERVED' }
  ]);
  assert.match(replies.at(-1).text, /serviços ordinários foram preservados/i);
});

test('criar is accepted as a synonym for marking another member', async () => {
  await receive('@Escalante crie @Alex no dia 20 noite', [bot, alex]);

  assert.deepEqual(db.prepare(`SELECT a.member_id,s.period FROM assignments a
    JOIN service_slots s ON s.id=a.service_slot_id`).all(), [
    { member_id: 18, period: 'NOTURNO' }
  ]);
});

test('trocar replaces one extra member and reports the result', async () => {
  await receive('@Escalante marque @Alex no dia 20 noite', [bot, alex]);
  await receive('@Escalante troque @Alex dia 20 noite por @Outro', [bot, alex, other]);

  assert.deepEqual(db.prepare(`SELECT a.member_id,a.service_type,s.period FROM assignments a
    JOIN service_slots s ON s.id=a.service_slot_id`).all(), [
    { member_id: 19, service_type: 'EXTRAORDINARY', period: 'NOTURNO' }
  ]);
  assert.match(replies.at(-1).text, /TROCA REALIZADA/);
  assert.match(replies.at(-1).text, /Antes: Sgt Alex/);
  assert.match(replies.at(-1).text, /Agora: Sgt Outro/);
});

test('trocar swaps two extra assignments and reports both movements', async () => {
  await receive('@Escalante marque @Alex no dia 20 noite', [bot, alex]);
  await receive('@Escalante marque @Outro no dia 21 dia', [bot, other]);
  await receive('@Escalante troque @Alex dia 20 noite com @Outro dia 21 dia', [bot, alex, other]);

  assert.deepEqual(db.prepare(`SELECT a.member_id,s.service_date,s.period FROM assignments a
    JOIN service_slots s ON s.id=a.service_slot_id ORDER BY a.member_id`).all(), [
    { member_id: 18, service_date: `${futureYear}-09-21`, period: 'DIURNO' },
    { member_id: 19, service_date: `${futureYear}-09-20`, period: 'NOTURNO' }
  ]);
  assert.match(replies.at(-1).text, /TROCA REALIZADA/);
  assert.match(replies.at(-1).text, /Sgt Alex/);
  assert.match(replies.at(-1).text, /Sgt Outro/);
});

for (const selfReference of ['por mim', 'por eu', 'por Sgt Remetente', '(Sgt Remetente)']) {
  test(`replacing an extra member accepts the sender as second participant: ${selfReference}`, async () => {
    addConfirmedAssignment({ memberId: 18, day: 20, period: 'NOTURNO', serviceType: 'EXTRAORDINARY' });
    const before = db.prepare('SELECT id,position_number,service_type FROM assignments').get();

    await receive(`@Escalante troque @Alex dia 20 noite ${selfReference}`, [bot, alex]);

    assert.deepEqual(db.prepare('SELECT id,position_number,service_type,member_id FROM assignments').get(), {
      ...before, member_id: 1
    });
    assert.match(replies.at(-1).text, /TROCA REALIZADA/);
  });
}

for (const selfReference of ['comigo', 'com mim', 'e eu', 'com Sgt Remetente', '(Sgt Remetente)']) {
  test(`swapping extra services accepts the sender without self mention: ${selfReference}`, async () => {
    addConfirmedAssignment({ memberId: 18, day: 20, period: 'NOTURNO', serviceType: 'EXTRAORDINARY' });
    addConfirmedAssignment({ memberId: 1, day: 21, period: 'DIURNO', serviceType: 'EXTRAORDINARY' });

    await receive(`@Escalante troque @Alex dia 20 noite ${selfReference} dia 21 dia`, [bot, alex]);

    assert.deepEqual(db.prepare(`SELECT a.member_id,a.service_type,s.service_date,s.period FROM assignments a
      JOIN service_slots s ON s.id=a.service_slot_id ORDER BY a.member_id`).all(), [
      { member_id: 1, service_type: 'EXTRAORDINARY', service_date: `${futureYear}-09-20`, period: 'NOTURNO' },
      { member_id: 18, service_type: 'EXTRAORDINARY', service_date: `${futureYear}-09-21`, period: 'DIURNO' }
    ]);
    assert.match(replies.at(-1).text, /TROCA REALIZADA/);
  });
}

for (const text of [
  '@Escalante permute @Alex dia 20 noite comigo',
  '@Escalante permute @Alex dia 20 comigo dia 21 dia',
  '@Escalante permute @Alex dia 20 noite para dia 21 dia',
  '@Escalante troque @Alex dia 20 noite por Sgt Outro'
]) {
  test(`an incomplete or ambiguous exchange with one mention changes nothing: ${text}`, async () => {
    addConfirmedAssignment({ memberId: 18, day: 20, period: 'NOTURNO', serviceType: 'EXTRAORDINARY' });
    addConfirmedAssignment({ memberId: 1, day: 21, period: 'DIURNO', serviceType: 'EXTRAORDINARY' });
    const before = db.prepare('SELECT * FROM assignments ORDER BY id').all();

    await receive(text, [bot, alex]);

    assert.deepEqual(db.prepare('SELECT * FROM assignments ORDER BY id').all(), before);
    assert.doesNotMatch(replies.at(-1).text, /REALIZAD[AO]/);
  });
}

test('replacing another member with the sender still protects ordinary services', async () => {
  addConfirmedAssignment({ memberId: 18, day: 20, period: 'NOTURNO', serviceType: 'ORDINARY' });
  const before = db.prepare('SELECT * FROM assignments').all();

  await receive('@Escalante troque @Alex dia 20 noite por mim', [bot, alex]);

  assert.deepEqual(db.prepare('SELECT * FROM assignments').all(), before);
  assert.match(replies.at(-1).text, /ordinário/i);
});

test('remanejar moves one extra assignment and keeps its parenthetical label', async () => {
  await receive('@Escalante marque @Alex no dia 20 noite', [bot, alex]);
  db.prepare("UPDATE assignments SET display_prefix='licença'").run();
  await receive('@Escalante remaneje @Alex do dia 20 noite para dia 21 dia', [bot, alex]);

  assert.deepEqual(db.prepare(`SELECT a.member_id,a.display_prefix,s.service_date,s.period FROM assignments a
    JOIN service_slots s ON s.id=a.service_slot_id`).all(), [
    { member_id: 18, display_prefix: 'licença', service_date: `${futureYear}-09-21`, period: 'DIURNO' }
  ]);
  assert.match(replies.at(-1).text, /REMANEJAMENTO REALIZADO/);
  assert.match(replies.at(-1).text, /Antes:/);
  assert.match(replies.at(-1).text, /Agora:/);
});

test('a group exchange command never changes an ordinary assignment', async () => {
  const slot = db.prepare("SELECT id FROM service_slots WHERE competency_id=? AND service_date=? AND period='NOTURNO'")
    .get(competency.id, `${futureYear}-09-20`);
  db.prepare(`INSERT INTO assignments
    (service_slot_id,position_number,member_id,service_type,status,protocol,confirmed_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(slot.id, 1, 18, 'ORDINARY', 'CONFIRMED', 'ORDINARY-NOT-REPLACED', stamp, stamp, stamp);

  await receive('@Escalante troque @Alex dia 20 noite por @Outro', [bot, alex, other]);

  assert.deepEqual(db.prepare('SELECT member_id,service_type,protocol FROM assignments').all(), [
    { member_id: 18, service_type: 'ORDINARY', protocol: 'ORDINARY-NOT-REPLACED' }
  ]);
  assert.match(replies.at(-1).text, /ordinário/i);
});

test('only a configured administrator can open a schedule column', async () => {
  await receive('@Escalante abrir 3ª coluna dia 17', [bot]);

  const capacities = db.prepare(`SELECT DISTINCT current_capacity FROM service_slots
    WHERE competency_id=? AND service_date=?`).all(competency.id, `${futureYear}-09-17`);
  assert.deepEqual(capacities, [{ current_capacity: 2 }]);
  assert.match(replies.at(-1).text, /Somente administradores configurados no painel WhatsApp/i);
});

test('status parser recognizes management variants but not parenthetical justifications', () => {
  assert.deepEqual(parseMemberStatusCommand('coloque de férias'), { status: 'VACATION' });
  assert.deepEqual(parseMemberStatusCommand('férias retirar extras'), { status: 'VACATION' });
  assert.deepEqual(parseMemberStatusCommand('férias manter os extras'), { status: 'VACATION' });
  assert.deepEqual(parseMemberStatusCommand('ponha de licença'), { status: 'LEAVE' });
  assert.deepEqual(parseMemberStatusCommand('afastar'), { status: 'AWAY' });
  assert.deepEqual(parseMemberStatusCommand('deixar ativo'), { status: 'ACTIVE' });
  assert.deepEqual(parseMemberStatusCommand('voltar das férias'), { status: 'ACTIVE' });
  assert.deepEqual(parseMemberStatusCommand('retorne das férias'), { status: 'ACTIVE' });
  assert.deepEqual(parseMemberStatusCommand('/voltar-ferias'), { status: 'ACTIVE' });
  assert.deepEqual(parseMemberStatusCommand('/desativado'), { status: 'INACTIVE' });
  assert.equal(parseMemberStatusCommand('dia 17 noite (licença)'), null);
});

test('only a group administrator can change a military status', async () => {
  await receive('@Escalante coloque @Alex de férias', [bot, alex]);

  assert.deepEqual(db.prepare('SELECT operational_status,active FROM members WHERE id=18').get(), {
    operational_status: 'ACTIVE', active: 1
  });
  assert.match(replies.at(-1).text, /Somente administradores do grupo/i);
});

test('a group administrator can set vacation, leave, away, active and inactive without changing authorization', async () => {
  socket.groupMetadata = async () => ({ participants: [{ id: sender, admin: 'admin' }] });
  const cases = [
    ['@Escalante férias @Alex', 'VACATION', 1],
    ['@Escalante ponha @Alex de licença', 'LEAVE', 1],
    ['@Escalante afastar @Alex', 'AWAY', 1],
    ['@Escalante deixar @Alex ativo', 'ACTIVE', 1],
    ['@Escalante desativar @Alex', 'INACTIVE', 0]
  ];
  for (const [text, operationalStatus, active] of cases) {
    await receive(text, [bot, alex]);
    assert.deepEqual(db.prepare('SELECT operational_status,authorization_status,active FROM members WHERE id=18').get(), {
      operational_status: operationalStatus,
      authorization_status: 'AUTHORIZED',
      active
    });
    assert.ok(replies.some((reply) => /SITUAÇÃO ATUALIZADA/i.test(reply.text ?? '')));
  }
});

test('vacation removes ordinary duties without moving or reclassifying remaining extras and sends the updated PDF', async () => {
  socket.groupMetadata = async () => ({ participants: [{ id: sender, admin: 'admin' }] });
  addConfirmedAssignment({ memberId: 18, day: 20, period: 'DIURNO', serviceType: 'ORDINARY' });
  addConfirmedAssignment({ memberId: 19, day: 20, period: 'DIURNO', serviceType: 'EXTRAORDINARY' });

  await receive('@Escalante férias @Alex', [bot, alex]);

  assert.equal(db.prepare('SELECT operational_status FROM members WHERE id=18').get().operational_status, 'VACATION');
  assert.deepEqual(db.prepare(`SELECT member_id,position_number,service_type FROM assignments a JOIN service_slots s ON s.id=a.service_slot_id
    WHERE s.competency_id=? AND s.service_date=? AND s.period='DIURNO' ORDER BY position_number`)
    .all(competency.id, `${futureYear}-09-20`), [{ member_id: 19, position_number: 2, service_type: 'EXTRAORDINARY' }]);
  const slot = db.prepare(`SELECT id FROM service_slots WHERE competency_id=? AND service_date=? AND period='DIURNO'`)
    .get(competency.id, `${futureYear}-09-20`);
  const pdfCells = assignmentCellsBySlot(competency.id).get(slot.id);
  assert.equal(pdfCells.names[0], undefined);
  assert.equal(pdfCells.names[1], 'Sgt Outro');
  assert.equal(pdfCells.types[1], 'EXTRAORDINARY');
  assert.ok(replies.some((reply) => /SITUAÇÃO ATUALIZADA/i.test(reply.text ?? '')));
  assert.ok(replies.every((reply) => !/Ordinários removidos|Extras mantidos|Extras removidos/i.test(reply.text ?? '')));
  assert.ok(replies.some((reply) => reply.document && reply.mimetype === 'application/pdf'));
});

test('vacation immediately removes only ordinary duties and always keeps extras', async () => {
  socket.groupMetadata = async () => ({ participants: [{ id: sender, admin: 'admin' }] });
  addConfirmedAssignment({ memberId: 18, day: 20, period: 'DIURNO', serviceType: 'ORDINARY' });
  addConfirmedAssignment({ memberId: 18, day: 21, period: 'NOTURNO', serviceType: 'EXTRAORDINARY' });

  await receive('@Escalante férias @Alex', [bot, alex]);

  assert.equal(db.prepare('SELECT operational_status FROM members WHERE id=18').get().operational_status, 'VACATION');
  assert.deepEqual(db.prepare('SELECT service_type FROM assignments WHERE member_id=18').all(), [
    { service_type: 'EXTRAORDINARY' }
  ]);
  assert.ok(replies.some((reply) => /SITUAÇÃO ATUALIZADA/i.test(reply.text ?? '')));
  assert.ok(replies.every((reply) => !/Ordinários removidos|Extras mantidos|Extras removidos/i.test(reply.text ?? '')));
});

test('a member on vacation can mark new extraordinary duties', async () => {
  socket.groupMetadata = async () => ({ participants: [{ id: sender, admin: 'superadmin' }] });
  await receive('@Escalante férias @Alex', [bot, alex]);
  await receive('@Escalante marque @Alex dia 21 noite', [bot, alex]);

  assert.equal(db.prepare('SELECT operational_status FROM members WHERE id=18').get().operational_status, 'VACATION');
  assert.deepEqual(db.prepare(`SELECT s.service_date,s.period,a.service_type FROM assignments a
    JOIN service_slots s ON s.id=a.service_slot_id WHERE a.member_id=?`).all(18), [
    { service_date: `${futureYear}-09-21`, period: 'NOTURNO', service_type: 'EXTRAORDINARY' }
  ]);
  assert.match(replies.at(-1).text, /RESULTADO DA MARCAÇÃO/i);
});

test('returning a member from vacation by natural WhatsApp command regenerates the selected scale and sends its PDF', async () => {
  socket.groupMetadata = async () => ({ participants: [{ id: sender, admin: 'admin' }] });
  db.prepare("UPDATE members SET operational_status='VACATION' WHERE id=18").run();

  await receive('@Escalante voltar @Alex das férias', [bot, alex]);

  assert.equal(db.prepare('SELECT operational_status FROM members WHERE id=18').get().operational_status, 'ACTIVE');
  assert.ok(replies.some((reply) => /SITUAÇÃO ATUALIZADA/i.test(reply.text ?? '')));
  assert.ok(replies.every((reply) => !/escala ordinária.*foi regerada/i.test(reply.text ?? '')));
  assert.ok(replies.some((reply) => reply.document && reply.mimetype === 'application/pdf'));
});

test('WhatsApp opens the fifth column on selected dates and closes it with the fourth', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  const capacities = (day) => db.prepare('SELECT DISTINCT current_capacity FROM service_slots WHERE competency_id=? AND service_date=?')
    .all(competency.id, `${futureYear}-09-${day}`).map(row => row.current_capacity);
  await receive('@Escalante abrir quinta coluna dias 17 e 18', [bot]);
  assert.deepEqual(capacities(17), [5]);
  assert.deepEqual(capacities(18), [5]);
  assert.deepEqual(capacities(19), [2]);
  await receive('/abrir 3 coluna dia 17', []);
  assert.deepEqual(capacities(17), [5]);
  await receive('/fechar quarta coluna dia 17', []);
  assert.deepEqual(capacities(17), [3]);
  await receive('/fechar 5 colina dia 18', []);
  assert.deepEqual(capacities(18), [4]);
});

test('a configured administrator can open the fourth column on one date only', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);

  await receive('@Escalante liberar 4ª coluna dia 17', [bot]);

  assert.match(replies.at(-1).text, /4ª COLUNA ABERTA/);
  assert.deepEqual(db.prepare(`SELECT service_date,third_column_open,fourth_column_open
    FROM schedule_pdf_column_releases WHERE competency_id=?`).all(competency.id), [
    { service_date: `${futureYear}-09-17`, third_column_open: 1, fourth_column_open: 1 }
  ]);
  assert.deepEqual(db.prepare(`SELECT service_date,current_capacity FROM service_slots
    WHERE competency_id=? AND service_date IN (?,?) AND period='DIURNO' ORDER BY service_date`)
    .all(competency.id, `${futureYear}-09-17`, `${futureYear}-09-18`), [
    { service_date: `${futureYear}-09-17`, current_capacity: 4 },
    { service_date: `${futureYear}-09-18`, current_capacity: 2 }
  ]);
  assert.match(replies.at(-1).text, /4ª COLUNA ABERTA/);
  assert.match(replies.at(-1).text, new RegExp(`Data: 17/09/${futureYear}`));
  assert.doesNotMatch(replies.at(-1).text, /fila|antiguidade/i);
});

test('/conrograma accepts the common typo and shows the marking schedule', async () => {
  db.prepare('UPDATE members SET seniority_position=? WHERE id=?').run(1, 1);
  db.prepare('UPDATE members SET seniority_position=? WHERE id=?').run(2, 18);
  db.prepare('UPDATE members SET seniority_position=? WHERE id=?').run(3, 19);
  const saveDeadline = db.prepare(`INSERT INTO marking_deadlines
    (member_id,deadline_at,updated_by,updated_at) VALUES (?,?,1,?)`);
  saveDeadline.run(1, `${futureYear}-09-01T08:00:00.000Z`, stamp);
  saveDeadline.run(18, `${futureYear}-09-01T09:00:00.000Z`, stamp);
  saveDeadline.run(19, `${futureYear}-09-01T10:00:00.000Z`, stamp);

  await receive('/conrograma', []);

  assert.match(replies.at(-1).text, /CRONOGRAMA DA ESCALA DE/);
  assert.match(replies.at(-1).text, /Sgt Remetente/);
  assert.match(replies.at(-1).text, /Sgt Alex/);
});

test('a started schedule announces the queue and adds a new date heading when deadlines cross midnight', async () => {
  db.prepare('UPDATE members SET seniority_position=? WHERE id=?').run(1, 1);
  db.prepare('UPDATE members SET seniority_position=? WHERE id=?').run(2, 18);
  db.prepare('UPDATE members SET seniority_position=? WHERE id=?').run(3, 19);
  const saveDeadline = db.prepare(`INSERT INTO marking_deadlines
    (member_id,deadline_at,updated_by,updated_at) VALUES (?,?,1,?)`);
  saveDeadline.run(1, `${futureYear}-09-25T08:00:00`, stamp);
  saveDeadline.run(18, `${futureYear}-09-25T09:00:00`, stamp);
  saveDeadline.run(19, `${futureYear}-09-26T08:00:00`, stamp);

  const schedule = await buildMarkingSchedule({ competencyId: competency.id, column: 2, started: true });

  assert.match(schedule.text, /ESCALA DE SETEMBRO/);
  assert.match(schedule.text, /A marcação pode iniciar agora/);
  assert.match(schedule.text, /25\/09\/\d{4}/);
  assert.match(schedule.text, /2ª coluna/);
  assert.match(schedule.text, /1\. Sgt Remetente — até 08h/);
  assert.match(schedule.text, /2\. Sgt Alex — até 09h/);
  assert.match(schedule.text, /26\/09\/\d{4}/);
  assert.match(schedule.text, /3\. Sgt Outro — até 08h/);
  assert.doesNotMatch(schedule.text, /REGRA DA RODADA|fila vale somente/i);
});

test('a future schedule date announces 06:00 as the beginning instead of saying it starts now', async () => {
  const saveDeadline = db.prepare(`INSERT INTO marking_deadlines
    (member_id,deadline_at,updated_by,updated_at) VALUES (?,?,1,?)`);
  saveDeadline.run(1, `${futureYear}-09-25T08:00:00`, stamp);
  saveDeadline.run(18, `${futureYear}-09-25T09:00:00`, stamp);
  saveDeadline.run(19, `${futureYear}-09-25T10:00:00`, stamp);

  const schedule = await buildMarkingSchedule({
    competencyId: competency.id,
    column: 2,
    started: true,
    startsAt: `${futureYear}-09-25T06:00:00`
  });

  assert.match(schedule.text, new RegExp(`25/09/${futureYear} às 06:00`));
  assert.doesNotMatch(schedule.text, /pode iniciar agora/i);
});

test('marking is blocked until the programmed queue start time', async () => {
  setting.run('bot_marking_round_starts_at', new Date(Date.now() + 86_400_000).toISOString(), stamp);

  await receive('@Escalante dia 20 noite', [bot]);

  assert.deepEqual(assignedIds(), []);
  assert.match(replies.at(-1).text, /fila de marcação começará/i);
});

test('the queue ends and becomes free instead of continuing on the next date', async () => {
  db.prepare('UPDATE members SET seniority_position=NULL').run();
  db.prepare('UPDATE members SET seniority_position=1 WHERE id=1').run();
  db.prepare('UPDATE members SET seniority_position=2 WHERE id=18').run();
  db.prepare(`INSERT INTO marking_deadlines (member_id,deadline_at,updated_by,updated_at) VALUES
    (1,?,1,?),(18,?,1,?)`).run(`${futureYear}-09-25T08:00:00`, stamp, `${futureYear}-09-26T08:00:00`, stamp);
  db.prepare(`INSERT INTO marking_turns (member_id,deadline_at,active,created_by,created_at)
    VALUES (1,?,1,1,?)`).run(`${futureYear}-09-25T08:00:00`, stamp);

  await receive('/passo a vez', []);

  assert.equal(db.prepare('SELECT COUNT(*) total FROM marking_turns WHERE active=1').get().total, 0);
  assert.match(replies.at(-1).text, /marcação agora está livre/i);
});

test('a complete pasted schedule reads one date, column, members and deadline hours', () => {
  const plan = parseMarkingSchedulePlan(`ESCALA DE SETEMBRO

A marcação pode iniciar agora

25/09/${futureYear}

2ª coluna

1. Sgt Remetente — até 08h
2. Sgt Alex — até 09h30
3. Sgt Outro — até 10h`);

  assert.equal(plan.error, null);
  assert.equal(plan.month, 9);
  assert.equal(plan.year, futureYear);
  assert.equal(plan.column, 2);
  assert.deepEqual(plan.entries.map((item) => ({ number: item.number, name: item.name })), [
    { number: 1, name: 'Sgt Remetente' },
    { number: 2, name: 'Sgt Alex' },
    { number: 3, name: 'Sgt Outro' }
  ]);
  assert.equal(new Date(plan.entries[0].deadlineAt).getHours(), 8);
  assert.equal(new Date(plan.entries[1].deadlineAt).getMinutes(), 30);
  assert.equal(new Date(plan.entries[2].deadlineAt).getDate(), 25);
});

test('an October scale can have its marking schedule on the previous September', () => {
  const plan = parseMarkingSchedulePlan(`ESCALA DE OUTUBRO
A marcação pode iniciar agora
Sexta-feira – 25/09/2026
2ª coluna
1. Sgt Remetente — até 08h
2. Sgt Alex — até 09h`);

  assert.equal(plan.error, null);
  assert.equal(plan.month, 10);
  assert.equal(plan.year, 2026);
  assert.match(plan.entries[0].deadlineAt, /^2026-09-25T/);
});

test('a pasted schedule rejects a weekday that does not match its date', () => {
  const plan = parseMarkingSchedulePlan(`ESCALA DE OUTUBRO
A marcação pode iniciar agora
Sexta-feira – 25/10/2026
2ª coluna
1. Sgt Remetente — até 08h`);

  assert.match(plan.error, /25\/10\/2026 cai em Domingo, não em Sexta-feira/i);
});

test('a pasted schedule cannot continue automatically on a second date', () => {
  const plan = parseMarkingSchedulePlan(`ESCALA DE SETEMBRO
A marcação pode iniciar agora
25/09/${futureYear}
2ª coluna
1. Sgt Remetente — até 08h
26/09/${futureYear}
2. Sgt Alex — até 09h
3. Sgt Outro — até 10h`);

  assert.match(plan.error, /mesmo dia|novo cronograma/i);
});

test('only a configured administrator can import and start a complete pasted schedule', async () => {
  await receive(`@Escalante
ESCALA DE SETEMBRO
A marcação pode iniciar agora
25/09/${futureYear}
2ª coluna
1. Sgt Remetente — até 08h
2. Sgt Alex — até 09h
3. Sgt Outro — até 10h`, [bot]);

  assert.match(replies.at(-1).text, /Somente administradores configurados no painel WhatsApp podem preencher horários e iniciar a fila/i);
});

test('an imported schedule accepts a subset and skips omitted eligible members', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);

  await receive(`@Escalante
ESCALA DE SETEMBRO
A marcação pode iniciar agora
25/09/${futureYear}
2ª coluna
1. Sgt Remetente — até 08h
2. Sgt Outro — até 09h`, [bot]);

  assert.doesNotMatch(replies.at(-1).text, /lista completa|possui 2 militar/i);
  assert.deepEqual(db.prepare('SELECT member_id FROM marking_deadlines ORDER BY deadline_at').all(), [
    { member_id: 1 },
    { member_id: 19 }
  ]);
  db.prepare(`INSERT INTO marking_turns (member_id,deadline_at,active,created_by,created_at)
    VALUES (1,?,1,1,?)`).run(`${futureYear}-09-25T08:00:00`, stamp);

  setting.run('bot_marking_round_starts_at', '', stamp);
  await receive('/passo a vez', []);

  assert.equal(db.prepare('SELECT member_id FROM marking_turns WHERE active=1').get().member_id, 19);
});

test('a member on vacation remains in the pasted schedule and marking queue', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  db.prepare("UPDATE members SET operational_status='VACATION' WHERE id=18").run();

  await receive(`@Escalante
ESCALA DE SETEMBRO
A marcação pode iniciar agora
25/09/${futureYear}
2ª coluna
1. Sgt Remetente — até 08h
2. Sgt Alex — até 09h
3. Sgt Outro — até 10h`, [bot]);

  assert.doesNotMatch(replies.at(-1).text, /Não encontrei.*Alex|lista completa|possui.*apto/i);
  assert.match(replies.at(-1).text, /CRONOGRAMA (?:PROGRAMADO|INICIADO)|Horários do cronograma salvos/i);
  assert.deepEqual(db.prepare('SELECT member_id FROM marking_deadlines ORDER BY deadline_at').all(), [
    { member_id: 1 },
    { member_id: 18 },
    { member_id: 19 }
  ]);
  const displayed = await buildMarkingSchedule({ competencyId: competency.id, column: 2 });
  assert.match(displayed.text, /Sgt Alex — até 09h/);
});

test('starting the schedule is recognized and restricted to configured administrators', async () => {
  await receive('@Escalante começar cronograma', [bot]);

  assert.match(replies.at(-1).text, /Somente administradores configurados no painel WhatsApp podem iniciar ou reiniciar/i);
});

test('an administrator must provide the start date and column when starting a schedule', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);

  await receive('@Escalante começar cronograma', [bot]);

  assert.match(replies.at(-1).text, /Informe a coluna/i);
});

for (const command of ['/iniciar marcação', '/iniciar marcacao', '/começar marcação', '/marcação', '/marcacao', '@Escalante iniciar a marcação', '@Escalante marcação']) {
  test(`${command} uses the saved schedule start command and checks configured administrator permission`, async () => {
    const mentions = command.startsWith('/') ? [] : [bot];
    const quoted = { participant: other, quotedMessage: { conversation: 'dia 20 noite' } };
    await receive(command, mentions, quoted);
    assert.match(replies.at(-1).text, /Somente administradores configurados no painel WhatsApp podem iniciar a marcação/);
    assert.deepEqual(assignedIds(), []);
    setting.run('whatsapp_admin_member_ids', '[1]', stamp);
    await receive(command, mentions, quoted);
    // This integration socket is deliberately disconnected from real WhatsApp.
    // Reaching the starter proves that no new date/column was requested and
    // the quoted person's booking was not executed.
    assert.match(replies.at(-1).text, /Não foi possível iniciar a marcação: WhatsApp desconectado/);
    assert.deepEqual(assignedIds(), []);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM marking_turns WHERE active=1').get().n, 0);
  });
}

test('iniciar marcacao with date and column still accepts the explicit schedule format', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  await receive(`/iniciar marcação dia 25/09/${futureYear} 2ª coluna`, []);
  assert.match(replies.at(-1).text, /Não foi possível iniciar o cronograma: WhatsApp desconectado/);
});

for (const selector of ['dezembro', 'dezebro', 'mês 12', '12', '12/ANO', 'dezembro de ANO']) test(`saved schedule start accepts month ${selector}`, async () => {
  const target = generatedMonth(futureYear, 12);
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  const before = db.prepare('SELECT * FROM system_settings ORDER BY key').all();
  await receive(`@Escalante iniciar marcação ${selector.replace('ANO', String(futureYear))}`, [bot]);
  assert.match(replies.at(-1).text, /WhatsApp desconectado/);
  assert.ok(replies.at(-1).text.includes(target.name));
  assert.deepEqual(db.prepare('SELECT * FROM system_settings ORDER BY key').all(), before);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM marking_turns WHERE active=1').get().n, 0);
});

test('saved schedule month selection rejects unknown, multiple or ungenerated months before writing', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  const before = db.prepare('SELECT * FROM system_settings ORDER BY key').all();
  for (const suffix of ['fevereiro de 2098', 'mês 13', 'dezembro e novembro', 'mes inexistente']) {
    await receive(`/iniciar marcação ${suffix}`, []);
    assert.match(replies.at(-1).text, /não foi gerada|não foi gerado|ainda não foi gerada|Mês inválido|somente um mês|mês válido/);
    assert.deepEqual(db.prepare('SELECT * FROM system_settings ORDER BY key').all(), before);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM marking_turns WHERE active=1').get().n, 0);
  }
});

test('explicit month on a marking start never bypasses configured admin permission', async () => {
  generatedMonth(futureYear, 12);
  await receive('/iniciar marcação dezembro', []);
  assert.match(replies.at(-1).text, /Somente administradores configurados/);
  assert.equal(activeCompetency().id, competency.id);
});

test('iniciar marcacao mes que vem uses the next calendar month, not the month after the current selection', async () => {
  const current = new Date();
  const next = new Date(current.getFullYear(), current.getMonth() + 1, 1);
  const target = generatedMonth(next.getFullYear(), next.getMonth() + 1);
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  await receive('@Escalante iniciar marcação mês que vem', [bot]);
  assert.match(replies.at(-1).text, /WhatsApp desconectado/);
  assert.ok(replies.at(-1).text.includes(target.name));
  assert.equal(activeCompetency().id, competency.id);
});

test('a configured administrator can stop a scheduled queue and leave marking free', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  const futureStart = new Date(Date.now() + 86_400_000).toISOString();
  db.prepare(`INSERT INTO marking_turns (member_id,deadline_at,active,created_by,created_at)
    VALUES (1,?,1,1,?)`).run(futureStart, stamp);
  setting.run('bot_marking_round_starts_at', futureStart, stamp);

  await receive('@Escalante parar cronograma', [bot]);

  assert.equal(db.prepare('SELECT COUNT(*) total FROM marking_turns WHERE active=1').get().total, 0);
  assert.equal(db.prepare("SELECT value FROM system_settings WHERE key='bot_marking_round_starts_at'").get().value, '');
  assert.match(replies.at(-1).text, /CRONOGRAMA ENCERRADO/i);
  assert.match(replies.at(-1).text, /marcação agora está livre/i);
});

test('only a configured administrator can stop the marking queue', async () => {
  db.prepare(`INSERT INTO marking_turns (member_id,deadline_at,active,created_by,created_at)
    VALUES (1,?,1,1,?)`).run(new Date(Date.now() + 86_400_000).toISOString(), stamp);

  await receive('@Escalante deixar a marcação livre', [bot]);

  assert.equal(db.prepare('SELECT COUNT(*) total FROM marking_turns WHERE active=1').get().total, 1);
  assert.match(replies.at(-1).text, /Somente administradores configurados no painel WhatsApp podem encerrar/i);
});

test('a configured administrator can open the fourth column on the whole month except selected days', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);

  await receive('@Escalante abrir 4ª coluna exceto dias 17 e 18', [bot]);

  assert.match(replies.at(-1).text, /exceto: 17\/09\/\d{4}, 18\/09\/\d{4}/i);
  assert.doesNotMatch(replies.at(-1).text, /fila|antiguidade/i);
  assert.deepEqual(db.prepare(`SELECT service_date,current_capacity FROM service_slots
    WHERE competency_id=? AND service_date IN (?,?,?) AND period='DIURNO' ORDER BY service_date`)
    .all(competency.id, `${futureYear}-09-16`, `${futureYear}-09-17`, `${futureYear}-09-18`), [
    { service_date: `${futureYear}-09-16`, current_capacity: 4 },
    { service_date: `${futureYear}-09-17`, current_capacity: 2 },
    { service_date: `${futureYear}-09-18`, current_capacity: 2 }
  ]);
});

test('a configured administrator can open a column only on selected days with slash command', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);

  await receive('/abrir 4ª coluna somente dias 5, 10 e 20', []);

  assert.deepEqual(db.prepare(`SELECT service_date,current_capacity FROM service_slots
    WHERE competency_id=? AND service_date IN (?,?,?,?) AND period='DIURNO' ORDER BY service_date`)
    .all(competency.id, `${futureYear}-09-05`, `${futureYear}-09-06`, `${futureYear}-09-10`, `${futureYear}-09-20`), [
    { service_date: `${futureYear}-09-05`, current_capacity: 4 },
    { service_date: `${futureYear}-09-06`, current_capacity: 2 },
    { service_date: `${futureYear}-09-10`, current_capacity: 4 },
    { service_date: `${futureYear}-09-20`, current_capacity: 4 }
  ]);
});

test('a configured administrator can open a column on the whole month with natural variations', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);

  await receive('@Escalante abrir 4 coluna em todos os dias', [bot]);

  const capacities = db.prepare(`SELECT DISTINCT current_capacity FROM service_slots
    WHERE competency_id=? ORDER BY current_capacity`).all(competency.id);
  assert.deepEqual(capacities, [{ current_capacity: 4 }]);
});

test('a configured administrator can use menos as a synonym for exceto', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);

  await receive('@Escalante abrir quarta coluna menos os dias 5 e 10', [bot]);

  assert.deepEqual(db.prepare(`SELECT service_date,current_capacity FROM service_slots
    WHERE competency_id=? AND service_date IN (?,?,?) AND period='DIURNO' ORDER BY service_date`)
    .all(competency.id, `${futureYear}-09-05`, `${futureYear}-09-06`, `${futureYear}-09-10`), [
    { service_date: `${futureYear}-09-05`, current_capacity: 2 },
    { service_date: `${futureYear}-09-06`, current_capacity: 4 },
    { service_date: `${futureYear}-09-10`, current_capacity: 2 }
  ]);
});

for (const selector of ['mês 11', 'novembro', `11/${futureYear}`]) {
  test(`column commands respect explicit ${selector} without changing the selected month`, async () => {
    setting.run('whatsapp_admin_member_ids', '[1]', stamp);
    const { competency: target } = ensureCompetencySchedule(`${futureYear}-11-01`);
    db.prepare('UPDATE competencies SET generated_at=? WHERE id=?').run(stamp, target.id);
    await receive(`@Escalante abrir terceira coluna dia 5 no ${selector}`, [bot]);
    assert.match(replies.at(-1).text, /3ª COLUNA ABERTA/);
    assert.match(replies.at(-1).text, /05\/11\//);
    assert.deepEqual(db.prepare('SELECT DISTINCT service_date,current_capacity FROM service_slots WHERE competency_id=? AND current_capacity>2').all(target.id),
      [{ service_date: `${futureYear}-11-05`, current_capacity: 3 }]);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM service_slots WHERE competency_id=? AND current_capacity<>2').get(competency.id).n, 0);
    assert.equal(activeCompetency().id, competency.id);
    await receive(`/abrir 4 coluna no ${selector} menos dias 5 e 10`, []);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM service_slots WHERE competency_id=? AND current_capacity=4').get(target.id).n, 56);
    await receive(`/fechar quarta coluna dias 6 e 7 no ${selector}`, []);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM service_slots WHERE competency_id=? AND service_date IN (?,?) AND current_capacity=3').get(target.id, `${futureYear}-11-06`, `${futureYear}-11-07`).n, 4);
    assert.equal(activeCompetency().id, competency.id);
  });
}

test('relative next-month column commands use the calendar month instead of the selected future scale', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  const next = new Date(); next.setDate(1); next.setMonth(next.getMonth() + 1);
  const key = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}`;
  const { competency: target } = ensureCompetencySchedule(`${key}-01`);
  db.prepare('UPDATE competencies SET generated_at=? WHERE id=?').run(stamp, target.id);
  for (const phrase of ['do mês que vem', 'no próximo mês', 'no proximi mes', 'do mês seguinte']) {
    await receive(`@Escalante abrir 3 coluna dia 5 ${phrase}`, [bot]);
    assert.match(replies.at(-1).text, /3ª COLUNA ABERTA/);
    assert.match(replies.at(-1).text, new RegExp(`05/${String(next.getMonth() + 1).padStart(2, '0')}/${next.getFullYear()}`));
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM service_slots WHERE competency_id=? AND current_capacity=3').get(target.id).n, 2);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM service_slots WHERE competency_id=? AND current_capacity<>2').get(competency.id).n, 0);
  assert.equal(activeCompetency().id, competency.id);
});

test('invalid and ungenerated column months do not alter the selected scale or create another month', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  const before = db.prepare('SELECT COUNT(*) n FROM competencies').get().n;
  for (const phrase of ['mês 13', 'novembro e dezembro', 'mês 11/2098']) {
    await receive(`@Escalante abrir terceira coluna dia 5 no ${phrase}`, [bot]);
    assert.match(replies.at(-1).text, /inválido|somente um mês|ainda não foi gerada/i);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM service_slots WHERE current_capacity<>2').get().n, 0);
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM competencies').get().n, before);
  assert.equal(activeCompetency().id, competency.id);
});

test('explicit month does not bypass the panel administrator permission for columns', async () => {
  await receive('@Escalante abrir terceira coluna dia 5 do próximo mês', [bot]);
  assert.match(replies.at(-1).text, /Somente administradores configurados/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM service_slots WHERE current_capacity<>2').get().n, 0);
  assert.equal(activeCompetency().id, competency.id);
});

test('occupied-column confirmation retains the explicit target month when resent', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  const { competency: target } = ensureCompetencySchedule(`${futureYear}-11-01`);
  db.prepare('UPDATE competencies SET generated_at=? WHERE id=?').run(stamp, target.id);
  await receive(`@Escalante abrir quarta coluna dia 17 mês 11/${futureYear}`, [bot]);
  const slot = db.prepare("SELECT id FROM service_slots WHERE competency_id=? AND service_date=? AND period='DIURNO'").get(target.id, `${futureYear}-11-17`);
  db.prepare(`INSERT INTO assignments (service_slot_id,position_number,member_id,service_type,status,protocol,confirmed_at,created_at,updated_at)
    VALUES (?,4,18,'EXTRAORDINARY','CONFIRMED','NEXT-MONTH-COLUMN',?,?,?)`).run(slot.id, stamp, stamp, stamp);
  await receive(`@Escalante fechar quarta coluna dia 17 mês 11/${futureYear}`, [bot]);
  const warning = replies.at(-1).text;
  assert.match(warning, /NÃO FOI FECHADA/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM assignments').get().n, 1);
  const confirmation = warning.match(/\*(@Escalante fechar[^*]+EXCLUA)\*/)?.[1];
  assert.ok(confirmation);
  assert.ok(confirmation.includes(`11/${futureYear}`));
  await receive(confirmation, [bot]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM assignments').get().n, 0);
  assert.equal(db.prepare('SELECT current_capacity FROM service_slots WHERE id=?').get(slot.id).current_capacity, 3);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM service_slots WHERE competency_id=? AND current_capacity<>2').get(competency.id).n, 0);
  assert.equal(activeCompetency().id, competency.id);
});

test('closing an occupied column warns first and only deletes after EXCLUA', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  const serviceDate = `${futureYear}-09-17`;
  const slot = db.prepare(`SELECT id FROM service_slots WHERE competency_id=? AND service_date=? AND period='DIURNO'`)
    .get(competency.id, serviceDate);
  db.prepare(`INSERT INTO schedule_pdf_column_releases
    (competency_id,service_date,third_column_open,fourth_column_open,updated_by,updated_at)
    VALUES (?,?,1,1,1,?)`).run(competency.id, serviceDate, stamp);
  db.prepare('UPDATE service_slots SET current_capacity=4 WHERE competency_id=? AND service_date=?').run(competency.id, serviceDate);
  db.prepare(`INSERT INTO assignments
    (service_slot_id,position_number,member_id,service_type,status,protocol,confirmed_at,created_at,updated_at)
    VALUES (?,4,?,'EXTRAORDINARY','CONFIRMED',?,?,?,?)`).run(slot.id, 18, 'COLUMN-4-TEST', stamp, stamp, stamp);

  await receive('@Escalante fechar 4ª coluna dia 17', [bot]);

  assert.equal(db.prepare('SELECT COUNT(*) total FROM assignments').get().total, 1);
  assert.equal(db.prepare('SELECT current_capacity FROM service_slots WHERE id=?').get(slot.id).current_capacity, 4);
  assert.match(replies.at(-1).text, /NÃO FOI FECHADA/);
  assert.match(replies.at(-1).text, /EXCLUA/);

  await receive('@Escalante fechar 4ª coluna dia 17 EXCLUA', [bot]);

  assert.equal(db.prepare('SELECT COUNT(*) total FROM assignments').get().total, 0);
  assert.equal(db.prepare('SELECT current_capacity FROM service_slots WHERE id=?').get(slot.id).current_capacity, 3);
  assert.match(replies.at(-1).text, /4ª COLUNA FECHADA/);
  assert.match(replies.at(-1).text, /1 marcação\(ões\) excluída/);
});

for (const [suffix, expectedPeriods] of [
  ['20 , dia', ['DIURNO']],
  ['20, noite', ['NOTURNO']],
  ['20, 24 horas', ['DIURNO', 'NOTURNO']]
]) {
  test(`mentioned member request "dia ${suffix}" saves only the requested shifts`, async () => {
    await receive(`@Escalante marque @Debiloide no dia ${suffix}`, [bot, alex]);
    const saved = db.prepare(`SELECT a.member_id,s.period FROM assignments a JOIN service_slots s ON s.id=a.service_slot_id
      ORDER BY s.period`).all();
    assert.deepEqual(saved, expectedPeriods.map(period => ({ member_id: 18, period })));
    if (expectedPeriods.length === 1) assert.doesNotMatch(replies[0].text, /24 horas confirmado/);
  });
}

test('explicit periods take precedence over default 24h in day lists', () => {
  const full = ['DIURNO', 'NOTURNO'];
  for (const [input, expected] of [
    ['dia 20, dia', [{ day: 20, periods: ['DIURNO'] }]],
    ['dia 20,noite', [{ day: 20, periods: ['NOTURNO'] }]],
    ['dia 20 à noite', [{ day: 20, periods: ['NOTURNO'] }]],
    ['dia 20 de dia', [{ day: 20, periods: ['DIURNO'] }]],
    ['dia 20, 24h', [{ day: 20, periods: full }]],
    ['dia 20', [{ day: 20, periods: full }]],
    ['04; 05 noite', [{ day: 4, periods: full }, { day: 5, periods: ['NOTURNO'] }]],
    ['20, 21 noite', [{ day: 20, periods: ['NOTURNO'] }, { day: 21, periods: ['NOTURNO'] }]],
    ['20 e 21 dia', [{ day: 20, periods: ['DIURNO'] }, { day: 21, periods: ['DIURNO'] }]],
    ['20, dia; 21, noite', [{ day: 20, periods: ['DIURNO'] }, { day: 21, periods: ['NOTURNO'] }]]
  ]) assert.deepEqual(parseNaturalChoices(input), expected, input);
});

for (const input of ['20 dia ou noite', '20, 12h', '20 dia; 32 noite', '20 dia; 21 notie', '20/10 noite', '31/09 dia']) {
  test(`uncertain delegated command writes nothing: ${input}`, async () => {
    await receive(`@Escalante marque @Alex ${input}`);
    assert.deepEqual(assignedIds(), []);
    assert.match(replies[0].text, /Nenhuma (marcação|alteração) foi feita/);
  });
}
test('a list with clock times records the right dates, shifts and member', async () => {
  await receive('@Escalante coloque @Alex dia 20 das 07h às 19h; dia 21 das 19h às 07h');
  assert.deepEqual(db.prepare(`SELECT a.member_id,s.service_date,s.period FROM assignments a
    JOIN service_slots s ON s.id=a.service_slot_id ORDER BY s.service_date,s.period`).all(), [
    { member_id: 18, service_date: `${futureYear}-09-20`, period: 'DIURNO' },
    { member_id: 18, service_date: `${futureYear}-09-21`, period: 'NOTURNO' }
  ]);
});

function generatedMonth(year, month) {
  const { competency: item } = ensureCompetencySchedule(`${year}-${String(month).padStart(2, '0')}-01`);
  db.prepare('UPDATE competencies SET generated_at=? WHERE id=?').run(stamp, item.id);
  return item;
}
function bookedDates() {
  return db.prepare(`SELECT a.member_id,s.service_date,s.period FROM assignments a
    JOIN service_slots s ON s.id=a.service_slot_id ORDER BY s.service_date,s.period,a.member_id`).all();
}

for (const [command, memberId, expected] of [
  ['@Escalante lançar no mês de dezembro os dias:\n24 horas: 1, 8, 14, 17, 22, 29\n\n12 horas noite: 3, 4, 11, 21', 1,
    { full: [1, 8, 14, 17, 22, 29], night: [3, 4, 11, 21] }],
  ['/marcar no mês de dezembro os dias\n01, 09, 14, 22, 29', 1, { full: [1, 9, 14, 22, 29] }],
  ['@Escalante lançar Sgt Alex no mês de dezembro nos dias:\n12hrs dia:\n02, 05\n24hrs: 01, 09', 18,
    { full: [1, 9], day: [2, 5] }],
]) test('booking lists resolve the recipient, month and each shift: ' + command, async () => {
  generatedMonth(futureYear, 12);
  await receive(command, command.startsWith('/') ? [] : [bot], {
    participant: other, quotedMessage: { conversation: 'Segue a escala.' }
  });
  const rows = bookedDates();
  const slots = rows.map(row => Number(row.service_date.slice(-2)) + ' ' + row.period);
  assert.deepEqual(slots.sort(), [
    ...expected.full.flatMap(day => [day + ' DIURNO', day + ' NOTURNO']),
    ...(expected.day ?? []).map(day => day + ' DIURNO'),
    ...(expected.night ?? []).map(day => day + ' NOTURNO')
  ].sort(), replies[0]?.text);
  assert.ok(rows.every(row => row.member_id === memberId && row.service_date.startsWith(futureYear + '-12-')));
  assert.equal(activeCompetency().id, competency.id);
  assert.match(replies[0].text, /dezembro/i);
});

test('an ambiguous twelve-hour section rejects the whole booking', async () => {
  await receive('@Escalante lançar os dias:\n24h: 01, 09\n12horas: 03, 11', [bot]);
  assert.deepEqual(bookedDates(), []);
  assert.match(replies[0].text, /informe dia ou noite/i);
});

for (const selection of ['dia 12 *24h', '"dia 22" 24h']) test(`lancar a written registered name accepts ${selection} without booking the sender`, async () => {
  db.prepare("UPDATE members SET operational_name='Duarte' WHERE id=18").run();
  await receive(`@Escalante lançar o Sgt Duarte ${selection}`, [bot]);
  assert.deepEqual(assignedIds(), [18, 18]);
  assert.match(replies[0].text, /DUARTE/);
  assert.ok(replies[0].text.includes(competency.name));
});

test('a written target takes priority over the quoted author', async () => {
  await receive('@Escalante lançar o Sgt Alex dia 20 noite', [bot], { participant: other, quotedMessage: { conversation: 'teste' } });
  assert.deepEqual(assignedIds(), [18]);
});

test('unknown or ambiguous written names never fall back to the sender', async () => {
  await receive('@Escalante lançar o Sgt Desconhecido dia 20 24h', [bot]);
  assert.deepEqual(assignedIds(), []);
  assert.match(replies.at(-1).text, /Não identifiquei/);
  db.prepare("UPDATE members SET operational_name='Alex' WHERE id=19").run();
  await receive('@Escalante lançar Alex dia 20 noite', [bot]);
  assert.deepEqual(assignedIds(), []);
  assert.match(replies.at(-1).text, /Não identifiquei/);
});

for (const verb of ['desmarcar', 'desmarca', 'desmarque', 'cancelar', 'cancela', 'cancele']) test(`${verb} removes only the extra and leaves the other member, ordinary and column intact`, async () => {
  addConfirmedAssignment({ memberId: 1, period: 'DIURNO', serviceType: 'ORDINARY' });
  addConfirmedAssignment({ memberId: 1, period: 'NOTURNO', serviceType: 'EXTRAORDINARY' });
  addConfirmedAssignment({ memberId: 18, period: 'NOTURNO', serviceType: 'EXTRAORDINARY' });
  const remaining = db.prepare('SELECT * FROM assignments WHERE service_type=\'ORDINARY\' OR member_id=18 ORDER BY id').all();
  await receive(`@Escalante ${verb} dia 20 24h`, [bot]);
  assert.deepEqual(db.prepare('SELECT * FROM assignments ORDER BY id').all(), remaining);
  assert.ok(replies.at(-1).text.includes(competency.name));
});

for (const command of [
  'retirar o serviço do dia 19', 'retirar meu serviço dia 19', 'retirar o meu serviço do dia 19',
  'retira meus serviços do dia 19', 'cancelar minha marcação do dia 19', 'desmarcar minhas marcações dia 19',
  'retirar eu dia 19', 'retirar mim dia 19', 'eu quero retirar o serviço do dia 19',
  'retirar dia 19', '/retirar o serviço do dia 19', 'desmarcar o extra dia 19'
]) test(`${command} removes only the actual sender extras without requiring a self mention`, async () => {
  for (const period of ['DIURNO', 'NOTURNO']) {
    addConfirmedAssignment({ memberId: 1, day: 19, period, serviceType: 'EXTRAORDINARY' });
    addConfirmedAssignment({ memberId: 18, day: 19, period, serviceType: 'EXTRAORDINARY' });
  }
  addConfirmedAssignment({ memberId: 1, day: 20, period: 'DIURNO', serviceType: 'ORDINARY' });
  const preserved = db.prepare("SELECT * FROM assignments WHERE member_id<>1 OR service_type='ORDINARY' ORDER BY id").all();
  await receive(command.startsWith('/') ? command : `@Escalante ${command}`, command.startsWith('/') ? [] : [bot]);
  assert.deepEqual(db.prepare('SELECT * FROM assignments ORDER BY id').all(), preserved);
  assert.match(replies.at(-1).text, /RETIRADA PARA SGT REMETENTE/);
  assert.ok(replies.at(-1).text.includes(competency.name));
});

test('self removal replying to another member never targets the quoted author', async () => {
  for (const memberId of [1, 18]) addConfirmedAssignment({ memberId, day: 19, serviceType: 'EXTRAORDINARY' });
  const preserved = db.prepare('SELECT * FROM assignments WHERE member_id=18').all();
  await receive('@Escalante retirar meu serviço dia 19 noite', [bot], { participant: alex, quotedMessage: { conversation: 'Meu extra do dia 19' } });
  assert.deepEqual(db.prepare('SELECT * FROM assignments').all(), preserved);
  assert.match(replies.at(-1).text, /RETIRADA PARA SGT REMETENTE/);
});

test('removal with no name replying to the bot and a period before the date uses the sender', async () => {
  for (const period of ['DIURNO', 'NOTURNO']) addConfirmedAssignment({ memberId: 1, day: 19, period, serviceType: 'EXTRAORDINARY' });
  await receive('retirar meu serviço noite do dia 19', [], { participant: bot, quotedMessage: { conversation: 'Como retirar?' } });
  assert.deepEqual(bookedDates(), [{ member_id: 1, service_date: `${futureYear}-09-19`, period: 'DIURNO' }]);
});

for (const target of ['o serviço de Alex', '@Alex']) test(`an explicit removal target ${target} still takes priority over the sender and quoted author`, async () => {
  for (const memberId of [1, 18]) addConfirmedAssignment({ memberId, day: 19, serviceType: 'EXTRAORDINARY' });
  const preserved = db.prepare('SELECT * FROM assignments WHERE member_id=1').all();
  await receive(`@Escalante retirar ${target} dia 19 noite`, target.startsWith('@') ? [bot, alex] : [bot], { participant: other, quotedMessage: { conversation: 'teste' } });
  assert.deepEqual(db.prepare('SELECT * FROM assignments').all(), preserved);
  assert.match(replies.at(-1).text, /RETIRADA PARA SGT ALEX/);
});

test('an unknown service owner never falls back to deleting the sender booking', async () => {
  addConfirmedAssignment({ memberId: 1, day: 19, serviceType: 'EXTRAORDINARY' });
  const before = db.prepare('SELECT * FROM assignments').all();
  await receive('@Escalante retirar o serviço do Desconhecido dia 19', [bot]);
  assert.deepEqual(db.prepare('SELECT * FROM assignments').all(), before);
  assert.match(replies.at(-1).text, /Não identifiquei/);
});

test('self removal honors an explicit month without changing the selected month', async () => {
  const target = generatedMonth(futureYear, 11);
  await receive(`@Escalante marcar dia 19 noite mês 11/${futureYear}`, [bot]);
  addConfirmedAssignment({ memberId: 1, day: 19, serviceType: 'EXTRAORDINARY' });
  const preserved = db.prepare('SELECT * FROM assignments WHERE service_slot_id IN (SELECT id FROM service_slots WHERE competency_id=?)').all(competency.id);
  await receive(`@Escalante retirar meu serviço dia 19 noite mês 11/${futureYear}`, [bot]);
  assert.deepEqual(db.prepare('SELECT * FROM assignments').all(), preserved);
  assert.ok(replies.at(-1).text.includes(target.name));
  assert.equal(activeCompetency().id, competency.id);
});

test('self removal resolves the sender LID without requiring their own mention', async () => {
  for (const memberId of [1, 18]) addConfirmedAssignment({ memberId, day: 19, serviceType: 'EXTRAORDINARY' });
  const preserved = db.prepare('SELECT * FROM assignments WHERE member_id=1').all();
  await handleIncomingMessages(socket, { messages: [{ key: { id: `in-${++sequence}`, remoteJid: group, participant: lid, fromMe: false },
    message: { extendedTextMessage: { text: '@Escalante retirar o meu serviço do dia 19', contextInfo: { mentionedJid: [bot] } } } }] });
  assert.deepEqual(db.prepare('SELECT * FROM assignments').all(), preserved);
  assert.match(replies.at(-1).text, /RETIRADA PARA SGT ALEX/);
});

test('desmarcar 12 horas noite do dia de amanha works when replying to the bot', async () => {
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
  const current = generatedMonth(tomorrow.getFullYear(), tomorrow.getMonth() + 1);
  setting.run('bot_active_competency_id', String(current.id), stamp);
  await receive(`@Escalante lançar dia ${tomorrow.getDate()} 24h`, [bot]);
  assert.deepEqual(assignedIds(), [1, 1]);
  await receive('Desmarcar 12 horas noite do dia de amanhã', [], { participant: bot, quotedMessage: { conversation: 'Use 20 noite' } });
  assert.deepEqual(db.prepare(`SELECT a.member_id,s.period FROM assignments a JOIN service_slots s ON s.id=a.service_slot_id`).all(), [{ member_id: 1, period: 'DIURNO' }]);
  assert.ok(replies.at(-1).text.includes(current.name));
});

for (const explicit of [false, true]) test(`remove then launch is one atomic replacement with ${explicit ? 'mentions' : 'written names'}`, async () => {
  db.prepare("UPDATE members SET operational_name='Pedro Neto' WHERE id=18").run();
  db.prepare("UPDATE members SET operational_name='Jansen' WHERE id=19").run();
  for (const period of ['DIURNO', 'NOTURNO']) addConfirmedAssignment({ memberId: 18, day: 28, period, serviceType: 'EXTRAORDINARY' });
  const before = db.prepare('SELECT * FROM assignments ORDER BY id').all();
  await receive(explicit ? '@Escalante retirar @Pedro Neto do dia 28, lançar só o @Sgt Jansen' : '@Escalante retirar pedro neto do dia 28, lançar só o SGT jansen', explicit ? [bot, alex, other] : [bot]);
  const after = db.prepare('SELECT * FROM assignments ORDER BY id').all();
  assert.deepEqual(after.map(({ member_id, display_prefix, updated_at, ...rest }) => rest), before.map(({ member_id, display_prefix, updated_at, ...rest }) => rest));
  assert.deepEqual(after.map(row => row.member_id), [19, 19]);
  assert.match(replies.at(-1).text, /TROCA REALIZADA/);
  assert.ok(replies.at(-1).text.includes(competency.name));
  await receive('/desfazer', []);
  assert.deepEqual(db.prepare('SELECT * FROM assignments ORDER BY id').all(), before);
  assert.ok(replies.findLast(item => item.text).text.includes(competency.name));
});

test('compound replacement refuses every change if a destination shift is occupied or hours exceed limit', async () => {
  for (const period of ['DIURNO', 'NOTURNO']) addConfirmedAssignment({ memberId: 18, day: 28, period, serviceType: 'EXTRAORDINARY' });
  addConfirmedAssignment({ memberId: 19, day: 28, period: 'NOTURNO', serviceType: 'EXTRAORDINARY' });
  const before = db.prepare('SELECT * FROM assignments ORDER BY id').all();
  await receive('@Escalante retirar Alex dia 28, lançar só o Sgt Outro', [bot]);
  assert.deepEqual(db.prepare('SELECT * FROM assignments ORDER BY id').all(), before);
  db.prepare('DELETE FROM assignments WHERE member_id=19').run();
  db.prepare('UPDATE members SET monthly_hour_limit=12 WHERE id=19').run();
  const beforeLimit = db.prepare('SELECT * FROM assignments ORDER BY id').all();
  await receive('@Escalante retirar Alex dia 28, lançar só o Sgt Outro', [bot]);
  assert.deepEqual(db.prepare('SELECT * FROM assignments ORDER BY id').all(), beforeLimit);
  assert.match(replies.at(-1).text, /limite de horas/);
});

test('cancelar with explicit month removes only extras in that month and preserves the selection', async () => {
  const target = generatedMonth(futureYear, 11);
  const slots = db.prepare("SELECT id FROM service_slots WHERE competency_id=? AND service_date=?").all(target.id, `${futureYear}-11-28`);
  for (const slot of slots) db.prepare(`INSERT INTO assignments (service_slot_id,position_number,member_id,service_type,status,display_prefix,protocol,confirmed_at,created_at,updated_at)
    VALUES (?,2,18,'EXTRAORDINARY','CONFIRMED','sgt jansen',?,?,?,?)`).run(slot.id, `CANCEL-NOTE-${++assignmentSequence}`, stamp, stamp, stamp);
  addConfirmedAssignment({ memberId: 18, day: 28, serviceType: 'EXTRAORDINARY' });
  const before = db.prepare('SELECT * FROM assignments WHERE service_slot_id NOT IN (?,?) ORDER BY id').all(...slots.map(slot => slot.id));
  await receive(`@Escalante cancelar @Alex dia 28 mês 11/${futureYear}`, [bot, alex]);
  assert.deepEqual(db.prepare('SELECT * FROM assignments ORDER BY id').all(), before);
  assert.match(replies.at(-1).text, /serviço extra retirado/);
  assert.ok(replies.at(-1).text.includes(target.name));
  assert.equal(activeCompetency().id, competency.id);
});

test('cancelar with a parenthetical permuta does not remove annotations or assignments', async () => {
  addConfirmedAssignment({ memberId: 18, displayPrefix: 'Sgt Outro', period: 'DIURNO' });
  addConfirmedAssignment({ memberId: 18, displayPrefix: 'ATESTADO', period: 'NOTURNO' });
  const before = db.prepare('SELECT * FROM assignments ORDER BY id').all();
  await receive('@Escalante cancelar permuta (Sgt Outro) do dia 20 com @Alex', [bot, alex]);
  assert.deepEqual(db.prepare('SELECT * FROM assignments ORDER BY id').all(), before);
  assert.match(replies.at(-1).text, /Nada foi criado/);
});

test('cancelar with a numeric code still cancels that slot rather than parsing a calendar day', async () => {
  addConfirmedAssignment({ memberId: 1, serviceType: 'EXTRAORDINARY' });
  const slotId = db.prepare('SELECT service_slot_id FROM assignments').get().service_slot_id;
  await receive(`/cancelar ${slotId}`, []);
  assert.deepEqual(assignedIds(), []);
  assert.match(replies.at(-1).text, /Marcação cancelada/);
  assert.ok(replies.at(-1).text.includes(competency.name));
});

test('named month booking uses that month without changing the default or adding day 11', async () => {
  generatedMonth(futureYear, 11);
  await receive('@Escalante marque @Alex dia 20 noite no mês 11');
  assert.deepEqual(bookedDates(), [{ member_id: 18, service_date: `${futureYear}-11-20`, period: 'NOTURNO' }]);
  assert.equal(activeCompetency().id, competency.id);
  assert.match(replies[0].text, /Novembro/i);
  await receive('@Escalante marque @Alex dia 21 dia');
  assert.ok(bookedDates().some((item) => item.service_date === `${futureYear}-09-21`));
});

test('self booking and full dates honor the explicit year and month', async () => {
  generatedMonth(futureYear + 1, 3);
  await receive(`/marcar dia 20 dia em março de ${futureYear + 1}`, []);
  await receive(`/marcar dia 21/03/${futureYear + 1} noite`, []);
  assert.deepEqual(bookedDates(), [
    { member_id: 1, service_date: `${futureYear + 1}-03-20`, period: 'DIURNO' },
    { member_id: 1, service_date: `${futureYear + 1}-03-21`, period: 'NOTURNO' }
  ]);
});

test('multiple mentioned members share the explicit month without changing their identities', async () => {
  generatedMonth(futureYear, 11);
  await receive('@Escalante escalar @Alex dia 20 dia e @Outro dia 21 noite em novembro', [bot, alex, other]);
  assert.deepEqual(bookedDates(), [
    { member_id: 18, service_date: `${futureYear}-11-20`, period: 'DIURNO' },
    { member_id: 19, service_date: `${futureYear}-11-21`, period: 'NOTURNO' }
  ]);
});

test('different months in a multi-member request are rejected before any write', async () => {
  await receive('@Escalante escalar @Alex dia 20 dia novembro e @Outro dia 21 noite dezembro', [bot, alex, other]);
  assert.deepEqual(bookedDates(), []);
  assert.match(replies[0].text, /somente um mês/);
});

test('unavailable and invalid explicit months never book in the selected month', async () => {
  for (const selector of [`mês 8 de ${futureYear + 2}`, 'mês 13', 'novembro e dezembro']) {
    await receive(`@Escalante marque @Alex dia 20 noite ${selector}`);
    assert.deepEqual(bookedDates(), []);
    assert.match(replies.at(-1).text, /Nenhuma alteração foi feita/);
  }
});

test('PDF month queries send the requested month and keep following commands in the selected month', async () => {
  const target = generatedMonth(futureYear, 11);
  for (const selector of ['mês 11', '11', 'novembro', `11/${futureYear}`]) {
    await receive(`/escala ${selector}`, []);
    assert.equal(activeCompetency().id, competency.id);
    assert.equal(replies.at(-1).fileName, `escala-${futureYear}-11.pdf`);
  }
  await receive('/marcar dia 22 noite', []);
  assert.equal(bookedDates()[0].service_date, `${futureYear}-09-22`);
});

test('next month means the next calendar month even when the selected month is far ahead', async () => {
  const today = new Date();
  const next = new Date(today.getFullYear(), today.getMonth() + 1, 1);
  const target = generatedMonth(next.getFullYear(), next.getMonth() + 1);
  await receive('@Escalante marque @Alex dia 20 noite no mês que vem');
  assert.equal(bookedDates()[0].service_date, `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-20`);
  assert.equal(activeCompetency().id, competency.id);
  await receive('/escala próximo mês', []);
  assert.equal(activeCompetency().id, competency.id);
  assert.equal(replies.at(-1).fileName, `escala-${target.year}-${String(target.month).padStart(2, '0')}.pdf`);
  await receive('/escala mês que vem', []);
  assert.equal(activeCompetency().id, competency.id);
  assert.equal(replies.at(-1).fileName, `escala-${target.year}-${String(target.month).padStart(2, '0')}.pdf`);
});

test('this month PDF and stale selection rollover choose the calendar month', async () => {
  const today = new Date();
  const current = generatedMonth(today.getFullYear(), today.getMonth() + 1);
  const previousDate = new Date(today.getFullYear(), today.getMonth() - 1, 1);
  const previous = generatedMonth(previousDate.getFullYear(), previousDate.getMonth() + 1);
  setting.run('bot_active_competency_id', String(previous.id), stamp);
  setting.run('bot_active_selection_month', `${previous.year}-${String(previous.month).padStart(2, '0')}`, stamp);
  assert.equal(activeCompetency().id, current.id);
  // An explicit selection stays selected; a PDF query does not override it.
  setActiveWhatsAppCompetency(previous.id);
  assert.equal(activeCompetency().id, previous.id);
  await receive('/escala este mês', []);
  assert.equal(activeCompetency().id, previous.id);
  assert.equal(replies.at(-1).fileName, `escala-${current.year}-${String(current.month).padStart(2, '0')}.pdf`);
});

test('escala zap explicitly selects the requested month and applies to following bookings', async () => {
  const target = generatedMonth(futureYear, 11);
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  await receive(`/escala zap novembro de ${futureYear}`, []);
  assert.match(replies.find((reply) => reply.text)?.text, /MÊS DA ESCALA ALTERADO/);
  assert.equal(activeCompetency().id, target.id);
  assert.equal(replies.at(-1).fileName, `escala-${futureYear}-11.pdf`);
  await receive('/marcar dia 22 noite', []);
  assert.equal(bookedDates()[0].service_date, `${futureYear}-11-22`);
});

test('explicit next-month selection accepts WhatsApp and passing-to-next-month phrases', async () => {
  const today = new Date();
  const date = new Date(today.getFullYear(), today.getMonth() + 1, 1);
  const target = generatedMonth(date.getFullYear(), date.getMonth() + 1);
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  for (const command of ['@Escalante escala zap mês que vem', '/escala whatsapp próximo mês', '/passar para o próximo mês', '/ativar escala próximo mês']) {
    setActiveWhatsAppCompetency(competency.id);
    await receive(command, [bot]);
    assert.equal(activeCompetency().id, target.id, command);
    assert.equal(replies.at(-1).fileName, `escala-${target.year}-${String(target.month).padStart(2, '0')}.pdf`);
  }
});

test('querying a named month is read-only even when replying to the bot', async () => {
  const target = generatedMonth(futureYear, 11);
  const before = db.prepare("SELECT * FROM system_settings WHERE key IN ('bot_active_competency_id','bot_active_selection_month') ORDER BY key").all();
  await receive(`escala novembro de ${futureYear}`, [], { participant: bot, stanzaId: 'bot-question', quotedMessage: { conversation: 'Escala selecionada' } });
  assert.equal(replies.at(-1).fileName, `escala-${target.year}-11.pdf`);
  assert.deepEqual(db.prepare("SELECT * FROM system_settings WHERE key IN ('bot_active_competency_id','bot_active_selection_month') ORDER BY key").all(), before);
  await receive('/escala', []);
  assert.equal(replies.at(-1).fileName, `escala-${competency.year}-09.pdf`);
});

test('an unconfigured administrator cannot change the selected month but can request its PDF', async () => {
  generatedMonth(futureYear, 11);
  await receive('/escala zap novembro', []);
  assert.match(replies.at(-1).text, /administradores configurados/);
  assert.equal(activeCompetency().id, competency.id);
  await receive('/escala novembro', []);
  assert.equal(replies.at(-1).fileName, `escala-${futureYear}-11.pdf`);
  assert.equal(activeCompetency().id, competency.id);
});

test('concurrent bookings keep their explicit months isolated and leave the default unchanged', async () => {
  generatedMonth(futureYear, 11);
  generatedMonth(futureYear, 12);
  await Promise.all([
    receive('@Escalante marque @Alex dia 20 noite em novembro'),
    receive('@Escalante marque @Outro dia 21 dia em dezembro', [bot, other])
  ]);
  assert.deepEqual(bookedDates(), [
    { member_id: 18, service_date: `${futureYear}-11-20`, period: 'NOTURNO' },
    { member_id: 19, service_date: `${futureYear}-12-21`, period: 'DIURNO' }
  ]);
  assert.equal(activeCompetency().id, competency.id);
});

test('booking another month does not consume the turn of the selected month', async () => {
  generatedMonth(futureYear, 11);
  db.prepare('INSERT INTO marking_turns (member_id,deadline_at,active,created_by,created_at) VALUES (?,?,1,1,?)')
    .run(18, `${futureYear}-09-25T20:00:00`, stamp);
  const originalTurn = db.prepare('SELECT id FROM marking_turns WHERE active=1').get();
  await receive('@Escalante marque @Alex dia 20 noite novembro');
  assert.equal(bookedDates()[0].service_date, `${futureYear}-11-20`);
  assert.deepEqual(db.prepare('SELECT id FROM marking_turns WHERE active=1').get(), originalTurn);
});

test('querying another month returns its assignments without changing the default', async () => {
  generatedMonth(futureYear, 11);
  await receive('/marcar dia 20 noite novembro', []);
  await receive('/minhas mês 11', []);
  assert.match(replies.at(-1).text, new RegExp(`20/11/${futureYear}`));
  assert.equal(activeCompetency().id, competency.id);
});

test('hours without mentions reports the whole roster including zero hours and excludes ordinary shifts', async () => {
  addConfirmedAssignment({ memberId: 18, period: 'DIURNO', serviceType: 'EXTRAORDINARY' });
  addConfirmedAssignment({ memberId: 18, period: 'NOTURNO', serviceType: 'EXTRAORDINARY' });
  addConfirmedAssignment({ memberId: 1, serviceType: 'ORDINARY' });
  db.prepare("UPDATE members SET monthly_hour_limit=96 WHERE id=18").run();
  for (const [command, mentions] of [
    ['/horas', []],
    ['/banco-de-horas', []],
    ['@Escalante mostrar banco de horas de todos', [bot]]
  ]) {
    // A previous message from another member does not filter the report.
    await receive(command, mentions, { participant: alex, quotedMessage: { conversation: 'dia 25 noite' } });
    const reply = replies.at(-1).text;
    assert.match(reply, /BANCO DE HORAS EXTRAS/);
    assert.ok(reply.includes(competency.name));
    assert.match(reply, /\*24h confirmadas\* · 3 militares/);
    assert.match(reply, /Com extras confirmados\*\n• Sgt Alex · \*24h\* \/ 96h/);
    assert.match(reply, /Sem extras no mês\*\n• Sgt Remetente · \*0h\* \/ 192h\n• Sgt Outro · \*0h\* \/ 192h/);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM assignments').get().total, 3);
});

test('hours with mentions filters, deduplicates contacts and keeps the single-member detail', async () => {
  const target = generatedMonth(futureYear, 11);
  await receive('/marcar @Alex dia 20 noite mês 11', [alex]);
  await receive('@Escalante ver banco de horas @Alex e @Outro mês 11', [bot, lid, alex, other]);
  const reply = replies.at(-1).text;
  assert.ok(reply.includes(target.name));
  assert.match(reply, /Sgt Alex · \*12h\* \/ 192h/);
  assert.match(reply, /Sgt Outro · \*0h\* \/ 192h/);
  assert.doesNotMatch(reply, /Remetente/);
  assert.equal(reply.split('Sgt Alex').length, 2);
  await receive('/horas @Alex mês 11', [alex]);
  assert.match(replies.at(-1).text, /SERVIÇOS EXTRAS CONFIRMADOS/);
  assert.match(replies.at(-1).text, /20\/11 — Noite \(12h\)/);
  assert.equal(activeCompetency().id, competency.id);
});

test('unknown hours contacts never fall back to the full report', async () => {
  await receive('/horas @Alex @Desconhecido', [alex, '219999999999999@lid']);
  assert.match(replies.at(-1).text, /Não identifiquei todos/);
  await receive('/horas @Militar1 @Militar2', []);
  assert.match(replies.at(-1).text, /usando @/);
  assert.doesNotMatch(replies.at(-1).text, /Sgt Remetente/);
});

test('hidden members and their hours are excluded from general and mentioned reports', async () => {
  addConfirmedAssignment({ memberId: 18, serviceType: 'EXTRAORDINARY' });
  addConfirmedAssignment({ memberId: 1, serviceType: 'EXTRAORDINARY' });
  db.prepare('INSERT INTO hidden_hours_report_members (member_id) VALUES (18)').run();

  await receive('/banco-de-horas', []);
  assert.match(replies.at(-1).text, /\*12h confirmadas\* · 2 militares/);
  assert.doesNotMatch(replies.at(-1).text, /Sgt Alex/);

  await receive('/horas @Alex @Outro', [alex, other]);
  assert.match(replies.at(-1).text, /\*0h confirmadas\* · 1 militar/);
  assert.match(replies.at(-1).text, /Sgt Outro/);
  assert.doesNotMatch(replies.at(-1).text, /Sgt Alex|Remetente/);

  await receive('/horas @Alex', [alex]);
  assert.match(replies.at(-1).text, /Nenhum dos contatos marcados/);
  db.prepare('INSERT INTO hidden_hours_report_members (member_id) VALUES (1), (19)').run();
  await receive('/horas', []);
  assert.match(replies.at(-1).text, /Nenhum militar está visível/);
  await receive('/minhas', []);
  assert.match(replies.at(-1).text, /12h \/ 192h/);
});

test('a group superadmin without panel permission cannot manage the schedule or generate a month', async () => {
  socket.groupMetadata = async () => ({ participants: [{ id: sender, admin: 'superadmin' }] });
  const count = db.prepare('SELECT COUNT(*) n FROM competencies').get().n;
  for (const command of ['/abrir 3 coluna', '/fechar 4 coluna EXCLUA', '/iniciar cronograma dia 25/09/2030 2 coluna',
    '/parar cronograma', '/gerar-proximo-mes', '/confirmar-gerar-proximo-mes', '@Escalante gerar escala do próximo mês']) {
    await receive(command, [bot]);
    assert.match(replies.at(-1).text, /administradores configurados no painel WhatsApp/);
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM competencies').get().n, count);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM schedule_pdf_column_releases').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM marking_turns').get().n, 0);
});

test('quoting or mentioning a configured admin never transfers permission to the sender', async () => {
  setting.run('whatsapp_admin_member_ids', '[18]', stamp);
  await receive('@Escalante abrir 3 coluna @Alex', [bot, alex]);
  assert.match(replies.at(-1).text, /administradores configurados/);
  await receive('@Escalante', [bot], { participant: alex, stanzaId: 'quoted-admin-command',
    quotedMessage: { conversation: '/abrir 3 coluna' } });
  assert.match(replies.at(-1).text, /administradores configurados/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM schedule_pdf_column_releases').get().n, 0);
});

test('revoked or inactive configured administrators lose permission immediately', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  await receive('/abrir 3 coluna dia 20', []);
  assert.match(replies.at(-1).text, /COLUNA ABERTA/);
  setting.run('whatsapp_admin_member_ids', '[]', stamp);
  await receive('/abrir 4 coluna dia 20', []);
  assert.match(replies.at(-1).text, /administradores configurados/);
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  db.prepare('UPDATE members SET active=0 WHERE id=1').run();
  await receive('/abrir 4 coluna dia 20', []);
  assert.match(replies.at(-1).text, /administradores configurados/);
});

test('a configured administrator identified by LID can open columns without being group admin', async () => {
  setting.run('whatsapp_admin_member_ids', '[18]', stamp);
  await handleIncomingMessages(socket, { messages: [{
    key: { id: `in-${++sequence}`, remoteJid: group, participant: lid, fromMe: false },
    message: { conversation: '/abrir 3 coluna dia 20' }
  }] });
  assert.match(replies.at(-1).text, /COLUNA ABERTA/);
});

test('configured administrators can request generation and normal members can still consult the PDF', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  await receive('/gerar-proximo-mes', []);
  assert.match(replies.at(-1).text, /Posso gerar a escala|já existe\. Regerar/);
  setting.run('whatsapp_admin_member_ids', '[]', stamp);
  await receive('/escala', []);
  assert.ok(replies.at(-1).document);
  await receive('/marcar dia 20 noite', []);
  assert.match(replies.at(-1).text, /confirmado/);
});

const generationPendingKey = `bot_pending_month_generation:${group}:1`;
const generationPending = () => JSON.parse(db.prepare('SELECT value FROM system_settings WHERE key=?').get(generationPendingKey)?.value || 'null');
async function askToGenerate() {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  await receive('@Escalante gerar próximo mês', [bot]);
  assert.match(replies.at(-1).text, /Posso gerar a escala|já existe\. Regerar/);
  assert.match(replies.at(-1).text, /SIM/);
  assert.doesNotMatch(replies.at(-1).text, /confirmar-gerar-proximo-mes/);
  return generationPending();
}

test('a plain SIM consumes only the requesting admin pending generation', async () => {
  const count = db.prepare('SELECT COUNT(*) n FROM competencies').get().n;
  await askToGenerate();
  assert.ok(generationPending()?.promptId);
  await receive('sim', []);
  // This socket is deliberately not connected to WhatsApp. Reaching this
  // message verifies dispatch to the real generator without publishing a PDF.
  assert.match(replies.at(-1).text, /WhatsApp desconectado/);
  assert.equal(generationPending(), null);
  const replyCount = replies.length;
  await receive('sim', []);
  assert.equal(replies.length, replyCount);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM competencies').get().n, count);
});

test('replying SIM to the bot question confirms without the old slash command', async () => {
  const pending = await askToGenerate();
  await receive('SIM!', [], { participant: bot, stanzaId: pending.promptId, quotedMessage: { conversation: replies.at(-1).text } });
  assert.match(replies.at(-1).text, /WhatsApp desconectado/);
  assert.equal(generationPending(), null);
});

test('NAO cancels generation and leaves the schedule untouched', async () => {
  await askToGenerate();
  const before = db.prepare('SELECT * FROM competencies ORDER BY id').all();
  await receive('não', []);
  assert.match(replies.at(-1).text, /Geração cancelada/);
  assert.equal(generationPending(), null);
  assert.deepEqual(db.prepare('SELECT * FROM competencies ORDER BY id').all(), before);
});

test('confirmation is scoped to the actual sender and configured group', async () => {
  const pending = await askToGenerate();
  setting.run('whatsapp_admin_member_ids', '[1,18]', stamp);
  await handleIncomingMessages(socket, { messages: [{ key: { id: `in-${++sequence}`, remoteJid: group, participant: alex },
    message: { extendedTextMessage: { text: 'sim', contextInfo: { participant: bot, stanzaId: pending.promptId } } } }] });
  assert.deepEqual(generationPending(), pending);
  const otherGroup = '120000000000099@g.us';
  setting.run('whatsapp_group_jids', JSON.stringify([group, otherGroup]), stamp);
  try {
    await handleIncomingMessages(socket, { messages: [{ key: { id: `in-${++sequence}`, remoteJid: otherGroup, participant: sender }, message: { conversation: 'sim' } }] });
    assert.deepEqual(generationPending(), pending);
  } finally { setting.run('whatsapp_group_jids', JSON.stringify([group]), stamp); }
});

test('replying to another message cannot confirm a pending generation', async () => {
  const pending = await askToGenerate();
  await receive('sim', [], { participant: bot, stanzaId: 'some-other-question' });
  assert.deepEqual(generationPending(), pending);
  assert.doesNotMatch(replies.at(-1).text, /WhatsApp desconectado/);
});

test('expired or revoked generation confirmations never execute', async () => {
  const pending = await askToGenerate();
  setting.run(generationPendingKey, JSON.stringify({ ...pending, expiresAt: Date.now() - 1 }), stamp);
  await receive('sim', []);
  assert.match(replies.at(-1).text, /expirou/);
  await askToGenerate();
  setting.run('whatsapp_admin_member_ids', '[]', stamp);
  await receive('sim', []);
  assert.match(replies.at(-1).text, /administradores configurados/);
  assert.equal(generationPending(), null);
});

test('a stale target cannot silently generate a different month', async () => {
  const pending = await askToGenerate();
  setting.run(generationPendingKey, JSON.stringify({ ...pending, target: '2000-01' }), stamp);
  await receive('sim', []);
  assert.match(replies.at(-1).text, /próximo mês mudou/);
  assert.equal(generationPending(), null);
});

test('the legacy confirm command requires a pending question and duplicate delivery is ignored', async () => {
  setting.run('whatsapp_admin_member_ids', '[1]', stamp);
  await receive('/confirmar-gerar-proximo-mes', []);
  assert.match(replies.at(-1).text, /responda \*SIM\*/);
  await askToGenerate();
  const message = { key: { id: `in-${++sequence}`, remoteJid: group, participant: sender }, message: { conversation: '/confirmar-gerar-proximo-mes' } };
  await handleIncomingMessages(socket, { messages: [message, message] });
  assert.match(replies.at(-1).text, /WhatsApp desconectado/);
  assert.equal(generationPending(), null);
});

test('next month generation always offers the next calendar month even when later months exist', async () => {
  const date = new Date();
  const target = new Date(date.getFullYear(), date.getMonth() + 1, 1);
  generatedMonth(target.getFullYear(), target.getMonth() + 1);
  generatedMonth(target.getFullYear() + 2, 12);
  const pending = await askToGenerate();
  assert.equal(pending.target, `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}`);
  assert.equal(pending.action, 'REGENERATE');
  assert.match(replies.at(-1).text, /já existe\. Regerar/);
  assert.ok(replies.at(-1).text.length < 180);
});

test('a generation confirmation cannot silently become regeneration after another command creates the month', async () => {
  const pending = await askToGenerate();
  setting.run(generationPendingKey, JSON.stringify({ ...pending, action: pending.action === 'GENERATE' ? 'REGENERATE' : 'GENERATE' }), stamp);
  await receive('sim', []);
  assert.match(replies.at(-1).text, /escala mudou desde a pergunta/);
  assert.equal(generationPending(), null);
});

test('another configured group receives the existing scale only when it requests the PDF', async () => {
  const otherGroup = '120000000000099@g.us';
  setting.run('whatsapp_group_jids', JSON.stringify([group, otherGroup]), stamp);
  const deliveries = [];
  const send = socket.sendMessage;
  socket.sendMessage = async (destination, payload) => { deliveries.push({ destination, payload }); return send(destination, payload); };
  try {
    await handleIncomingMessages(socket, { messages: [{
      key: { id: `in-${++sequence}`, remoteJid: otherGroup, participant: sender, fromMe: false },
      message: { conversation: '/escala' }
    }] });
    const pdfs = deliveries.filter((item) => item.payload.document);
    assert.equal(pdfs.length, 1);
    assert.equal(pdfs[0].destination, otherGroup);
    assert.equal(deliveries.some((item) => item.destination === group), false);
    assert.ok(Buffer.isBuffer(pdfs[0].payload.document));
  } finally { setting.run('whatsapp_group_jids', JSON.stringify([group]), stamp); }
});
