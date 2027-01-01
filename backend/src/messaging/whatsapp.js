import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import dayjs from 'dayjs';
import QRCode from 'qrcode';
import { env } from '../config/env.js';
import { audit, db, now } from '../database/index.js';
import { buildSchedulePdf } from './schedule-pdf.js';
import { parseMarkingRequest } from './marking-choices.js';
import { parseRequestedMonth } from './month-selector.js';
import { sendGroupDocument } from './whatsapp-delivery.js';
import { isUndoCommand, recordWhatsAppCommand, undoLastWhatsAppCommand } from './command-history.js';
import { applyVacationToCompetency } from '../scheduling/member-status.js';
import { regenerateOrdinaryAssignments, previewMonthGeneration } from '../scheduling/monthly.js';
import { capacityAfterColumnChange, saveDayColumnCapacities } from '../scheduling/column-capacity.js';
import { edenioAssignmentLabel, edenioAssignmentSuffix, isColonelAssignment } from '../../../shared/colonel-assignment.js';

export { parseNaturalChoices } from './marking-choices.js';

const authDirectory = path.resolve(path.dirname(env.DATABASE_PATH), 'whatsapp-auth');
const commandHandlerVersion = 'mentions-v18-colonel-assignment';
const commandMonthContext = new AsyncLocalStorage();
const connection = {
  socket: null, saveCreds: null, status: 'DISCONNECTED', qrDataUrl: null, qrIssued: false,
  phoneNumber: null, error: null, reconnectTimer: null, reconnectAttempts: 0,
  manualDisconnect: false, lastConnectedAt: null, lastDisconnectCode: null
};
const readSetting = (key) => db.prepare('SELECT value FROM system_settings WHERE key = ?').get(key)?.value ?? '';
const writeSetting = (key, value, userId) => db.prepare(`INSERT INTO system_settings (key,value,updated_by,updated_at) VALUES (?,?,?,?)
  ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_by=excluded.updated_by, updated_at=excluded.updated_at`).run(key, value, userId, now());
const isManualConnectionStop = () => readSetting('whatsapp_manual_stop') === '1';
const periodLabel = (period) => period === 'DIURNO' ? 'Dia' : 'Noite';
const operationalLabel = { ACTIVE: 'Ativo', VACATION: 'Férias', LEAVE: 'Licença', AWAY: 'Afastado', INACTIVE: 'Desativado' };
const authorizationLabel = { AUTHORIZED: 'Autorizado', PENDING: 'Pendente', SUSPENDED: 'Suspenso', NOT_AUTHORIZED: 'Não autorizado' };
const markingWeekdayNames = ['Domingo', 'Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado'];
// Horário diário em que uma rodada programada do cronograma começa.
// Altere somente este valor caso a regra deixe de ser 06h.
const markingRoundStartHour = 6;

function configuredAdministratorMemberIds() {
  try {
    const ids = JSON.parse(readSetting('whatsapp_admin_member_ids') || '[]');
    return Array.isArray(ids) ? [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))] : [];
  } catch { return []; }
}

function isConfiguredAdministrator(member) {
  return Boolean(member && configuredAdministratorMemberIds().includes(member.id)
    && db.prepare('SELECT id FROM members WHERE id=? AND active=1').get(member.id));
}

function configuredGroupJids() {
  const legacyGroup = readSetting('whatsapp_group_jid');
  try {
    const saved = JSON.parse(readSetting('whatsapp_group_jids') || '[]');
    if (Array.isArray(saved)) {
      const groups = [...new Set(saved.filter((jid) => typeof jid === 'string' && jid.endsWith('@g.us')))];
      if (groups.length) return groups;
    }
  } catch { /* A configuração antiga de um único grupo continua válida. */ }
  return legacyGroup?.endsWith('@g.us') ? [legacyGroup] : [];
}

function publicStatus() {
  const active = activeCompetency();
  return {
    status: connection.status,
    qrDataUrl: connection.qrDataUrl,
    phoneNumber: connection.phoneNumber,
    error: connection.error,
    hasSession: hasStoredWhatsAppSession(),
    reconnectAttempts: connection.reconnectAttempts,
    lastConnectedAt: connection.lastConnectedAt,
    lastDisconnectCode: connection.lastDisconnectCode,
    configuredNumber: readSetting('whatsapp_target_number'),
    groupJid: configuredGroupJids()[0] ?? '',
    groupJids: configuredGroupJids(),
    adminMemberIds: configuredAdministratorMemberIds(),
    activeCompetencyId: active?.id ?? null,
    activeCompetencyName: active?.name ?? null
  };
}

function hasStoredWhatsAppSession() {
  const credentialsPath = path.join(authDirectory, 'creds.json');
  if (!fs.existsSync(credentialsPath)) return false;
  try {
    const credentials = JSON.parse(fs.readFileSync(credentialsPath, 'utf8'));
    // Em versões recentes do Baileys, "registered" pode continuar falso mesmo
    // depois do vínculo, enquanto me/account/chaves já foram persistidos. A
    // presença dessas credenciais é a fonte confiável para restaurar a sessão.
    return Boolean(credentials?.registered || (
      credentials?.me?.id && credentials?.account && credentials?.noiseKey &&
      credentials?.signedIdentityKey && credentials?.advSecretKey
    ));
  } catch {
    return false;
  }
}

export function getWhatsAppStatus() { return publicStatus(); }
export function setActiveWhatsAppCompetency(competencyId, userId = null) {
  const competency = db.prepare('SELECT * FROM competencies WHERE id=? AND generated_at IS NOT NULL').get(competencyId);
  if (!competency) throw new Error('Selecione um mês que já foi gerado.');
  writeSetting('bot_active_competency_id', String(competency.id), userId);
  writeSetting('bot_active_selection_month', dayjs().format('YYYY-MM'), userId);
  return competency;
}

export function saveWhatsAppSettings({ targetNumber, groupJid, groupJids, activeCompetencyId, adminMemberIds, userId }) {
  const normalizedGroups = [...new Set((Array.isArray(groupJids) ? groupJids : [groupJid])
    .filter((jid) => typeof jid === 'string' && jid.endsWith('@g.us')))];
  writeSetting('whatsapp_target_number', targetNumber ?? '', userId);
  // Mantém a chave antiga para instalações já configuradas e grava a lista nova.
  writeSetting('whatsapp_group_jid', normalizedGroups[0] ?? '', userId);
  writeSetting('whatsapp_group_jids', JSON.stringify(normalizedGroups), userId);
  if (adminMemberIds !== undefined) writeSetting('whatsapp_admin_member_ids', JSON.stringify([...new Set(adminMemberIds)]), userId);
  if (activeCompetencyId) setActiveWhatsAppCompetency(activeCompetencyId, userId);
  return publicStatus();
}

function clearReconnectTimer() {
  if (connection.reconnectTimer) clearTimeout(connection.reconnectTimer);
  connection.reconnectTimer = null;
}

function scheduleReconnect(message, delay = null) {
  if (connection.manualDisconnect || isManualConnectionStop()) {
    connection.status = 'DISCONNECTED';
    return;
  }
  clearReconnectTimer();
  connection.reconnectAttempts += 1;
  const retryDelay = delay ?? Math.min(1_500 * (2 ** Math.min(connection.reconnectAttempts - 1, 5)), 45_000);
  connection.status = 'RECONNECTING';
  connection.error = `${message} Nova tentativa em ${Math.ceil(retryDelay / 1000)}s.`;
  connection.reconnectTimer = setTimeout(() => {
    connection.reconnectTimer = null;
    if (connection.manualDisconnect || connection.socket || isManualConnectionStop()) return;
    connection.status = 'DISCONNECTED';
    connectWhatsApp({ automatic: true }).catch((error) => scheduleReconnect(`Falha ao reconectar: ${error.message}`));
  }, retryDelay);
  connection.reconnectTimer.unref?.();
}

export async function connectWhatsApp({ automatic = false } = {}) {
  if (connection.status === 'CONNECTING' || connection.status === 'WAITING_QR' || connection.status === 'CONNECTED') return publicStatus();
  if (!automatic) clearReconnectTimer();
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (nodeMajor < 20 || !globalThis.crypto?.subtle) {
    connection.status = 'ERROR';
    connection.error = 'O conector WhatsApp exige Node 20+. Execute este projeto com Volta e Node 20.19.0.';
    return publicStatus();
  }
  connection.manualDisconnect = false;
  connection.status = 'CONNECTING'; connection.error = null; connection.qrDataUrl = null; connection.qrIssued = false;
  writeSetting('whatsapp_auto_connect', '1', null);
  writeSetting('whatsapp_manual_stop', '0', null);
  try {
    fs.mkdirSync(authDirectory, { recursive: true });
    const { default: makeWASocket, useMultiFileAuthState, Browsers, DisconnectReason, fetchLatestWaWebVersion } = await import('@whiskeysockets/baileys');
    const { state, saveCreds } = await useMultiFileAuthState(authDirectory);
    const isRegistered = () => Boolean(state.creds.registered);
    connection.saveCreds = saveCreds;
    const latestVersion = await fetchLatestWaWebVersion().catch(() => null);
    const socket = makeWASocket({
      auth: state,
      browser: Browsers.windows('Escala'),
      ...(latestVersion?.version ? { version: latestVersion.version } : {}),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      connectTimeoutMs: 60_000,
      keepAliveIntervalMs: 20_000,
      retryRequestDelayMs: 1_000,
      syncFullHistory: false
    });
    connection.socket = socket;
    socket.ev.on('creds.update', () => saveCreds().catch((error) => { connection.error = `Não foi possível salvar a sessão: ${error.message}`; }));
    socket.ev.on('connection.update', (update) => { handleConnectionUpdate(socket, update, DisconnectReason, isRegistered).catch((error) => { scheduleReconnect(`Falha na conexão WhatsApp: ${error.message}`); }); });
    socket.ev.on('messages.upsert', (event) => { handleIncomingMessages(socket, event).catch((error) => { console.error('Falha ao processar mensagem WhatsApp:', error); }); });
    return publicStatus();
  } catch (error) {
    connection.socket = null;
    connection.saveCreds = null;
    if (hasStoredWhatsAppSession() && !connection.manualDisconnect) scheduleReconnect(`Falha ao conectar: ${error.message}`);
    else { connection.status = 'ERROR'; connection.error = error.message; }
    return publicStatus();
  }
}

async function handleConnectionUpdate(socket, { connection: stateName, qr, lastDisconnect }, DisconnectReason, isRegistered) {
  if (connection.socket !== socket) return;
  if (qr) { connection.status = 'WAITING_QR'; connection.qrIssued = true; connection.qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 300, color: { dark: '#123f59', light: '#ffffff' } }); }
  if (stateName === 'open') {
    clearReconnectTimer();
    connection.status = 'CONNECTED'; connection.qrDataUrl = null; connection.qrIssued = false; connection.error = null;
    connection.phoneNumber = socket.user?.id?.split(':')[0]?.split('@')[0] ?? null;
    connection.reconnectAttempts = 0; connection.lastConnectedAt = now(); connection.lastDisconnectCode = null;
    writeSetting('whatsapp_auto_connect', '1', null);
    console.info(JSON.stringify({ event: 'whatsapp_ready', handlerVersion: commandHandlerVersion, pid: process.pid }));
  }
  if (stateName === 'close') {
    const qrWasIssued = connection.qrIssued;
    await connection.saveCreds?.().catch(() => {});
    connection.socket = null; connection.saveCreds = null; connection.qrDataUrl = null; connection.qrIssued = false;
    const code = lastDisconnect?.error?.output?.statusCode;
    connection.lastDisconnectCode = code ?? null;
    if (connection.manualDisconnect || isManualConnectionStop()) {
      connection.status = 'DISCONNECTED'; connection.error = null; return;
    }
    const wasRegistering = !isRegistered() && !hasStoredWhatsAppSession();
    if (code === DisconnectReason.restartRequired) {
      scheduleReconnect('O WhatsApp solicitou a renovação da conexão.', 700);
      return;
    }
    if (code === DisconnectReason.loggedOut) {
      // Somente "Trocar aparelho / novo QR" pode remover a sessão persistida.
      scheduleReconnect('O WhatsApp recusou temporariamente a sessão salva. As credenciais foram preservadas.');
      return;
    }
    if (wasRegistering) {
      writeSetting('whatsapp_auto_connect', '0', null);
      connection.status = 'ERROR';
      connection.error = qrWasIssued
        ? 'O vínculo do QR Code não foi concluído pelo WhatsApp. Gere um novo QR e tente novamente.'
        : 'O WhatsApp recusou o registro antes de gerar o QR Code. Clique em “Gerar novo QR Code” para tentar novamente.';
      return;
    }
    scheduleReconnect('Conexão interrompida.');
  }
}

function unwrapMessageContent(content) {
  let current = content;
  for (let depth = 0; depth < 5; depth += 1) {
    const nested = current?.ephemeralMessage?.message
      ?? current?.viewOnceMessage?.message
      ?? current?.viewOnceMessageV2?.message
      ?? current?.viewOnceMessageV2Extension?.message
      ?? current?.documentWithCaptionMessage?.message
      ?? current?.editedMessage?.message;
    if (!nested) break;
    current = nested;
  }
  return current;
}

function textFromContent(rawContent) {
  const content = unwrapMessageContent(rawContent);
  return content?.conversation
    ?? content?.extendedTextMessage?.text
    ?? content?.imageMessage?.caption
    ?? content?.videoMessage?.caption
    ?? content?.documentMessage?.caption
    ?? '';
}

function textFromMessage(message) {
  return textFromContent(message.message);
}

function messageContextInfo(message) {
  const content = unwrapMessageContent(message.message);
  return content?.extendedTextMessage?.contextInfo
    ?? content?.imageMessage?.contextInfo
    ?? content?.videoMessage?.contextInfo
    ?? content?.documentMessage?.contextInfo
    ?? null;
}

function jidAccount(jid) {
  return typeof jid === 'string' ? jid.split('@')[0].split(':')[0] : '';
}

function botAccounts(socket) {
  const accounts = [
    socket.user?.id,
    socket.user?.lid,
    connection.phoneNumber,
    readSetting('whatsapp_target_number')
  ].map(jidAccount).filter(Boolean);
  return new Set(accounts.flatMap((account) => phoneVariants(account)));
}

function mentionsBot(socket, message) {
  const context = messageContextInfo(message);
  if (!context) return false;
  const accounts = botAccounts(socket);
  return Boolean(context.mentionedJid?.some((jid) => accounts.has(jidAccount(jid))));
}

function isAddressedToBot(socket, message, body) {
  if (body.startsWith('/')) return true;
  const normalized = body.trim().toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (['COMANDOS', 'MENU', 'AJUDA'].includes(normalized)) return true;
  const context = messageContextInfo(message);
  if (!context) return false;
  const accounts = botAccounts(socket);
  if (mentionsBot(socket, message)) return true;
  if (context.participant && accounts.has(jidAccount(context.participant))) return true;
  if (context.stanzaId) {
    return Boolean(db.prepare(`SELECT 1 FROM whatsapp_messages WHERE message_id=? AND direction='OUTBOUND'`).get(context.stanzaId));
  }
  return false;
}

function quotedMemberRequest(socket, message) {
  const context = messageContextInfo(message);
  const quotedBody = textFromContent(context?.quotedMessage).trim();
  if (!quotedBody || !context?.participant) return null;
  const accounts = botAccounts(socket);
  const quotedParticipants = [
    context.participant,
    context.participantAlt,
    context.participantPn,
    context.senderPn
  ].filter(Boolean);
  const quotedFromBot = quotedParticipants.some((jid) => accounts.has(jidAccount(jid)))
    || Boolean(context.stanzaId && db.prepare(`SELECT 1 FROM whatsapp_messages
      WHERE message_id=? AND direction='OUTBOUND'`).get(context.stanzaId));
  if (quotedFromBot) return null;
  return {
    body: quotedBody,
    key: {
      remoteJid: message.key.remoteJid,
      participant: context.participant,
      participantAlt: context.participantAlt,
      participantPn: context.participantPn,
      senderPn: context.senderPn,
      remoteJidAlt: context.remoteJidAlt
    }
  };
}

function withoutBotMention(body) {
  return body.replace(/@\S+/g, ' ').replace(/\s+/g, ' ').trim();
}

function withoutBotMentionPreservingLines(body) {
  return body.replace(/@\S+/g, ' ')
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\s+/g, ' '))
    .filter(Boolean)
    .join('\n');
}

function normalizeMentionLabel(value) {
  return String(value ?? '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
}

export function memberMentionedByName(body, excludedMemberId = null) {
  const normalizedBody = normalizeMentionLabel(body);
  const members = db.prepare('SELECT * FROM members').all();
  const matches = members.filter((member) => {
    if (member.id === excludedMemberId) return false;
    const labels = [member.full_name, member.operational_name, `${member.rank} ${member.operational_name}`]
      .map(normalizeMentionLabel)
      .filter((label) => label.length >= 3);
    return labels.some((label) => {
      const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`@${escaped}(?=\\s|[,.;:]|$)`).test(normalizedBody);
    });
  });
  return matches.length === 1 ? matches[0] : null;
}

async function mentionedMember(socket, message, { allowMultiple = false } = {}) {
  const botIds = botAccounts(socket);
  const mentioned = [...new Set(messageContextInfo(message)?.mentionedJid ?? [])]
    .filter((jid) => !botIds.has(jidAccount(jid)));
  const matches = new Map();
  const targets = [];
  let unresolved = false;
  for (const jid of mentioned) {
    const resolved = await resolveMemberIdentityWithMapping(socket, {
      participant: jid,
      remoteJid: message.key.remoteJid
    });
    if (resolved.member) {
      matches.set(resolved.member.id, resolved.member);
      targets.push({ jid, member: resolved.member });
    }
    else unresolved = true;
  }
  if (mentioned.length) {
    // Structured mentions identify the actual contact. Never substitute a name
    // from the text if that contact could not be identified.
    return {
      required: true, source: 'MENTION',
      targets: unresolved ? [] : targets.filter((target, index, items) => items.findIndex((item) => item.member.id === target.member.id) === index),
      member: !unresolved && matches.size === 1 ? [...matches.values()][0] : null,
      error: unresolved ? 'Não identifiquei o contato marcado no efetivo. Nenhuma marcação foi feita.'
        : matches.size !== 1 && !allowMultiple ? 'Informe um dia e turno para cada militar marcado. Nenhuma marcação foi feita.' : null
    };
  }
  const body = textFromMessage(message);
  const textAccounts = [...new Set([...body.matchAll(/@(\d{10,20})(?!\d)/g)].map((match) => match[1]))]
    .filter((account) => !botIds.has(account));
  // When metadata is missing, numeric tokens can refer to PN or LID. Look up
  // both without registering guessed identities or changing phone numbers.
  for (const account of textAccounts) {
    const candidates = db.prepare(`SELECT DISTINCT m.* FROM members m
      LEFT JOIN member_whatsapp_identities i ON i.member_id=m.id
      WHERE m.whatsapp_jid IN (?,?) OR i.jid IN (?,?)`).all(
      `${account}@s.whatsapp.net`, `${account}@lid`, `${account}@s.whatsapp.net`, `${account}@lid`);
    for (const phone of phoneVariants(account)) {
      const candidate = db.prepare('SELECT * FROM members WHERE phone_number=?').get(phone);
      if (candidate) candidates.push(candidate);
    }
    if (!candidates.length || (allowMultiple && new Set(candidates.map((member) => member.id)).size !== 1)) unresolved = true;
    for (const candidate of candidates) matches.set(candidate.id, candidate);
  }
  if (textAccounts.length) return {
    required: true, source: 'TEXT_ACCOUNT',
    targets: allowMultiple && !unresolved ? [...matches.values()].map((member) => ({ member })) : [],
    member: !unresolved && matches.size === 1 ? [...matches.values()][0] : null,
    error: unresolved || (matches.size !== 1 && !allowMultiple) ? 'Não identifiquei um único militar marcado. Nenhuma marcação foi feita.' : null
  };
  const textMentions = body.match(/@\S+/g) ?? [];
  if (allowMultiple) {
    // A pasted model is only a template. Require contact selection for a
    // filtered report so an unresolved mention cannot expand it to everyone.
    const mentions = textMentions.filter((token) => !/^@\d*ESCALANTE[,:.!?]?$/i.test(token) && !botIds.has(jidAccount(token.slice(1))));
    if (!mentions.length) return { required: false, source: 'SELF', targets: [], member: null, error: null };
    const member = mentions.length === 1 ? memberMentionedByName(body) : null;
    return { required: true, source: 'TEXT_NAME', targets: [], member,
      error: member ? null : 'Selecione os contatos dos militares com @.' };
  }
  const named = memberMentionedByName(body);
  const required = textMentions.length >= 2 || Boolean(named)
    || (withoutBotMention(body).startsWith('/') && textMentions.length > 0);
  if (!required) {
    const command = withoutBotMention(body).replace(/^\/+\s*/, '');
    const written = writtenServiceTarget(normalizeMentionLabel(parseColonelMarking(command)?.text ?? command), null, null);
    if (written.member || written.error) return { required: true, source: 'WRITTEN_NAME', targets: [], member: written.member ?? null, error: written.error ?? null };
  }
  return { required, source: required ? 'TEXT_NAME' : 'SELF', targets: [], member: named,
    error: required && !named ? 'Não identifiquei um único militar marcado. Selecione o contato usando @. Nenhuma marcação foi feita.' : null };
}

const delegatedMarkingPattern = /\b(?:COLOCA|COLOCAR|COLOQUE|POE|POR|PONHA|BOTA|BOTAR|BOTE|MARCA|MARCAR|MARQUE|LANCA|LANCAR|LANCE|ESCALA|ESCALAR|INCLUA|ADICIONA|ADICIONAR|CRIA|CRIAR|CRIE)\b/;
const isDelegatedMarkingText = (body) => delegatedMarkingPattern.test(normalizeMentionLabel(body));
const colonelRankPattern = /(?:T\.?\s*C\.?|TEN(?:ENTE)?\.?[\s-]+(?:CEL\.?|CORONEL)|CEL\.?|CORON[EO]L)/iu.source;
const colonelNamePattern = /ED[ÊEÉ]NIO\b/iu.source;
const colonelActionPattern = /(?:(?:ESCALAD[OA]|COLOCAD[OA]|DESIGNAD[OA]|MARCAD[OA]|LAN[ÇC]AD[OA])\s+PELO|POR\s+(?:ORDEM|DETERMINA[ÇC][ÃA]O)\s+DO)/iu.source;
const colonelMarkingPattern = new RegExp(`\\b${colonelActionPattern}\\s+${colonelRankPattern}(?:\\s+${colonelNamePattern})?\\b`, 'iu');
const colonelShorthand = `(?:PELO\\s+)?${colonelRankPattern}\\s+${colonelNamePattern}`;
// Constrain the short form to the start or parentheses. In "marcar TC Edênio",
// the written name is still the intended recipient.
const colonelShorthandPattern = new RegExp(`^\\s*\\/?\\s*${colonelShorthand}|\\(\\s*${colonelShorthand}\\s*\\)`, 'iu');

function parseColonelMarking(value) {
  const phrase = value.match(colonelMarkingPattern) ?? value.match(colonelShorthandPattern);
  if (!phrase) return null;
  let before = value.slice(0, phrase.index);
  let after = value.slice(phrase.index + phrase[0].length);
  if (/\(\s*$/.test(before) && /^\s*\)/.test(after)) {
    before = before.replace(/\(\s*$/, '');
    after = after.replace(/^\s*\)/, '');
  }
  const introduction = normalizeMentionLabel(before).replace(/^\/+\s*/, '');
  const markingVerb = introduction.match(delegatedMarkingPattern);
  if (introduction && markingVerb?.index !== 0 && !/^(?:DIAS?\b|HOJE\b|AMANHA\b|\d)/.test(introduction)) return null;
  return {
    text: (before + ' ' + after.replace(/^[ \t]*[:,][ \t]*/, ' ')).trim(),
    displayPrefix: edenioAssignmentLabel
  };
}

const delegatedRemovalActions = [
  'RETIRA', 'RETIRAR', 'RETIRE', 'TIRA', 'TIRAR', 'TIRE',
  'EXCLUI', 'EXCLUIR', 'EXCLUA', 'REMOVE', 'REMOVER', 'REMOVA',
  'APAGA', 'APAGAR', 'APAGUE', 'DESMARCA', 'DESMARCAR', 'DESMARQUE',
  'CANCELA', 'CANCELAR', 'CANCELE'
];

const replacementTailPattern = /[,;]?\s+(?:E\s+)?(?:LANCAR|LANCA|LANCE|COLOCAR|COLOQUE|MARCAR|MARQUE|ESCALAR)\s+(?:(?:SO|SOMENTE|APENAS)\s+)?(.+)$/i;
const isCompoundReplacement = (text) => isDelegatedRemovalText(text) && replacementTailPattern.test(normalizeMentionLabel(text));

function memberByWrittenName(value) {
  const label = normalizeMentionLabel(value).replace(/^(?:O|A)\s+/, '').replace(/[.,;:]\s*$/, '').trim();
  const matches = db.prepare('SELECT * FROM members').all().filter((item) =>
    [item.operational_name, item.full_name, `${item.rank} ${item.operational_name}`]
      .filter(Boolean).some((name) => normalizeMentionLabel(name) === label));
  return matches.length === 1 ? matches[0] : null;
}

function parseHoursRequest(value) {
  const text = normalizeMentionLabel(value).replace(/^\/+\s*/, '');
  const prefix = text.match(/^(?:(?:VER|MOSTRAR|MOSTRE|MOSTRA|CONSULTAR|CONSULTE|MANDAR|MANDE|MANDA|ENVIAR|ENVIE|QUERO VER|ME MOSTRE|ME MANDA)\s+(?:(?:O|AS)\s+)?)?(?:BANCO[ -]+DE[ -]+HORAS|HORAS(?:\s+EXTRAS)?)\b/);
  return prefix ? { selector: text.slice(prefix[0].length).trim() } : null;
}

// Resolve only the explicit name between a service verb and the date. Never
// guess a contact from a partial name, a parenthetical note or a reminder.
function writtenServiceTarget(text, explicitTarget, sender) {
  if (explicitTarget) return { member: explicitTarget };
  text = text.replace(/["'“”‘’*]/g, ' ').replace(/\s+/g, ' ').trim();
  if (/^ESCALA\b/.test(text) || parseMarkingScheduleCommand(text)) return { member: sender };
  const action = delegatedRemovalAction(text) ?? text.match(delegatedMarkingPattern);
  if (!action || action.index !== 0) return { member: sender };
  let rest = text.slice(action[0].length).trim();
  // Strip a month introduced as part of the request before looking for a
  // written recipient. A bare name such as "Marco" can itself be a member.
  const monthIntro = rest.search(/\b(?:MES|NO|EM|DO|DE|PARA|PRO|PRA|ESTE|ESSE|NESTE|NESSE|DESTE|DESSE|PROXIMO)\b/);
  if (monthIntro >= 0) {
    const suffix = rest.slice(monthIntro);
    const month = parseRequestedMonth(suffix);
    if (month.error) return { error: month.error };
    if (month.requested) rest = rest.slice(0, monthIntro) + month.text;
  }
  const dateStart = rest.search(/\b(?:DIAS?\s*(?=[:\d])|DIAS?\s+COMPLETOS?\b|HOJE|HOJ|HJ|AMANHA|NOITE|DIURNO|NOTURNO|\d)/);
  if (dateStart < 0) return { member: sender };
  const name = rest.slice(0, dateStart).replace(/\b(?:DOS?|NOS?|OS|DE|PARA)\s*$/, '').trim();
  if (!name || /^(?:EU|MIM|PARA MIM|ME|MEU|MINHA|O|A)$/.test(name)) return { member: sender };
  // "O serviço" and "meu serviço" describe the sender's booking, not a
  // member name. Keep this vocabulary closed so unknown names still fail.
  const serviceNoun = '(?:SERVICOS?|EXTRAS?|MARCACAO|MARCACOES|VAGAS?|HORARIOS?)';
  const selfService = new RegExp(`^(?:(?:O|A|OS|AS)\\s+)?(?:(?:MEU|MEUS|MINHA|MINHAS)\\s+)?${serviceNoun}$`);
  if (delegatedRemovalAction(text) && selfService.test(name)) return { member: sender };
  const writtenName = delegatedRemovalAction(text)
    ? name.replace(new RegExp(`^(?:(?:O|A|OS|AS)\\s+)?${serviceNoun}\\s+(?:DO|DA|DE)\\s+`), '') : name;
  const member = memberByWrittenName(writtenName);
  return member ? { member } : { error: 'Não identifiquei um único militar com esse nome. Use o nome cadastrado completo ou marque o contato com @. Nenhuma alteração foi feita.' };
}

function differsByAtMostOneCharacter(left, right) {
  if (Math.abs(left.length - right.length) > 1) return false;
  let leftIndex = 0;
  let rightIndex = 0;
  let differences = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    if (left[leftIndex] === right[rightIndex]) {
      leftIndex += 1;
      rightIndex += 1;
      continue;
    }
    differences += 1;
    if (differences > 1) return false;
    if (left.length > right.length) leftIndex += 1;
    else if (right.length > left.length) rightIndex += 1;
    else {
      leftIndex += 1;
      rightIndex += 1;
    }
  }
  return differences + Number(leftIndex < left.length || rightIndex < right.length) <= 1;
}

function delegatedRemovalAction(body) {
  const normalized = normalizeMentionLabel(body);
  const words = [...normalized.matchAll(/\b[A-Z]{3,}\b/g)];
  return words.find((match) => delegatedRemovalActions.some((action) =>
    match[0] === action || differsByAtMostOneCharacter(match[0], action))) ?? null;
}

const isDelegatedRemovalText = (body) => Boolean(delegatedRemovalAction(body));
function removeDelegatedRemovalAction(body) {
  const match = delegatedRemovalAction(body);
  if (!match) return body;
  return `${body.slice(0, match.index)} ${body.slice(match.index + match[0].length)}`;
}
const assignmentChangePattern = /\b(?:TROCA|TROCAR|TROQUE|SUBSTITUI|SUBSTITUIR|SUBSTITUA|REMANEJA|REMANEJAR|REMANEJE)\b/;
const remaneuverPattern = /\b(?:REMANEJA|REMANEJAR|REMANEJE)\b/;
const isAssignmentChangeText = (body) => assignmentChangePattern.test(normalizeMentionLabel(body));

function parseActiveMarkingRequest(text) {
  const competency = activeCompetency();
  return parseMarkingRequest(text, {
    month: competency?.month,
    year: competency?.year,
    today: dayjs().format('YYYY-MM-DD')
  });
}

const columnOpenActionPattern = /\b(?:ABRIR|ABRA|ABRE|LIBERAR|LIBERE|LIBERA|DESTRANCAR|DESTRANQUE)\b/;
const columnCloseActionPattern = /\b(?:FECHAR|FECHE|FECHA|TRANCAR|TRANQUE|TRANCA)\b/;
const columnAfterNumberPattern = /\b(?:[345]\s*(?:A|ª)?|TERCEIRA|QUARTA|QUINTA)\s*(?:COLUNA|COLINA|POSICAO)(?=\s|[,.]|$)/;
const columnBeforeNumberPattern = /\b(?:COLUNA|COLINA|POSICAO)\s*(?:[345]\s*(?:A|ª)?|TERCEIRA|QUARTA|QUINTA)(?=\s|[,.]|$)/;
const markingScheduleWordPattern = /\b(?:CRONOGRAMA|CONROGRAMA|CRONOGAMA|CRONOGRMA)\b/;
const markingScheduleStartPattern = /\b(?:INICIAR|INICIE|INICIA|INICIANDO|INICIO|REINICIAR|REINICIE|REINICIA|COMECA|COMECAR|COMECE|COMECANDO|RECOMECA|RECOMECAR|RECOMECE|DAR\s+INICIO)\b/;
const markingScheduleStopPattern = /\b(?:PARAR|PARE|ENCERRAR|ENCERRE|FINALIZAR|FINALIZE|INTERROMPER|INTERROMPA|CANCELAR|CANCELE)\b/;
const freeMarkingPattern = /\b(?:(?:LIBERAR|LIBERE|DEIXAR|DEIXE)\s+(?:A\s+)?MARCACAO\s+LIVRE|MARCACAO\s+LIVRE)\b/;

function parseMarkingScheduleCommand(value) {
  const normalized = normalizeMentionLabel(value).replace(/^\/+\s*/, '');
  if (freeMarkingPattern.test(normalized)) return { action: 'STOP' };
  const savedStart = normalized.match(/^(?:(?:INICIAR|INICIE|INICIA|COMECAR|COMECA|COMECE|DAR\s+INICIO)\s+(?:A\s+)?)?MARCACAO(?:\s+(.+?))?[.!?]*$/);
  if (savedStart && !/\b(?:DIA|COLUNA|COLINA|POSICAO)\b|\d{1,2}\/\d{1,2}\/20\d{2}/.test(savedStart[1] || '')) {
    return { action: 'START_SAVED', monthSelector: savedStart[1]?.replace(/\bDEZEBRO\b/g, 'DEZEMBRO') || null };
  }
  if (/^(?:INICIAR|INICIE|INICIA|COMECAR|COMECA|COMECE|DAR\s+INICIO)\s+(?:A\s+)?MARCACAO\b/.test(normalized)) return { action: 'START' };
  if (!markingScheduleWordPattern.test(normalized) && !/\bFILA\b/.test(normalized)) return null;
  if (markingScheduleStopPattern.test(normalized)) return { action: 'STOP' };
  if (!markingScheduleWordPattern.test(normalized)) return null;
  return { action: markingScheduleStartPattern.test(normalized) ? 'START' : 'SHOW' };
}

function parseMarkingScheduleStartDetails(value, competency) {
  const normalized = normalizeMentionLabel(value).replace(/[ªº]/g, 'A');
  const columnMatch = normalized.match(/\b([2345])\s*A?\s*(?:COLUNA|COLINA|POSICAO)\b/);
  if (!columnMatch) return { error: 'Informe a coluna. Exemplo: *iniciar cronograma dia 25/09/2026, 2ª coluna*.' };
  const completeDate = normalized.match(/\b([0-3]?\d)\/(0?\d|1[0-2])\/(20\d{2})\b/);
  const shortDate = !completeDate ? normalized.match(/\b([0-3]?\d)\/(0?\d|1[0-2])\b/) : null;
  const dayOnly = !completeDate && !shortDate ? normalized.match(/\bDIA\s+([0-3]?\d)\b/) : null;
  if (!completeDate && !shortDate && !dayOnly) {
    return { error: 'Informe a data de início. Exemplo: *iniciar cronograma dia 25/09/2026, 2ª coluna*.' };
  }
  const day = Number(completeDate?.[1] ?? shortDate?.[1] ?? dayOnly?.[1]);
  const month = Number(completeDate?.[2] ?? shortDate?.[2] ?? competency.month);
  const year = Number(completeDate?.[3] ?? competency.year);
  const date = dayjs(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`);
  const canonical = `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year}`;
  if (!date.isValid() || date.format('DD/MM/YYYY') !== canonical) return { error: `A data ${canonical} é inválida.` };
  const startsAt = date.startOf('day').hour(markingRoundStartHour).minute(0).second(0).millisecond(0);
  if (date.endOf('day').isBefore(dayjs())) return { error: 'A data de início já passou.' };
  return { column: Number(columnMatch[1]), date: date.format('YYYY-MM-DD'), startsAt, error: null };
}

const memberStatusManagementPattern = /\b(?:COLOCA|COLOCAR|COLOQUE|POE|POR|PONHA|DEIXA|DEIXAR|DEIXE|MUDA|MUDAR|MUDE|ALTERA|ALTERAR|ALTERE)\b/;

export function parseMemberStatusCommand(value) {
  const original = String(value ?? '');
  if (/[()]/.test(original)) return null;
  const normalized = normalizeMentionLabel(original).replace(/^\/+/, '').trim();
  if (!normalized) return null;
  const statusText = normalized.replace(/\b(?:(?:NAO\s+)?(?:RETIRAR|RETIRE|REMOVER|REMOVA|EXCLUIR|EXCLUA|APAGAR|APAGUE)|MANTER|MANTENHA|PRESERVAR|PRESERVE)\s+(?:OS?\s+)?EXTRAS?\b/g, ' ').replace(/\s+/g, ' ').trim();
  const returnFromVacation = /\b(?:VOLTAR|VOLTE|VOLTOU|RETORNAR|RETORNE|RETORNOU|SAIR|SAIA|SAIU)\b/.test(statusText)
    && /\bFERIAS\b/.test(statusText);
  const directStatus = /^(?:DE\s+)?(?:FERIAS|LICENCA|AFASTAD[OA]|ATIV[OA]|INATIV[OA]|DESATIVAD[OA])(?:\s+POR\s+FAVOR)?$/.test(statusText);
  const managementAction = memberStatusManagementPattern.test(statusText);
  const explicitAction = returnFromVacation || /\b(?:AFASTAR|AFASTE|ATIVAR|ATIVE|REATIVAR|REATIVE|DESATIVAR|DESATIVE)\b/.test(statusText);
  if (!directStatus && !managementAction && !explicitAction) return null;

  if (/\b(?:DESATIVAR|DESATIVE|DESATIVAD[OA]|INATIV[OA])\b/.test(statusText)) return { status: 'INACTIVE' };
  if (returnFromVacation || /\b(?:REATIVAR|REATIVE|ATIVAR|ATIVE|ATIV[OA])\b/.test(statusText)) return { status: 'ACTIVE' };
  if (/\bFERIAS\b/.test(statusText)) return { status: 'VACATION' };
  if (/\bLICENCA\b/.test(statusText)) return { status: 'LEAVE' };
  if (/\b(?:AFASTAR|AFASTE|AFASTAD[OA])\b/.test(statusText)) return { status: 'AWAY' };
  return null;
}

const schedulePlanStartPattern = /\bA\s+MARCACAO\s+(?:PODE\s+)?(?:INICIAR|COMECAR)\s+AGORA\b/;
const schedulePlanRowPattern = /^\s*(\d+)\s*[.)-]\s*(.+?)\s*[—–-]\s*(?:AT[EÉ]\s+)?(\d{1,2})(?:[:Hh](\d{2}))?\s*[Hh]?\s*$/i;

export function parseMarkingSchedulePlan(value) {
  const text = String(value ?? '').trim();
  const normalized = normalizeMentionLabel(text);
  const heading = normalized.match(/\bESCALA\s+DE\s+([A-Z]+)(?:\s+DE\s+(20\d{2}))?/);
  if (!heading || !schedulePlanStartPattern.test(normalized)) return null;
  const month = commandMonthNames.indexOf(heading[1]) + 1;
  const columnMatch = normalized.match(/\b([2345])\s*(?:A|ª)?\s+COLUNA\b/);
  if (!month) return { error: 'Não reconheci o mês informado no cronograma.' };
  if (!columnMatch) return { error: 'Informe no cronograma se a fila é da 2ª, 3ª, 4ª ou 5ª coluna.' };

  let currentDate = null;
  const entries = [];
  for (const line of text.split(/\r?\n/).map((item) => item.trim()).filter(Boolean)) {
    const dateMatch = line.match(/\b([0-3]?\d)\/(0?\d|1[0-2])\/(20\d{2})\b/);
    if (dateMatch) {
      const candidate = dayjs(`${dateMatch[3]}-${String(Number(dateMatch[2])).padStart(2, '0')}-${String(Number(dateMatch[1])).padStart(2, '0')}`);
      if (!candidate.isValid() || candidate.format('DD/MM/YYYY') !== `${String(Number(dateMatch[1])).padStart(2, '0')}/${String(Number(dateMatch[2])).padStart(2, '0')}/${dateMatch[3]}`) {
        return { error: `A data ${dateMatch[0]} é inválida.` };
      }
      const weekdayWords = ['DOMINGO', 'SEGUNDA', 'TERCA', 'QUARTA', 'QUINTA', 'SEXTA', 'SABADO'];
      const normalizedLine = normalizeMentionLabel(line);
      const informedWeekday = weekdayWords.findIndex((weekday) => new RegExp(`\\b${weekday}(?:-?FEIRA)?\\b`).test(normalizedLine));
      if (informedWeekday >= 0 && informedWeekday !== candidate.day()) {
        return { error: `${dateMatch[0]} cai em ${markingWeekdayNames[candidate.day()]}, não em ${markingWeekdayNames[informedWeekday]}. Corrija a data ou o dia da semana.` };
      }
      currentDate = candidate.format('YYYY-MM-DD');
    }
    const row = line.match(schedulePlanRowPattern);
    if (!row) continue;
    if (!currentDate) return { error: `Informe a data antes do militar ${row[2].trim()}.` };
    const hour = Number(row[3]);
    const minute = Number(row[4] ?? 0);
    if (hour > 23 || minute > 59) return { error: `O horário informado para ${row[2].trim()} é inválido.` };
    const deadline = dayjs(`${currentDate}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00`);
    entries.push({ number: Number(row[1]), name: row[2].trim(), deadlineAt: deadline.toISOString() });
  }
  if (!entries.length) return { error: 'Não encontrei a lista numerada de militares e horários no cronograma.' };
  if (entries.some((entry, index) => entry.number !== index + 1)) return { error: 'A numeração do cronograma deve começar em 1 e seguir sem pular números.' };
  const scheduleDates = new Set(entries.map((entry) => dayjs(entry.deadlineAt).format('YYYY-MM-DD')));
  if (scheduleDates.size !== 1) return { error: 'O cronograma deve terminar no mesmo dia em que começou. Para outro dia, envie um novo cronograma com data e coluna.' };
  const firstDeadline = dayjs(entries[0].deadlineAt);
  const explicitScaleYear = heading[2] ? Number(heading[2]) : null;
  const scaleYear = explicitScaleYear ?? (firstDeadline.month() + 1 > month ? firstDeadline.year() + 1 : firstDeadline.year());
  return { month, year: scaleYear, column: Number(columnMatch[1]), entries, error: null };
}

function parseColumnCommand(value) {
  const normalized = normalizeMentionLabel(value);
  const openMatch = normalized.match(columnOpenActionPattern);
  const closeMatch = normalized.match(columnCloseActionPattern);
  const actionMatch = openMatch ?? closeMatch;
  const columnMatch = normalized.match(columnAfterNumberPattern) ?? normalized.match(columnBeforeNumberPattern);
  if (!actionMatch || !columnMatch) return null;
  const column = /[345]/.test(columnMatch[0]) ? Number(columnMatch[0].match(/[345]/)[0])
    : ['TERCEIRA', 'QUARTA', 'QUINTA'].findIndex((name) => columnMatch[0].includes(name)) + 3;
  const forceDelete = /\bEXCLUA\b/.test(normalized);
  const selection = normalized
    .replace(actionMatch[0], ' ')
    .replace(columnMatch[0], ' ')
    .replace(/\b(?:EXCLUA|NO|NA|DO|DA|MES|INTEIRO|TODA|TODO|TODAS|TODOS|TUDO|SO|SOMENTE)\b/g, ' ');
  const exceptMatch = selection.match(/\b(?:EXCETO|MENOS)\b/);
  const dateSelection = exceptMatch
    ? selection.slice((exceptMatch.index ?? 0) + exceptMatch[0].length)
    : selection;
  const parsed = parseActiveMarkingRequest(dateSelection);
  const parsedDays = [...new Set(parsed.choices.map((choice) => choice.day))];
  return {
    action: openMatch ? 'OPEN' : 'CLOSE',
    column,
    forceDelete,
    days: exceptMatch ? [] : parsedDays,
    excludedDays: exceptMatch ? parsedDays : [],
    error: parsed.error || (exceptMatch && !parsedDays.length ? 'Informe quais dias devem ficar de fora.' : null)
  };
}

async function senderIsGroupAdministrator(socket, message) {
  try {
    const metadata = await socket.groupMetadata(message.key.remoteJid);
    const context = messageContextInfo(message) ?? {};
    const senderAccounts = new Set([
      message.key.participant, message.key.participantAlt, message.key.participantPn,
      context.participant, context.participantAlt, context.participantPn
    ].filter(Boolean).map(jidAccount));
    const participant = metadata?.participants?.find((item) =>
      [item.id, item.lid, item.phoneNumber].filter(Boolean).some((jid) => senderAccounts.has(jidAccount(jid))));
    return ['admin', 'superadmin'].includes(String(participant?.admin ?? '').toLowerCase());
  } catch {
    return false;
  }
}

async function applyColumnCommand(request, requestedBy) {
  if (request.error) return request.error;
  const competency = activeCompetency();
  if (!competency) return 'Não há mês ativo para alterar as colunas.';
  const monthDates = db.prepare(`SELECT DISTINCT service_date FROM service_slots
    WHERE competency_id=? ORDER BY service_date`).all(competency.id).map((row) => row.service_date);
  const selectedDays = new Set(request.days);
  const excludedDays = new Set(request.excludedDays);
  const targetDates = request.excludedDays.length
    ? monthDates.filter((date) => !excludedDays.has(Number(dayjs(date).format('D'))))
    : request.days.length
      ? monthDates.filter((date) => selectedDays.has(Number(dayjs(date).format('D'))))
      : monthDates;
  if (!targetDates.length) return 'Não encontrei a data informada no mês ativo.';

  const administrator = db.prepare(`SELECT id FROM users WHERE role='ADMIN' AND active=1 ORDER BY id LIMIT 1`).get();
  if (!administrator) return 'Administrador do sistema não encontrado.';
  const placeholders = targetDates.map(() => '?').join(',');
  const newCapacity = request.column - 1;
  const assignmentsToRemove = request.action === 'CLOSE'
    ? db.prepare(`SELECT a.id,a.position_number,m.rank,m.operational_name,s.service_date,s.period
        FROM assignments a JOIN service_slots s ON s.id=a.service_slot_id JOIN members m ON m.id=a.member_id
        WHERE s.competency_id=? AND s.service_date IN (${placeholders})
          AND a.status='CONFIRMED' AND a.position_number>? ORDER BY s.service_date,s.period,a.position_number`)
      .all(competency.id, ...targetDates, newCapacity)
    : [];
  const excludedDescription = monthDates
    .filter((date) => excludedDays.has(Number(dayjs(date).format('D'))))
    .map((date) => dayjs(date).format('DD/MM/YYYY'));
  const dateDescription = request.excludedDays.length
    ? `Exceto: ${excludedDescription.join(', ')}`
    : request.days.length
      ? `${targetDates.length === 1 ? 'Data' : 'Datas'}: ${targetDates.map((date) => dayjs(date).format('DD/MM/YYYY')).join(', ')}`
      : '';
  const canonicalDates = request.excludedDays.length
    ? `exceto dias ${request.excludedDays.join(', ')}`
    : request.days.length
      ? `dia ${targetDates.map((date) => Number(dayjs(date).format('D'))).join(', ')}`
      : 'no mês inteiro';

  if (assignmentsToRemove.length && !request.forceDelete) {
    const affected = assignmentsToRemove.slice(0, 12).map((assignment) =>
      `• ${dayjs(assignment.service_date).format('DD/MM')} ${periodLabel(assignment.period)}, ${assignment.position_number}ª posição: ${assignment.rank} ${assignment.operational_name}`);
    if (assignmentsToRemove.length > affected.length) affected.push(`• e mais ${assignmentsToRemove.length - affected.length} marcação(ões)`);
    return `⚠️ *${request.column}ª COLUNA NÃO FOI FECHADA*

Existem ${assignmentsToRemove.length} marcação(ões) na(s) posição(ões) que serão fechadas.

${affected.join('\n')}

Para excluir essas marcações e fechar, envie:
*@Escalante fechar ${request.column}ª coluna ${canonicalDates} no mês ${String(competency.month).padStart(2, '0')}/${competency.year} EXCLUA*`;
  }

  const slots = db.prepare(`SELECT id,service_date,current_capacity FROM service_slots
    WHERE competency_id=? AND service_date IN (${placeholders}) ORDER BY service_date,id`)
    .all(competency.id, ...targetDates)
    .map((slot) => ({ ...slot, capacity: capacityAfterColumnChange(slot.current_capacity, request.action, request.column) }));
  const resultingColumns = db.transaction(() => {
    if (request.action === 'CLOSE' && request.forceDelete) {
      const remove = db.prepare('DELETE FROM assignments WHERE id=?');
      for (const assignment of assignmentsToRemove) remove.run(assignment.id);
    }
    return saveDayColumnCapacities(competency.id, slots, administrator.id, now());
  })();
  audit({ userId: administrator.id, action: `WHATSAPP_${request.action}_COLUMN`, entityType: 'SCHEDULE_PDF', entityId: competency.id,
    before: { assignmentsToRemove }, after: { column: request.column, dates: targetDates, excludedDays: request.excludedDays, resultingColumns },
    reason: `Solicitado no grupo por ${requestedBy.rank} ${requestedBy.operational_name}` });

  const removed = assignmentsToRemove.length && request.forceDelete
    ? `\n${assignmentsToRemove.length} marcação(ões) excluída(s).`
    : '';
  return `*${request.column}ª COLUNA ${request.action === 'OPEN' ? 'ABERTA' : 'FECHADA'}*
${competency.name}
${dateDescription}${removed}`.trim();
}

function extractDisplayPrefix(value) {
  const text = String(value ?? '');
  const matches = [...text.matchAll(/\(([^()]*)\)/g)];
  if (!matches.length) return { text, displayPrefix: null, error: null };
  if (matches.length > 1) return { text, displayPrefix: null, error: 'Informe somente uma observação entre parênteses por militar.' };
  const displayPrefix = matches[0][1].trim().replace(/\s+/g, ' ').replace(/\|/g, '/');
  if (!displayPrefix || displayPrefix.length > 40) {
    return { text, displayPrefix: null, error: 'A observação entre parênteses deve ter de 1 a 40 caracteres.' };
  }
  return {
    text: `${text.slice(0, matches[0].index)} ${text.slice(matches[0].index + matches[0][0].length)}`,
    displayPrefix,
    error: null
  };
}

function multiTargetSegments(socket, message, body, targets) {
  const structuredMentions = messageContextInfo(message)?.mentionedJid ?? [];
  const writtenMentions = [...body.matchAll(/@\S+/g)];
  if (writtenMentions.length !== structuredMentions.length) return null;
  const targetsByAccount = new Map(targets.map((target) => [jidAccount(target.jid), target.member]));
  const anchors = [];
  structuredMentions.forEach((jid, index) => {
    const member = targetsByAccount.get(jidAccount(jid));
    const mention = writtenMentions[index];
    if (member && mention) anchors.push({ member, start: mention.index, end: mention.index + mention[0].length });
  });
  if (anchors.length !== targets.length) return null;
  return anchors.map((anchor, index) => ({
    member: anchor.member,
    text: body.slice(anchor.end, anchors[index + 1]?.start ?? body.length)
  }));
}

async function assignMultipleMentionedMembers(socket, message, body, targets) {
  if (!commandMonthContext.getStore()) {
    const request = resolveRequestedMonth(body);
    if (request.error) return request.error;
    if (request.requested) return commandMonthContext.run(request, () =>
      assignMultipleMentionedMembers(socket, message, request.text, targets));
  }
  const segments = multiTargetSegments(socket, message, body, targets);
  if (!segments) return 'Não consegui separar o pedido de cada militar. Nenhuma marcação foi feita. Informe o turno logo depois de cada contato marcado.';

  const planned = [];
  let inheritedDay = null;
  for (const segment of segments) {
    const decorated = extractDisplayPrefix(segment.text);
    if (decorated.error) return `${decorated.error} Nenhuma marcação foi feita.`;
    let parsed = parseActiveMarkingRequest(decorated.text);
    // Em "@Fragoso hoje dia e @Gelson noite", o segundo trecho herda a
    // mesma data. A herança só é aceita quando o trecho anterior tem um dia.
    if ((parsed.error || !parsed.choices.length) && inheritedDay) {
      const inherited = parseActiveMarkingRequest(`${inheritedDay} ${decorated.text}`);
      if (!inherited.error && inherited.choices.length) parsed = inherited;
    }
    if (parsed.error || !parsed.choices.length) {
      return `Não entendi o dia e o turno de *${segment.member.rank} ${segment.member.operational_name}*. Nenhuma marcação foi feita. Coloque o pedido logo após cada militar.`;
    }
    const days = [...new Set(parsed.choices.map((choice) => choice.day))];
    inheritedDay = days.length === 1 ? days[0] : null;
    planned.push({ member: segment.member, choices: parsed.choices, displayPrefix: decorated.displayPrefix });
  }

  const results = [];
  const mentions = [];
  for (const item of planned) {
    const result = await assignNaturalChoices(item.member, item.choices, { displayPrefix: item.displayPrefix });
    if (result?.type === 'TEXT') {
      results.push(`*${item.member.rank.toUpperCase()} ${item.member.operational_name.toUpperCase()}*\n${result.text}`);
      mentions.push(...(result.mentions ?? []));
    } else {
      results.push(`*${item.member.rank.toUpperCase()} ${item.member.operational_name.toUpperCase()}*\n${result}`);
    }
  }
  return { type: 'TEXT', text: `*RESULTADO PARA ${planned.length} MILITARES*\n\n${results.join('\n\n')}`, mentions: [...new Set(mentions)] };
}

function logOutboundMessage(socket, result, remoteJid, body) {
  db.prepare(`INSERT OR IGNORE INTO whatsapp_messages
    (message_id,remote_jid,sender_jid,direction,body,created_at) VALUES (?,?,?,?,?,?)`)
    .run(result?.key?.id ?? `OUT-${Date.now()}`, remoteJid, socket.user?.id ?? null, 'OUTBOUND', String(body ?? '').slice(0, 2000), now());
}

export async function handleIncomingMessages(socket, { messages }) {
  for (const message of messages) {
    if (!message.message || message.key.fromMe || message.key.remoteJid === 'status@broadcast') continue;
    const remoteJid = message.key.remoteJid;
    const messageId = message.key.id;
    const body = textFromMessage(message).trim();
    if (!remoteJid?.endsWith('@g.us') || !messageId || !body) continue;
    if (!configuredGroupJids().includes(remoteJid)) continue;
    // Aprende silenciosamente o vínculo PN/LID dos participantes. Mensagens comuns
    // continuam sem interpretação e sem resposta até alguém chamar o bot.
    const originalIdentity = resolveMemberIdentity(message.key);
    const generationAnswer = await handleMonthGenerationAnswer(socket, message, body, originalIdentity);
    if (generationAnswer.handled) {
      if (generationAnswer.text) {
        const sent = await socket.sendMessage(remoteJid, { text: generationAnswer.text }, { quoted: message });
        logOutboundMessage(socket, sent, remoteJid, generationAnswer.text);
      }
      continue;
    }
    if (!isAddressedToBot(socket, message, body)) continue;
    const directText = withoutBotMention(body);
    const directMultilineText = withoutBotMentionPreservingLines(body);
    const hoursRequest = parseHoursRequest(directText);
    const directSelection = parseMarkingRequest(directMultilineText);
    const directChoices = directSelection.choices;
    const directTarget = await mentionedMember(socket, message, { allowMultiple: Boolean(hoursRequest) });
    const markingSchedulePlan = parseMarkingSchedulePlan(directMultilineText);
    const memberStatusRequest = parseMemberStatusCommand(directText);
    const undoRequest = isUndoCommand(directText);
    const groupAdministrator = memberStatusRequest || undoRequest
      ? await senderIsGroupAdministrator(socket, message)
      : false;
    const colonelRequest = parseColonelMarking(directText);
    const multiTargetRequest = !colonelRequest && directTarget.targets?.length > 1 && isDelegatedMarkingText(directText);
    const compoundReplacement = isCompoundReplacement(directText);
    const quotedCandidate = quotedMemberRequest(socket, message);
    const hasDirectMarkingRequest = directChoices.length > 0 || Boolean(directSelection.error)
      || isDelegatedMarkingText(directText) || isDelegatedRemovalText(directText) || isAssignmentChangeText(directText)
      || Boolean(memberStatusRequest);
    // Explicit booking verbs without a recipient refer to the sender. A
    // bare date in a reply can still delegate to the quoted participant.
    const senderBooking = Boolean(colonelRequest)
      || /^(?:LANCA|LANCAR|LANCE|MARCA|MARCAR|MARQUE)\b/.test(normalizeMentionLabel(directText).replace(/^\/+\s*/, ''));
    const quotedTargetIdentity = !hoursRequest && !undoRequest && !senderBooking && !isDelegatedRemovalText(directText) && !directTarget.required && hasDirectMarkingRequest && quotedCandidate
      ? await resolveMemberIdentityWithMapping(socket, quotedCandidate.key)
      : null;
    // A new command takes precedence over a quoted message. Quoting a request
    // and only calling the bot still delegates to the original author.
    const hasDirectRequest = Boolean(hoursRequest || colonelRequest) || directTarget.required || directChoices.length > 0 || Boolean(directSelection.error)
      || directText.startsWith('/') || isDelegatedMarkingText(directText) || isDelegatedRemovalText(directText)
      || isAssignmentChangeText(directText) || Boolean(markingSchedulePlan) || Boolean(parseMarkingScheduleCommand(directText)) || Boolean(memberStatusRequest) || undoRequest;
    const quotedRequest = hasDirectRequest ? null : quotedCandidate;
    const effectiveBody = quotedRequest?.body ?? body;
    const explicitSlash = effectiveBody.startsWith('/');
    const commandText = quotedRequest ? withoutBotMentionPreservingLines(effectiveBody) : directMultilineText;
    const identity = quotedRequest
      ? await resolveMemberIdentityWithMapping(socket, quotedRequest.key)
      : (originalIdentity.member ? originalIdentity : await resolveMemberIdentityWithMapping(socket, message.key));
    const targetMember = quotedRequest ? null : (directTarget.member ?? quotedTargetIdentity?.member ?? null);
    const quotedTargetMissing = Boolean(quotedTargetIdentity && !quotedTargetIdentity.member);
    const senderJid = identity.senderJid;
    if (!senderJid) continue;
    const processedMessageId = messageId;
    const processed = db.prepare('INSERT OR IGNORE INTO processed_messages (message_id,sender_jid,received_at,processed_at) VALUES (?,?,?,?)').run(processedMessageId, senderJid, now(), now());
    if (!processed.changes) continue;
    console.info(JSON.stringify({ event: 'whatsapp_command', handlerVersion: commandHandlerVersion, pid: process.pid,
      messageId, senderMemberId: originalIdentity.member?.id ?? null,
      targetMemberId: quotedRequest ? identity.member?.id ?? null : targetMember?.id ?? (directTarget.required ? null : identity.member?.id ?? null),
      targetMemberIds: directTarget.targets?.length > 1 ? directTarget.targets.map((target) => target.member.id) : undefined,
      source: quotedRequest ? 'QUOTE' : quotedTargetIdentity ? 'QUOTE_TARGET' : directTarget.source,
      rejected: Boolean((!quotedRequest && directTarget.error && !multiTargetRequest && !isAssignmentChangeText(directText)) || quotedTargetMissing) }));
    db.prepare('INSERT OR IGNORE INTO whatsapp_messages (message_id,remote_jid,sender_jid,direction,body,created_at) VALUES (?,?,?,?,?,?)')
      .run(processedMessageId, remoteJid, senderJid, 'INBOUND', effectiveBody.slice(0, 2000), now());
    // Permission belongs to the actual sender, never to a mentioned/quoted member.
    const actorIdentity = originalIdentity.member ? originalIdentity : quotedRequest
      ? await resolveMemberIdentityWithMapping(socket, message.key) : identity;
    const panelAdministrator = isConfiguredAdministrator(actorIdentity.member);
    const reply = await recordWhatsAppCommand({ groupJid: remoteJid, actorMemberId: actorIdentity.member?.id,
      messageId: processedMessageId, commandText,
      permission: groupAdministrator ? 'GROUP_ADMIN' : panelAdministrator ? 'PANEL_ADMIN' : 'SELF',
      reportChangedMonths: true, fallbackCompetencyId: activeCompetency()?.id }, async () => identity.member
      ? hoursRequest
        ? hoursReport(hoursRequest, directTarget)
      : isAssignmentChangeText(directText)
        ? await changeExtraAssignment(socket, message, body, directText,
          directTarget.targets?.length ? directTarget.targets : targetMember ? [{ member: targetMember }] : [], identity.member)
      : compoundReplacement && directTarget.targets?.length === 2
        ? await executeCommand(identity.member, commandText, { explicitSlash, targetMember: directTarget.targets[0].member,
          replacementMember: directTarget.targets[1].member, requiresTarget: true, groupAdministrator, panelAdministrator, actorMemberId: actorIdentity.member?.id, groupJid: remoteJid })
      : multiTargetRequest && !compoundReplacement
        ? await assignMultipleMentionedMembers(socket, message, body, directTarget.targets)
        : quotedTargetMissing
        ? 'O autor da mensagem citada não está cadastrado no efetivo. Nenhuma marcação foi feita.'
        : !quotedRequest && directTarget.error
        ? directTarget.error
        : await executeCommand(identity.member, commandText, {
          explicitSlash,
          targetMember,
          requiresTarget: !quotedRequest && (directTarget.required || Boolean(quotedTargetIdentity)),
          groupAdministrator,
          panelAdministrator,
          actorMemberId: actorIdentity.member?.id,
          groupJid: remoteJid
        })
      : quotedRequest
        ? 'O autor da mensagem citada não está cadastrado no efetivo.'
        : 'Seu telefone não está cadastrado no efetivo. Peça ao escalante para preencher seu número no painel.');
    if (reply?.type === 'TEXT') {
      const sent = await socket.sendMessage(remoteJid, { text: reply.text, mentions: reply.mentions ?? [] }, { quoted: message });
      logOutboundMessage(socket, sent, remoteJid, reply.text);
      if (reply.monthGenerationRequest && sent?.key?.id) {
        const request = reply.monthGenerationRequest;
        writeSetting(monthGenerationKey(remoteJid, request.memberId), JSON.stringify({
          target: request.target, action: request.action, promptId: sent.key.id, expiresAt: Date.now() + 5 * 60 * 1000
        }), null);
      }
      if (reply.pdf) {
        const document = await socket.sendMessage(remoteJid, {
          document: reply.pdf.buffer,
          mimetype: 'application/pdf',
          fileName: reply.pdf.fileName,
          caption: `Escala de ${reply.pdf.competencyName}.`
        });
        logOutboundMessage(socket, document, remoteJid, `Escala de ${reply.pdf.competencyName}.`);
      }
    } else if (reply?.type === 'PDF') {
      const sent = await socket.sendMessage(remoteJid, { document: reply.buffer, mimetype: 'application/pdf', fileName: reply.fileName, caption: `Escala de ${reply.competencyName}.` }, { quoted: message });
      logOutboundMessage(socket, sent, remoteJid, `Escala de ${reply.competencyName}.`);
    } else if (reply) {
      const sent = await socket.sendMessage(remoteJid, { text: reply }, { quoted: message });
      logOutboundMessage(socket, sent, remoteJid, reply);
    }
  }
}

function jidCandidates(key) {
  return [...new Set([
    key.participant,
    key.participantAlt,
    key.participantPn,
    key.senderPn,
    key.remoteJid?.endsWith('@g.us') ? null : key.remoteJid,
    key.remoteJidAlt
  ].filter((jid) => typeof jid === 'string' && (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid'))))];
}

function phoneFromJid(jid) {
  if (!jid?.endsWith('@s.whatsapp.net')) return null;
  const phone = jid.split('@')[0].split(':')[0].replace(/\D/g, '');
  return phone.length >= 10 ? phone : null;
}

export function phoneVariants(phoneNumber) {
  if (!phoneNumber) return [];
  const variants = new Set([phoneNumber]);
  if (phoneNumber.startsWith('55') && phoneNumber.length === 13 && phoneNumber[4] === '9') {
    variants.add(`${phoneNumber.slice(0, 4)}${phoneNumber.slice(5)}`);
  }
  if (phoneNumber.startsWith('55') && phoneNumber.length === 12) {
    variants.add(`${phoneNumber.slice(0, 4)}9${phoneNumber.slice(4)}`);
  }
  return [...variants];
}

function resolveMemberIdentity(key) {
  const candidates = jidCandidates(key);
  const phoneJid = candidates.find((jid) => jid.endsWith('@s.whatsapp.net')) ?? null;
  const phoneNumber = phoneFromJid(phoneJid);
  let member = null;
  const findByJid = db.prepare('SELECT * FROM members WHERE whatsapp_jid=?');
  const findByIdentity = db.prepare(`SELECT m.* FROM member_whatsapp_identities i JOIN members m ON m.id=i.member_id WHERE i.jid=?`);
  for (const jid of candidates) {
    member = findByJid.get(jid) ?? findByIdentity.get(jid);
    if (member) break;
  }
  if (!member && phoneNumber) {
    const findByPhone = db.prepare('SELECT * FROM members WHERE phone_number=?');
    for (const candidate of phoneVariants(phoneNumber)) {
      member = findByPhone.get(candidate);
      if (member) break;
    }
  }
  if (member) {
    const register = db.prepare(`INSERT OR IGNORE INTO member_whatsapp_identities (member_id,jid,phone_number,source,verified_at) VALUES (?,?,?,?,?)`);
    for (const jid of candidates) register.run(member.id, jid, phoneNumber, 'MESSAGE', now());
    if (phoneJid && member.whatsapp_jid !== phoneJid) {
      db.prepare('UPDATE members SET whatsapp_jid=?,updated_at=? WHERE id=?').run(phoneJid, now(), member.id);
      member = { ...member, whatsapp_jid: phoneJid };
    }
    if (!member.phone_number && phoneNumber) {
      db.prepare('UPDATE members SET phone_number=?,updated_at=? WHERE id=?').run(phoneNumber, now(), member.id);
      member = { ...member, phone_number: phoneNumber };
    }
  }
  return { member, senderJid: phoneJid ?? candidates[0] ?? key.participant ?? key.remoteJid, phoneNumber };
}

async function resolveMemberIdentityWithMapping(socket, key) {
  const direct = resolveMemberIdentity(key);
  if (direct.member) return direct;
  const lid = jidCandidates(key).find((jid) => jid.endsWith('@lid'));
  if (!lid) return direct;

  let phoneJid = null;
  try {
    phoneJid = await socket.signalRepository?.lidMapping?.getPNForLID?.(lid);
  } catch { /* O metadado do grupo abaixo ainda pode fornecer o telefone. */ }
  if (!phoneJid && key.remoteJid?.endsWith('@g.us')) {
    try {
      const metadata = await socket.groupMetadata(key.remoteJid);
      const participant = metadata?.participants?.find((item) => item.id === lid || item.lid === lid);
      phoneJid = participant?.phoneNumber
        ?? (participant?.id?.endsWith('@s.whatsapp.net') ? participant.id : null);
    } catch { /* Sem mapeamento disponível; mantém o resultado original. */ }
  }
  if (!phoneJid?.endsWith('@s.whatsapp.net')) return direct;
  return resolveMemberIdentity({ ...key, participantPn: phoneJid, participantAlt: lid });
}

export async function discoverMemberWhatsAppJid(memberId) {
  const member = db.prepare('SELECT id,phone_number,whatsapp_jid FROM members WHERE id=?').get(memberId);
  if (!member?.phone_number || !connection.socket || connection.status !== 'CONNECTED' || typeof connection.socket.onWhatsApp !== 'function') return member ?? null;
  const candidates = phoneVariants(member.phone_number).map((phone) => `${phone}@s.whatsapp.net`);
  const found = await connection.socket.onWhatsApp(...candidates);
  const match = found?.find((item) => item?.exists && typeof (item.jid ?? item.pn ?? item.lid) === 'string');
  const phoneJid = [match?.jid, match?.pn].find((jid) => jid?.endsWith('@s.whatsapp.net')) ?? null;
  const lidJid = match?.lid?.endsWith('@lid') ? match.lid : null;
  const preferredJid = phoneJid ?? member.whatsapp_jid;
  if (!phoneJid && !lidJid) return member;
  db.transaction(() => {
    if (preferredJid) db.prepare('UPDATE members SET whatsapp_jid=?,updated_at=? WHERE id=?').run(preferredJid, now(), member.id);
    const register = db.prepare(`INSERT OR IGNORE INTO member_whatsapp_identities
      (member_id,jid,phone_number,source,verified_at) VALUES (?,?,?,?,?)`);
    for (const jid of [phoneJid, lidJid].filter(Boolean)) register.run(member.id, jid, member.phone_number, 'DISCOVERY', now());
  })();
  return db.prepare('SELECT id,phone_number,whatsapp_jid FROM members WHERE id=?').get(member.id);
}

function commandMenu() {
  return `*ESCALA - COMO USAR*

O bot responde de cinco formas:

1. Com atalho: */vagas*
2. Marcando o bot: *quero ver as vagas*
3. Respondendo uma mensagem dele naturalmente:
   *04; 05 noite*
4. Respondendo à mensagem de outro participante e marcando o bot.
   O pedido citado será executado para o autor original.
5. Marcando o bot e o militar que receberá a vaga:
   *@Escalante coloque @militar dia 12 à noite*
   *@Escalante marque @militar dia 12, 24 horas*
   Para dois: *@Escalante escalar @militar1 hoje dia e @militar2 noite*

Para identificar um extra escalado pelo coronel em azul:
   *@Escalante TC Edênio @militar dia 25*
   *@Escalante Ten Cel Edenio @militar dia 25 noite*
   *@Escalante escalado pelo TC Edênio @militar dia 25 dia*
   *@Escalante colocado pelo coronel Edênio @militar dia 25*
   *@Escalante por ordem do TC Edênio @militar dia 25 noite*
   *@Escalante marque @militar dia 25 noite (escalado pelo TC Edênio)*

Para retirar somente serviços extras:
   *@Escalante retirar @militar do dia 19, dia*
   *@Escalante excluir @militar do dia 19, 24h*
Aceita desmarcar, cancelar, retirar, tirar, excluir, remover ou apagar e tolera erro de uma letra nesses verbos.
Exemplo para si: desmarcar 12 horas noite do dia de amanhã.
Também aceita: retirar o serviço do dia 19, retirar meu serviço dia 19 ou retirar eu dia 19.
Sem outro militar informado, retira de quem enviou, inclusive ao responder a outra pessoa. Não precisa marcar seu próprio contato.
Também aceita lançar com nome escrito: lançar o Sgt Duarte dia 12, 24h.
Cancelar pelo código continua funcionando: /cancelar 125.
Quando informar apenas o dia, todos os extras desse militar no dia serão retirados.

Para ajustar somente serviços extras:
   *Trocar militar:* @Escalante troque @militar1 dia 17 noite por @militar2
   *Trocar horários:* @Escalante troque @militar1 dia 17 noite com @militar2 dia 20 dia
   *Trocar comigo:* @Escalante troque @militar dia 17 noite comigo dia 20 dia
   *Remanejar:* @Escalante remaneje @militar1 do dia 17 noite para dia 20 dia
Cada lado da troca deve informar somente um turno. O bot mostra o antes e o depois.
Também aceita: retirar Pedro Neto do dia 28, lançar só o Sgt Jansen.
Nessa frase, sem turno, troca os extras existentes de dia e noite nas mesmas colunas.
Nomes escritos devem corresponder a um único militar cadastrado. Se houver dúvida, use @.
Toda alteração confirma o mês por escrito. Outro mês informado vale só para aquele pedido.

Para registrar uma observação em um serviço existente:
   *@Escalante permuta @militar dia 28 (Sgt Pedro Neto)*
   *@Escalante atestado @militar dia 28*
   *@Escalante dispensado @militar dia 28*
O nome permanece na mesma posição, com a observação depois dele: *Sgt Jansen (Sgt Pedro Neto)*.
Sem turno, registra nos serviços existentes de dia e noite. Não cria marcações nem altera as horas.

Para justificar uma escala ordinária que já existe:
   *@Escalante @militar hoje dia (afastado)*
   *@Escalante @militar dia 17 noite (licença)*
   */justificar @militar hoje dia (afastado)*
   */justificar @militar dia 17 noite (licença)*
O texto entre parênteses aparece depois do nome. Se a escala ordinária não existir para o militar naquele horário, nada será criado.

Quando informar somente o dia, o sistema marca dia e noite (24 horas).

Exemplos de dias e turnos:
*20 dia* ou *20 D* — 07h às 19h.
*20 noite* ou *20 N* — 19h às 07h.
*20 24h* — dia e noite.
*20 e 21 noite* — as duas noites.
*20 dia; 21 noite* — um turno diferente em cada dia.
Também aceita vírgula: *dia 20, dia*.
*12h* sozinho não define o turno: informe dia ou noite.
Também entende a data atual: *12h dia hoje* ou *hoje à noite*.
Para escolher o mês: */marcar dia 20 noite no mês que vem*, *dia 20 em novembro* ou *dia 20 noite no mês 11*.
Sem mês, usa a seleção do WhatsApp. Um mês na marcação vale somente para aquele pedido.

Outros atalhos:
*/desfazer* ou *@Escalante última forma* - desfaz sua última alteração neste grupo
Consultas não contam como alteração. Se os mesmos dados já mudaram, o bot bloqueia a reversão.
*/status* - consulta seu cadastro
*/minhas* - suas marcações
*/banco-de-horas* ou */horas* - resumo das horas extras do efetivo visível
*/horas @militar* - horas e horários confirmados de um militar
*@Escalante mostrar banco de horas @militar1 @militar2* - resumo de quem foi marcado
*/horas próximo mês* - consulta outro mês já gerado
*/cronograma* - mostra a ordem e o horário limite de cada militar
*@Escalante iniciar cronograma dia 25/09/2026 2ª coluna* - programa a fila (administrador configurado no painel WhatsApp)
*/iniciar marcação*, */começar marcação* ou */marcação* - chama pela fila do cronograma salvo, preservando datas e horários (administrador configurado no painel)
*/parar cronograma* - encerra a fila e deixa a marcação livre (administrador configurado no painel WhatsApp)
*/escala* - recebe a escala em PDF
*/meses* - mostra os meses gerados e qual está ativo
*/escala 10/2026* - envia o PDF desse mês sem mudar a seleção
*/escala próximo mês*, */escala este mês*, */escala novembro* ou */escala 11* - consultam um mês já gerado
*/escala zap próximo mês* ou */escala zap este mês* - troca o mês selecionado (administrador configurado no painel)
*/minhas mês 11* e */vagas novembro* - consultam o mês informado
"Próximo mês" segue a data atual; mês sem ano usa o ano selecionado. Na virada do mês, uma seleção antiga avança automaticamente.
*/gerar-proximo-mes* - mostra o aviso antes de gerar (administrador configurado no painel WhatsApp)
Responda *SIM* à pergunta do bot para gerar e publicar o PDF, ou *NÃO* para cancelar.
*/cancelar 125* - cancela uma marcação
*/passo a vez* - não marca nesta rodada

Comandos para administradores do grupo:
*@Escalante coloque @militar de férias* - altera para férias
*@Escalante deixar @militar ativo* - tira de férias e volta para ativo
*@Escalante voltar @militar das férias* - também volta para ativo
Férias retiram somente os ordinários; os extras são mantidos e continuam liberados.
Também aceita *licença*, *afastado* e *desativado*.

Colunas: somente administradores selecionados no painel → WhatsApp → Administradores da escala no WhatsApp.
*@Escalante abrir 3ª coluna* - abre no mês inteiro
*@Escalante abrir quinta coluna dias 17 e 18* - abre a 5ª nessas datas
*@Escalante abrir terceira coluna dia 5 do mês que vem* - altera o próximo mês
*/abrir 3 coluna mês 11* - abre no mês informado, sem trocar a seleção
*@Escalante abrir 4ª coluna exceto dias 17 e 18* - abre nos demais dias
*@Escalante fechar 5ª coluna dia 17* - fecha se a posição estiver vazia
*@Escalante fechar quarta coluna mês que vem menos dias 17 e 18* - fecha nos demais dias desse mês
Se houver marcações, o bot não fecha e pede uma confirmação terminada em *EXCLUA*.

Envie */comandos* ou apenas *comandos* para ver esta lista.`;
}

const commandMonthNames = ['JANEIRO', 'FEVEREIRO', 'MARCO', 'ABRIL', 'MAIO', 'JUNHO', 'JULHO', 'AGOSTO', 'SETEMBRO', 'OUTUBRO', 'NOVEMBRO', 'DEZEMBRO'];

function resolveRequestedMonth(text, selectorOnly = false) {
  const selected = activeCompetency();
  const request = parseRequestedMonth(text, { defaultYear: selected?.year ?? dayjs().year(), selectorOnly });
  if (request.error || !request.requested) return request;
  const competency = db.prepare('SELECT * FROM competencies WHERE year=? AND month=? AND generated_at IS NOT NULL')
    .get(request.year, request.month);
  if (!competency) return { error: `A escala de ${String(request.month).padStart(2, '0')}/${request.year} ainda não foi gerada. Nenhuma alteração foi feita. Consulte */meses*.` };
  return { ...request, competency, selectedCompetencyId: selected?.id };
}

function generatedCompetenciesMessage() {
  const active = activeCompetency();
  const items = db.prepare('SELECT id,name FROM competencies WHERE generated_at IS NOT NULL ORDER BY year DESC,month DESC LIMIT 18').all();
  if (!items.length) return 'Nenhum mês foi gerado ainda.';
  return `*MESES GERADOS*\n\n${items.map((item) => `${item.id === active?.id ? '✅' : '•'} ${item.name}${item.id === active?.id ? ' — ativa no /escala' : ''}`).join('\n')}\n\nPara consultar o PDF: */escala 10/2026*\nPara trocar o mês selecionado: */escala zap 10/2026*`;
}

function queryCompetencyFromGroup(selector) {
  const request = resolveRequestedMonth(selector, true);
  if (request.error) return request.error;
  if (!request.requested) return 'Informe o mês desejado. Exemplo: */escala próximo mês* ou */escala novembro*.';
  return commandMonthContext.run(request, () => schedulePdfMessage());
}

async function activateCompetencyFromGroup(selector, member) {
  const request = resolveRequestedMonth(selector, true);
  if (request.error) return request.error;
  const competency = request.competency;
  if (!competency) return 'Informe o mês que deve ficar selecionado. Exemplo: */escala zap próximo mês*.';
  setActiveWhatsAppCompetency(competency.id, null);
  audit({ action: 'BOT_ACTIVE_COMPETENCY_CHANGE', entityType: 'COMPETENCY', entityId: competency.id, after: competency, reason: `Alterada pelo grupo por ${member.rank} ${member.operational_name}` });
  const pdf = await schedulePdfMessage();
  return {
    type: 'TEXT',
    text: `*MÊS DA ESCALA ALTERADO*\n\nAgora o comando */escala* enviará *${competency.name}*.`,
    mentions: [],
    pdf: pdf?.type === 'PDF' ? pdf : null
  };
}

let monthGenerationRunning = false;
async function generateNextMonthFromGroup(expectedTarget, expectedAction, groupJid) {
  const { sendMonthlyOpening } = await import('./automation.js');
  if (monthGenerationRunning) return 'Já existe uma geração em andamento. Aguarde o PDF antes de fazer outro pedido.';
  const target = nextMonthGenerationTarget();
  if (target.format('YYYY-MM') !== expectedTarget) return 'O próximo mês mudou. Peça para gerar novamente.';
  const preview = previewMonthGeneration({ year: target.year(), month: target.month() + 1 });
  if (preview.action !== expectedAction) return 'A escala mudou desde a pergunta. Peça para gerar novamente.';
  monthGenerationRunning = true;
  let result;
  try { result = await sendMonthlyOpening({ force: true, advance: true, groupJid, confirmOrdinaryReset: expectedAction === 'REGENERATE' }); }
  finally { monthGenerationRunning = false; }
  if (!result.sent) return result.reason || 'Não foi possível gerar o próximo mês.';
  const generation = result.generation;
  return `Escala de *${result.competency.name}* ${generation.action === 'REGENERATE' ? 'regerada' : 'gerada'}. PDF enviado.`
    + (generation.conflictDays.length ? ` ${generation.conflictDays.length} conflito(s) para revisão no painel.` : '');
}

function nextMonthGenerationTarget() {
  return dayjs().startOf('month').add(1, 'month');
}

const monthGenerationKey = (groupJid, memberId) => `bot_pending_month_generation:${groupJid}:${memberId}`;

async function handleMonthGenerationAnswer(socket, message, body, originalIdentity) {
  const answer = withoutBotMention(body).trim().replace(/^\/+/, '').toUpperCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').replace(/[!?.]+$/g, '').trim();
  const yes = ['SIM', 'PODE GERAR', 'SIM PODE GERAR', 'PODE SIM', 'CONFIRMAR-GERAR-PROXIMO-MES'].includes(answer);
  if (!yes && !['NAO', 'CANCELAR', 'NAO GERAR'].includes(answer)) return { handled: false };
  const identity = originalIdentity.member ? originalIdentity : await resolveMemberIdentityWithMapping(socket, message.key);
  if (!identity.member) return { handled: false };
  const key = monthGenerationKey(message.key.remoteJid, identity.member.id);
  let pending;
  try { pending = JSON.parse(readSetting(key) || 'null'); } catch { return { handled: false }; }
  if (!pending) return { handled: false };
  const context = messageContextInfo(message);
  // An answer to another message must not confirm this request.
  if (context?.stanzaId && context.stanzaId !== pending.promptId) return { handled: false };
  const processed = db.prepare('INSERT OR IGNORE INTO processed_messages (message_id,sender_jid,received_at,processed_at) VALUES (?,?,?,?)')
    .run(message.key.id, identity.senderJid, now(), now());
  if (!processed.changes) return { handled: true };
  db.prepare('INSERT OR IGNORE INTO whatsapp_messages (message_id,remote_jid,sender_jid,direction,body,created_at) VALUES (?,?,?,?,?,?)')
    .run(message.key.id, message.key.remoteJid, identity.senderJid, 'INBOUND', body.slice(0, 2000), now());
  // Consume before any asynchronous generation: repeats cannot advance another month.
  writeSetting(key, '', null);
  if (!isConfiguredAdministrator(identity.member)) return { handled: true, text: 'Somente administradores configurados no painel WhatsApp podem gerar a escala.' };
  if (!Number.isFinite(pending.expiresAt) || Date.now() > pending.expiresAt) return { handled: true, text: 'Essa pergunta expirou. Peça para gerar a escala novamente.' };
  if (!yes) return { handled: true, text: 'Geração cancelada. Nenhuma escala foi alterada.' };
  try { return { handled: true, text: await recordWhatsAppCommand({ groupJid: message.key.remoteJid,
    actorMemberId: identity.member.id, messageId: message.key.id,
    commandText: `${pending.action === 'REGENERATE' ? 'Regerar' : 'Gerar'} escala ${pending.target}`, permission: 'PANEL_ADMIN' },
    () => generateNextMonthFromGroup(pending.target, pending.action, message.key.remoteJid)) }; }
  catch (error) {
    if (error.status) return { handled: true, text: error.message };
    console.error('Falha ao gerar/publicar o próximo mês:', error);
    return { handled: true, text: 'Não consegui concluir a geração ou o envio do PDF. Confira /meses e /escala antes de pedir outra geração.' };
  }
}

function nextMonthGenerationWarning(memberId) {
  const target = nextMonthGenerationTarget();
  const monthName = commandMonthNames[target.month()];
  const preview = previewMonthGeneration({ year: target.year(), month: target.month() + 1 });
  if (!preview.canGenerate) return 'Essa escala possui ordinários fechados ou homologados. Revise-os no painel antes de regerar.';
  return { type: 'TEXT', text: preview.action === 'REGENERATE'
    ? `A escala de *${monthName} de ${target.year()}* já existe. Regerar os ordinários e enviar o PDF? Extras mantidos.\n*SIM* ou *NÃO*.`
    : `Posso gerar a escala de *${monthName} de ${target.year()}* e enviar o PDF?\n*SIM* ou *NÃO*.`,
    monthGenerationRequest: { memberId, target: target.format('YYYY-MM'), action: preview.action } };
}

const normalizeRosterLabel = (value) => normalizeMentionLabel(value).replace(/[^A-Z0-9]+/g, ' ').trim();

async function saveAndStartMarkingSchedulePlan(plan, requestedBy) {
  if (plan.error) return plan.error;
  const competency = db.prepare(`SELECT * FROM competencies
    WHERE year=? AND month=? AND generated_at IS NOT NULL`).get(plan.year, plan.month);
  if (!competency) return `A escala de ${String(plan.month).padStart(2, '0')}/${plan.year} ainda não foi gerada.`;
  if (plan.column > 2) {
    const opened = db.prepare(`SELECT 1 FROM service_slots
      WHERE competency_id=? AND current_capacity>=? LIMIT 1`).get(competency.id, plan.column);
    if (!opened) return `A ${plan.column}ª coluna ainda não está aberta. Abra a coluna antes de iniciar este cronograma.`;
  }
  const members = db.prepare(`SELECT id,rank,operational_name,seniority_position,active,operational_status,authorization_status
    FROM members WHERE seniority_position IS NOT NULL
    ORDER BY seniority_position`).all();
  const memberByLabel = new Map();
  for (const member of members) {
    const label = normalizeRosterLabel(`${member.rank} ${member.operational_name}`);
    if (memberByLabel.has(label)) return `Existem militares com nomes iguais na Antiguidade: ${member.rank} ${member.operational_name}.`;
    memberByLabel.set(label, member);
  }
  const scheduled = [];
  const displayedSchedule = [];
  const usedMembers = new Set();
  const skippedMembers = [];
  for (const entry of plan.entries) {
    const member = memberByLabel.get(normalizeRosterLabel(entry.name));
    if (!member) return `Não encontrei *${entry.name}* na Antiguidade exatamente como informado.`;
    if (usedMembers.has(member.id)) return `O militar *${member.rank} ${member.operational_name}* aparece mais de uma vez no cronograma.`;
    usedMembers.add(member.id);
    displayedSchedule.push({ member, deadlineAt: entry.deadlineAt });
    if (member.active !== 1 || !['ACTIVE', 'VACATION', 'LEAVE'].includes(member.operational_status) || member.authorization_status !== 'AUTHORIZED') {
      skippedMembers.push(member);
      continue;
    }
    const previous = scheduled.at(-1);
    if (previous && member.seniority_position <= previous.member.seniority_position) {
      return `A ordem está diferente da Antiguidade. O militar *${member.rank} ${member.operational_name}* precisa respeitar a ordem dos nomes enviados.`;
    }
    scheduled.push({ member, deadlineAt: entry.deadlineAt });
  }
  if (!scheduled.length) return 'O cronograma não possui nenhum militar ativo e autorizado para iniciar a fila.';
  for (let index = 0; index < scheduled.length; index += 1) {
    const deadline = new Date(scheduled[index].deadlineAt);
    if (deadline <= new Date()) return `O horário de *${scheduled[index].member.rank} ${scheduled[index].member.operational_name}* já passou.`;
    if (index && deadline <= new Date(scheduled[index - 1].deadlineAt)) {
      return `O horário de *${scheduled[index].member.rank} ${scheduled[index].member.operational_name}* precisa ser posterior ao militar anterior.`;
    }
  }
  const administrator = db.prepare(`SELECT id FROM users WHERE role='ADMIN' AND active=1 ORDER BY id LIMIT 1`).get();
  if (!administrator) return 'Administrador do sistema não encontrado.';
  const stamp = now();
  db.transaction(() => {
    db.prepare(`DELETE FROM marking_deadlines WHERE member_id IN (
      SELECT id FROM members WHERE seniority_position IS NOT NULL
    )`).run();
    const save = db.prepare(`INSERT INTO marking_deadlines (member_id,deadline_at,updated_by,updated_at)
      VALUES (?,?,?,?) ON CONFLICT(member_id) DO UPDATE SET
      deadline_at=excluded.deadline_at,updated_by=excluded.updated_by,updated_at=excluded.updated_at`);
    for (const item of displayedSchedule) save.run(item.member.id, item.deadlineAt, administrator.id, stamp);
  })();
  audit({ userId: administrator.id, action: 'WHATSAPP_IMPORT_MARKING_SCHEDULE', entityType: 'COMPETENCY', entityId: competency.id,
    after: {
      column: plan.column,
      deadlines: displayedSchedule.map((item) => ({ memberId: item.member.id, deadlineAt: item.deadlineAt })),
      queueMemberIds: scheduled.map((item) => item.member.id),
      skippedMemberIds: skippedMembers.map((item) => item.id)
    },
    reason: `Cronograma enviado no grupo por ${requestedBy.rank} ${requestedBy.operational_name}` });
  const { startColumnMarkingRound } = await import('./automation.js');
  const startsAt = dayjs(scheduled[0].deadlineAt).startOf('day').hour(markingRoundStartHour).minute(0).second(0).millisecond(0);
  const result = await startColumnMarkingRound({ competencyId: competency.id, column: plan.column,
    userId: administrator.id, reason: `WHATSAPP_IMPORTED_SCHEDULE_BY_${requestedBy.id}`, rebaseDeadlines: false,
    startsAt: startsAt.toISOString() });
  if (!result.started) return `Horários do cronograma salvos, mas a fila não foi iniciada: ${result.reason}`;
  if (result.scheduled) {
    return `*CRONOGRAMA PROGRAMADO*\n${competency.name} — ${plan.column}ª coluna.\nInício: ${startsAt.format('DD/MM/YYYY [às] HH:mm')}.`;
  }
  return `*CRONOGRAMA INICIADO*\n${competency.name} — ${plan.column}ª coluna.`;
}

async function executeCommand(member, rawBody, { explicitSlash = false, targetMember = null, replacementMember = null, requiresTarget = false, groupAdministrator = false, panelAdministrator = false, actorMemberId = null, groupJid = null } = {}) {
  if (isUndoCommand(rawBody)) {
    const undone = undoLastWhatsAppCommand({ groupJid, actorMemberId, panelAdministrator, groupAdministrator });
    const competency = undone.competencyIds?.length === 1
      ? db.prepare('SELECT * FROM competencies WHERE id=? AND generated_at IS NOT NULL').get(undone.competencyIds[0]) : null;
    const months = undone.competencyNames ?? (undone.competencyIds ?? []).map((id) => db.prepare('SELECT name FROM competencies WHERE id=?').get(id)?.name).filter(Boolean);
    if (months.length) undone.text += `\n\n*Mês alterado: ${months.join('; ')}*`;
    if (competency) {
      try {
        const pdf = await commandMonthContext.run({ competency }, () => schedulePdfMessage());
        if (pdf?.type === 'PDF') return { type: 'TEXT', text: undone.text, pdf };
      } catch (error) {
        console.error('Alteração desfeita, mas não foi possível preparar o PDF:', error.message);
        return `${undone.text}\nO PDF não ficou disponível agora. Consulte /escala ${String(competency.month).padStart(2, '0')}/${competency.year}.`;
      }
    }
    return undone.text;
  }
  if (requiresTarget && !targetMember) return 'Não identifiquei o militar marcado. Nenhuma marcação foi feita.';
  const commandBody = rawBody.trim().replace(/^\/+/, '').trim();
  if (parseHoursRequest(commandBody)) return 'Envie */horas* para consultar todos ou */horas @militar* para consultar um militar.';
  const colonelRequest = parseColonelMarking(commandBody);
  const decoratedRequest = extractDisplayPrefix(colonelRequest?.text ?? commandBody);
  if (decoratedRequest.error) return decoratedRequest.error;
  const normalized = normalizeMentionLabel(decoratedRequest.text);
  const [command, argument] = normalized.split(/\s+/, 2);
  if (['MENU', 'AJUDA', 'COMANDOS'].includes(command)) return commandMenu();
  if (command === 'MESES') return generatedCompetenciesMessage();
  const markingSchedulePlan = parseMarkingSchedulePlan(rawBody);
  if (markingSchedulePlan) {
    if (!panelAdministrator) return 'Somente administradores configurados no painel WhatsApp podem preencher horários e iniciar a fila pelo cronograma.';
    return saveAndStartMarkingSchedulePlan(markingSchedulePlan, member);
  }
  const competencySwitch = normalized.match(/^(?:ESCALA\s+(?:ZAP|WHATSAPP)|(?:USAR|ATIVAR|SELECIONAR)[-\s]+(?:A\s+)?ESCALA|(?:MUDAR|TROCAR|PASSAR)\s+(?:(?:A\s+)?ESCALA\s+)?PARA)\s+(.+)$/);
  if (competencySwitch && !targetMember) {
    if (!panelAdministrator) return 'Somente administradores configurados no painel WhatsApp podem trocar o mês selecionado.';
    return activateCompetencyFromGroup(competencySwitch[1], member);
  }
  const pdfMonthQuery = normalized.match(/^(?:ESCALA|MES)\s+(.+)$/);
  if (pdfMonthQuery && !targetMember && !colonelRequest) return queryCompetencyFromGroup(pdfMonthQuery[1]);
  const cancellationCode = normalized.match(/^CANCEL(?:AR|A|E)?\s+#?(\d+)\s*[.!]?$/);
  if (cancellationCode) return cancelMemberAssignment(member, cancellationCode[1]);
  const parseSelection = parseActiveMarkingRequest;
  const columnRequest = parseColumnCommand(commandBody);
  if (columnRequest) {
    if (!panelAdministrator) return 'Somente administradores configurados no painel WhatsApp podem abrir ou fechar colunas.';
    const request = resolveRequestedMonth(commandBody);
    if (request.error) return request.error;
    if (request.requested) return commandMonthContext.run(request, () => applyColumnCommand(parseColumnCommand(request.text), member));
    return applyColumnCommand(columnRequest, member);
  }
  const memberStatusRequest = parseMemberStatusCommand(commandBody);
  if (memberStatusRequest) {
    if (!groupAdministrator) return 'Somente administradores do grupo podem alterar a situação de um militar.';
    if (!targetMember || !requiresTarget) return 'Marque um militar. Exemplo: *@Escalante coloque @militar de férias*.';
    return changeMemberOperationalStatus(targetMember, memberStatusRequest.status, member, groupJid);
  }
  if (!commandMonthContext.getStore() && !parseMarkingScheduleCommand(commandBody)
    && !/^(?:GERAR|CONFIRMAR|STATUS|PASSO|PASSAR)\b|^CANCELAR\s+#?\d+\b|^CRIAR\s+(?:(?:A|O)\s+)?(?:LISTA|ESCALA)\b/.test(normalized)) {
    const request = resolveRequestedMonth(commandBody);
    if (request.error) return request.error;
    if (request.requested) return commandMonthContext.run(request, () => executeCommand(member, request.text, {
      explicitSlash, targetMember, replacementMember, requiresTarget, groupAdministrator, panelAdministrator, actorMemberId, groupJid
    }));
  }
  if (colonelRequest) {
    if (decoratedRequest.displayPrefix) return 'Informe apenas a indicação do coronel nesta marcação.';
    const markingVerb = normalized.match(delegatedMarkingPattern);
    const target = writtenServiceTarget(markingVerb?.index === 0 && !/^ESCALA\b/.test(normalized)
      ? normalized : 'MARCAR ' + normalized.replace(/^ESCALA\b/, ''), targetMember, member);
    if (target.error) return target.error;
    const parsed = parseSelection(decoratedRequest.text);
    if (parsed.error) return parsed.error;
    if (!parsed.choices.length) return 'Informe o dia e o turno. Exemplo: *@Escalante escalado pelo TC Edênio @militar dia 25 noite*.';
    const result = await assignNaturalChoices(target.member, parsed.choices, { displayPrefix: colonelRequest.displayPrefix });
    const heading = `*${target.member.rank} ${target.member.operational_name}${edenioAssignmentSuffix}*`;
    return result?.type === 'TEXT' ? { ...result, text: `${heading}\n\n${result.text}` } : `${heading}\n\n${result}`;
  }
  if (isCompoundReplacement(normalized)) {
    const tail = normalized.match(replacementTailPattern);
    const sourceText = normalized.slice(0, tail.index).replace(/[,;]\s*$/, '').trim();
    const source = writtenServiceTarget(sourceText, targetMember, member);
    if (source.error) return source.error;
    const destination = replacementMember ?? memberByWrittenName(tail[1]);
    if (!destination) return 'Não identifiquei um único militar para assumir o serviço. Marque os dois contatos ou use os nomes cadastrados completos. Nenhuma alteração foi feita.';
    const parsed = parseSelection(removeDelegatedRemovalAction(sourceText));
    if (parsed.error) return parsed.error;
    if (!parsed.choices.length) return 'Informe o dia da troca. Nenhuma alteração foi feita.';
    return replaceExtraChoices(member, source.member, destination, parsed.choices);
  }
  const isPermutaNote = ['PERMUTA', 'PERMUTAR', 'PERMUTE'].includes(command);
  const isCertificateNote = command === 'ATESTADO';
  const isDismissalNote = ['DISPENSA', 'DISPENSAR', 'DISPENSE', 'DISPENSADO', 'DISPENSADA'].includes(command);
  if (isPermutaNote || isCertificateNote || isDismissalNote) {
    const annotatedMember = targetMember ?? (!requiresTarget ? member : null);
    if (!annotatedMember) return 'Marque o militar cujo serviço receberá a observação. Nenhuma alteração foi feita.';
    if (isPermutaNote && !decoratedRequest.displayPrefix) {
      return 'Para registrar permuta, escreva o outro militar entre parênteses: *@Escalante permuta @militar dia 28 (Sgt Pedro Neto)*. Para trocar os serviços, use *troque*.';
    }
    const selection = decoratedRequest.text.replace(/^\s*\S+/, ' ');
    // "Permuta @militar dia 28 dia deste mês por (Sgt Jomar)": the
    // optional connector belongs to the annotation, never to the day/shift.
    const parsed = parseSelection(isPermutaNote ? selection.replace(/\bPOR\s*$/i, ' ') : selection);
    if (parsed.error) return parsed.error;
    if (!parsed.choices.length) return 'Informe o dia e, se desejar, o turno do serviço existente. Nenhuma alteração foi feita.';
    const label = isPermutaNote ? decoratedRequest.displayPrefix : isCertificateNote ? 'ATESTADO' : 'DISPENSADO';
    return justifyOrdinaryAssignments(annotatedMember, parsed.choices, label, member, {
      ordinaryOnly: false,
      registeredHeading: isPermutaNote ? 'PERMUTA REGISTRADA' : isCertificateNote ? 'ATESTADO REGISTRADO' : 'DISPENSA REGISTRADA',
      notRegisteredHeading: isPermutaNote ? 'PERMUTA NÃO REGISTRADA' : isCertificateNote ? 'ATESTADO NÃO REGISTRADO' : 'DISPENSA NÃO REGISTRADA'
    });
  }
  if (['JUSTIFICAR', 'JUSTIFICA', 'JUSTIFIQUE'].includes(command)) {
    const justifiedMember = targetMember ?? (!requiresTarget ? member : null);
    if (!justifiedMember) return 'Marque o militar cuja escala será justificada. Exemplo: */justificar @militar hoje dia (afastado)*.';
    if (!decoratedRequest.displayPrefix) return 'Escreva a justificativa entre parênteses. Exemplo: */justificar @militar hoje dia (afastado)*.';
    const selection = decoratedRequest.text.replace(/^\s*JUSTIFI(?:CAR|CA|QUE)\b/i, ' ');
    const parsed = parseSelection(selection);
    if (parsed.error) return parsed.error;
    if (!parsed.choices.length) return 'Informe o dia e, se desejar, o turno da escala ordinária que será justificada.';
    return justifyOrdinaryAssignments(justifiedMember, parsed.choices, decoratedRequest.displayPrefix, member);
  }
  if (decoratedRequest.displayPrefix) {
    const isBareOrdinaryJustification = targetMember && requiresTarget
      && !isDelegatedMarkingText(normalized)
      && !isDelegatedRemovalText(normalized)
      && !isAssignmentChangeText(normalized);
    if (isBareOrdinaryJustification) {
      const parsed = parseSelection(decoratedRequest.text);
      if (parsed.error) return parsed.error;
      if (!parsed.choices.length) return 'Informe o dia e, se desejar, o turno da escala ordinária que será justificada.';
      return justifyOrdinaryAssignments(targetMember, parsed.choices, decoratedRequest.displayPrefix, member);
    }
    return 'Uma justificativa não cria marcação. Use */justificar @militar dia e turno (motivo)* para alterar uma escala ordinária já existente. Nada foi criado.';
  }
  const delegatedRemoval = isDelegatedRemovalText(normalized);
  if (delegatedRemoval) {
    const target = writtenServiceTarget(normalized, targetMember, member);
    if (target.error) return target.error;
    const selection = removeDelegatedRemovalAction(normalized);
    const parsed = parseSelection(selection);
    if (parsed.error) return parsed.error;
    if (!parsed.choices.length) return `Informe o dia e, se desejar, o turno que será retirado de *${(targetMember ?? member).rank} ${(targetMember ?? member).operational_name}*. Exemplo: *retirar @militar do dia 19, noite*.`;
    return removeExtraNaturalChoices(target.member, parsed.choices, member);
  }
  const delegatedAction = isDelegatedMarkingText(normalized);
  if (delegatedAction && !targetMember) {
    const target = writtenServiceTarget(normalized, null, member);
    if (target.error) return target.error;
    if (target.member.id !== member.id) targetMember = target.member;
  }
  const delegatedSelection = parseSelection(decoratedRequest.text);
  if (targetMember && (delegatedAction || (requiresTarget && (delegatedSelection.choices.length > 0 || delegatedSelection.error)))) {
    if (delegatedSelection.error) return delegatedSelection.error;
    const choices = delegatedSelection.choices;
    if (!choices.length) return `Informe o dia e o turno de *${targetMember.rank} ${targetMember.operational_name}*. Exemplo: *coloque @militar dia 12 à noite* ou *dia 12, 24 horas*.`;
    const result = await assignNaturalChoices(targetMember, choices, { displayPrefix: decoratedRequest.displayPrefix });
    const heading = `*MARCAÇÃO PARA ${targetMember.rank.toUpperCase()} ${targetMember.operational_name.toUpperCase()}*`;
    return result?.type === 'TEXT'
      ? { ...result, text: `${heading}\n\n${result.text}` }
      : `${heading}\n\n${result}`;
  }
  if (command === 'CONFIRMAR-GERAR-PROXIMO-MES') {
    if (!panelAdministrator) return 'Somente administradores configurados no painel WhatsApp podem gerar a escala.';
    return 'Peça *@Escalante gerar próximo mês* e responda *SIM* à pergunta do bot.';
  }
  if (command === 'GERAR-PROXIMO-MES' || /^(?:GERAR|CRIAR)\s+(?:(?:A|O)\s+)?(?:(?:LISTA|ESCALA)\s+(?:DO\s+)?)?PROXIMO\s+MES$/.test(normalized)) {
    if (!panelAdministrator) return 'Somente administradores configurados no painel WhatsApp podem gerar a escala.';
    return nextMonthGenerationWarning(actorMemberId ?? member.id);
  }
  if (command === 'STATUS' || /\bMEU STATUS\b/.test(normalized)) return `*${member.rank} ${member.operational_name}*\nSituação: ${operationalLabel[member.operational_status] ?? member.operational_status}\nAutorização: ${authorizationLabel[member.authorization_status] ?? member.authorization_status}`;
  const markingScheduleRequest = parseMarkingScheduleCommand(normalized);
  if (markingScheduleRequest?.action === 'START_SAVED') {
    if (!panelAdministrator) return 'Somente administradores configurados no painel WhatsApp podem iniciar a marcação pelo cronograma.';
    const request = markingScheduleRequest.monthSelector ? resolveRequestedMonth(markingScheduleRequest.monthSelector, true) : null;
    if (request?.error) return request.error;
    if (request && (!request.requested || request.text.replace(/[.!?,]/g, '').trim())) return 'Informe um mês válido. Exemplo: */iniciar marcação dezembro*, */iniciar marcação mês 12* ou */iniciar marcação próximo mês*. Nenhuma alteração foi feita.';
    const competency = request?.competency || activeCompetency();
    if (!competency) return 'Não há mês ativo para iniciar a marcação.';
    const { startColumnMarkingRound } = await import('./automation.js');
    const result = await startColumnMarkingRound({ competencyId: competency.id,
      column: Number(readSetting('bot_active_marking_column') || 2), useSavedSchedule: true,
      reason: `WHATSAPP_SAVED_SCHEDULE_START_BY_${member.id}` });
    if (!result.started) return `Não foi possível iniciar a marcação: ${result.reason}\n*Mês: ${competency.name}*`;
    return `*${result.scheduled ? 'MARCAÇÃO PROGRAMADA' : 'MARCAÇÃO INICIADA'}*\n*Mês: ${competency.name}*\n${result.column}ª coluna.\nDatas e horários mantidos conforme o cronograma. O mês ficou selecionado no WhatsApp.${!result.scheduleSent ? '\nNão foi possível enviar o cronograma agora; consulte /cronograma.' : ''}${result.scheduled ? `\nInício: ${dayjs(result.startsAt).format('DD/MM/YYYY [às] HH:mm')}.` : '\nA fila começou pelo primeiro militar com prazo ainda aberto.'}`;
  }
  if (markingScheduleRequest?.action === 'STOP') {
    if (!panelAdministrator) return 'Somente administradores configurados no painel WhatsApp podem encerrar a fila do cronograma.';
    const stamp = now();
    const activeTurns = db.prepare('SELECT COUNT(*) total FROM marking_turns WHERE active=1').get().total;
    const scheduledStart = readSetting('bot_marking_round_starts_at');
    db.transaction(() => {
      db.prepare('UPDATE marking_turns SET active=0,closed_at=? WHERE active=1').run(stamp);
      writeSetting('bot_marking_round_starts_at', '', null);
      writeSetting('automation_last_marking_reminder_at', '', null);
    })();
    audit({ memberId: member.id, action: 'BOT_MARKING_ROUND_STOP', entityType: 'MARKING_ROUND',
      entityId: activeCompetency()?.id ?? '', before: { activeTurns, scheduledStart },
      after: { activeTurns: 0, scheduledStart: '' }, reason: 'Fila encerrada pelo administrador no WhatsApp' });
    if (!activeTurns && !scheduledStart) return '*MARCAÇÃO LIVRE*\n\nNão havia cronograma em andamento. A marcação já está livre.';
    return '*CRONOGRAMA ENCERRADO*\n\nA fila foi encerrada. A marcação agora está livre para os militares autorizados, inclusive quem está de férias ou licença.';
  }
  if (markingScheduleRequest?.action === 'START') {
    if (!panelAdministrator) return 'Somente administradores configurados no painel WhatsApp podem iniciar ou reiniciar a fila do cronograma.';
    const competency = activeCompetency();
    if (!competency) return 'Não há mês ativo para iniciar o cronograma.';
    const details = parseMarkingScheduleStartDetails(commandBody, competency);
    if (details.error) return details.error;
    if (details.column > 2) {
      const opened = db.prepare(`SELECT 1 FROM service_slots WHERE competency_id=? AND current_capacity>=? LIMIT 1`)
        .get(competency.id, details.column);
      if (!opened) return `A ${details.column}ª coluna ainda não está aberta.`;
    }
    const administrator = db.prepare(`SELECT id FROM users WHERE role='ADMIN' AND active=1 ORDER BY id LIMIT 1`).get();
    if (!administrator) return 'Administrador do sistema não encontrado.';
    const { startColumnMarkingRound } = await import('./automation.js');
    const result = await startColumnMarkingRound({
      competencyId: competency.id,
      column: details.column,
      userId: administrator.id,
      reason: `WHATSAPP_SCHEDULE_START_BY_${member.id}`,
      startsAt: details.startsAt.toISOString(),
      deadlineDate: details.date
    });
    if (!result.started) return `Não foi possível iniciar o cronograma: ${result.reason}`;
    return result.scheduled
      ? `*CRONOGRAMA PROGRAMADO*\n${competency.name} — ${details.column}ª coluna.\nInício: ${details.startsAt.format('DD/MM/YYYY [às] HH:mm')}.`
      : `*CRONOGRAMA INICIADO*\n${competency.name} — ${details.column}ª coluna.`;
  }
  if (markingScheduleRequest?.action === 'SHOW') {
    return await buildMarkingSchedule() ?? 'Não há cronograma completo cadastrado na Antiguidade.';
  }
  if (command === 'VAGAS' || /\b(?:VER|MOSTRAR|MOSTRA|QUERO VER)\s+(?:AS\s+)?VAGAS\b/.test(normalized)) return vacanciesWithPdf(member);
  if (command === 'MINHAS' || /\bMINHAS\s+(?:MARCACOES|ESCALAS)\b/.test(normalized)) return memberAssignmentsMessage(member);
  if (command === 'ESCALA' || /\b(?:MANDA|MANDAR|ENVIA|ENVIAR)\s+(?:A\s+)?ESCALA\b/.test(normalized)) return schedulePdfMessage();
  if (normalized.includes('PASSO A VEZ') || normalized.includes('PASSAR A VEZ')) return registerPass(member);
  const cancellation = normalized.match(/\bCANCELAR?\s+#?(\d+)\b/);
  if (cancellation) return cancelMemberAssignment(member, cancellation[1]);
  if (command === 'MARCAR') {
    const selection = decoratedRequest.text.slice('MARCAR'.length).trim();
    const parsed = parseSelection(selection);
    if (parsed.error) return parsed.error;
    const choices = parsed.choices;
    if (choices.length) return assignNaturalChoices(member, choices, { displayPrefix: decoratedRequest.displayPrefix });
    const result = assignMemberToSlot(member, selection);
    if (result.error) return result.error;
    const label = bookingDayLabel(dayjs(result.slot.service_date).date(), result.slot.period);
    const confirmation = `${label} — confirmado.\nHoras no mês: ${hourSummary(result.markedHours, result.hourLimit)}\nProtocolo: ${result.protocol}`;
    return resultWithNextTurn(member, confirmation);
  }
  if (delegatedSelection.error) return delegatedSelection.error;
  const choices = delegatedSelection.choices;
  if (choices.length) return assignNaturalChoices(member, choices, { displayPrefix: decoratedRequest.displayPrefix });
  if (command === 'CANCELAR') return cancelMemberAssignment(member, argument);
  return explicitSlash ? 'Comando não reconhecido. Envie /menu para ver os comandos disponíveis.' : null;
}

export function activeCompetency() {
  const requested = commandMonthContext.getStore()?.competency;
  if (requested) return requested;
  const currentIndex = dayjs().year() * 12 + dayjs().month() + 1;
  const configuredId = Number(readSetting('bot_active_competency_id'));
  let configured = null;
  if (Number.isInteger(configuredId) && configuredId > 0) {
    configured = db.prepare('SELECT * FROM competencies WHERE id=? AND generated_at IS NOT NULL').get(configuredId) ?? null;
    const configuredIndex = configured ? configured.year * 12 + configured.month : 0;
    if (configured && (configuredIndex >= currentIndex || readSetting('bot_active_selection_month') === dayjs().format('YYYY-MM'))) return configured;
  }
  const automatic = db.prepare(`SELECT * FROM competencies WHERE generated_at IS NOT NULL
    AND (year * 12 + month)>=? ORDER BY year,month LIMIT 1`).get(currentIndex) ?? null;
  if (automatic) {
    if (automatic.id !== configuredId) setActiveWhatsAppCompetency(automatic.id);
    return automatic;
  }
  return configured ?? db.prepare(`SELECT * FROM competencies WHERE generated_at IS NOT NULL ORDER BY year DESC,month DESC LIMIT 1`).get() ?? null;
}

function pendingMarkingRoundStart() {
  const value = readSetting('bot_marking_round_starts_at');
  if (!value) return null;
  const start = dayjs(value);
  return start.isValid() && start.isAfter(dayjs()) ? start : null;
}

function markingRoundWaitingMessage(start = pendingMarkingRoundStart()) {
  return start ? `A fila de marcação começará em *${start.format('DD/MM/YYYY [às] HH:mm')}*.` : null;
}

function currentMarkingTurn() {
  return db.prepare(`SELECT t.id,t.member_id,t.deadline_at,t.created_by,m.rank,m.operational_name,m.seniority_position,m.phone_number,m.whatsapp_jid
    FROM marking_turns t JOIN members m ON m.id=t.member_id
    WHERE t.active=1 ORDER BY t.created_at DESC LIMIT 1`).get() ?? null;
}

async function mentionJidForMember(member) {
  const identity = db.prepare(`SELECT jid FROM member_whatsapp_identities
    WHERE member_id=? AND source IN ('MESSAGE','DISCOVERY','MANUAL')
      AND jid LIKE '%@s.whatsapp.net'
    ORDER BY CASE source WHEN 'MESSAGE' THEN 0 WHEN 'DISCOVERY' THEN 1 ELSE 2 END,id LIMIT 1`).get(member.id);
  if (identity?.jid) return identity.jid;
  try {
    const discovered = await discoverMemberWhatsAppJid(member.id);
    return discovered?.whatsapp_jid ?? null;
  } catch {
    return null;
  }
}

export async function buildMarkingSchedule({ competencyId = null, column = null, started = false, startsAt = null } = {}) {
  const competency = competencyId
    ? db.prepare('SELECT * FROM competencies WHERE id=?').get(competencyId)
    : activeCompetency();
  if (!competency) return null;
  const members = db.prepare(`SELECT m.id,m.rank,m.operational_name,m.seniority_position,m.phone_number,m.whatsapp_jid,d.deadline_at
    FROM members m JOIN marking_deadlines d ON d.member_id=m.id
    WHERE m.seniority_position IS NOT NULL ORDER BY m.seniority_position`).all();
  if (!members.length) return null;
  const activeColumn = Number(column || readSetting('bot_active_marking_column') || 2);
  const sections = [];
  let currentDate = null;
  for (const [index, member] of members.entries()) {
    const deadline = dayjs(member.deadline_at);
    const dateKey = deadline.format('YYYY-MM-DD');
    if (dateKey !== currentDate) {
      currentDate = dateKey;
      sections.push(`*${markingWeekdayNames[deadline.day()]} — ${deadline.format('DD/MM/YYYY')}*${sections.length ? '' : `\n*${activeColumn}ª coluna*`}`);
    }
    const timeLabel = deadline.minute() === 0 ? deadline.format('HH[h]') : deadline.format('HH[h]mm');
    sections.push(`${index + 1}. ${member.rank} ${member.operational_name} — até ${timeLabel}`);
  }
  const monthName = String(competency.name).split(/\s+de\s+/i)[0].toUpperCase();
  const scheduledStart = startsAt && dayjs(startsAt).isAfter(dayjs()) ? dayjs(startsAt) : null;
  const heading = started
    ? scheduledStart
      ? `*ESCALA DE ${monthName}*\n\n*A marcação iniciará em ${scheduledStart.format('DD/MM/YYYY [às] HH:mm')}*`
      : `*ESCALA DE ${monthName}*\n\n*A marcação pode iniciar agora*`
    : `*CRONOGRAMA DA ESCALA DE ${monthName}*`;
  return {
    type: 'TEXT',
    text: `${heading}\n\n${sections.join('\n\n')}`,
    mentions: [],
    competency,
    column: activeColumn
  };
}

export async function sendMarkingSchedule(options = {}) {
  if (connection.status !== 'CONNECTED') return { sent: false, reason: 'WhatsApp desconectado.' };
  const schedule = await buildMarkingSchedule(options);
  if (!schedule) return { sent: false, reason: 'Não há cronograma completo cadastrado na Antiguidade.' };
  await sendWhatsAppText(schedule.text, { mentions: schedule.mentions });
  return { sent: true, column: schedule.column, competencyName: schedule.competency.name };
}

async function turnAnnouncement(change, reason) {
  if (!change) return null;
  if (!change.next) {
    if (change.needsSchedule) {
      return { type: 'TEXT', text: `*CRONOGRAMA PENDENTE*\n\nA vez de *${change.previous.rank} ${change.previous.operational_name}* foi encerrada, mas o próximo militar não possui data e horário cadastrados. O escalante deve ajustar a página Antiguidade.`, mentions: [] };
    }
    return { type: 'TEXT', text: '*RODADA DE MARCAÇÃO ENCERRADA*\n\nA fila desta data terminou. A marcação agora está livre para os militares autorizados, inclusive quem está de férias ou licença. Outra data ou coluna só começará com um novo comando do administrador.', mentions: [] };
  }
  return buildMarkingReminder(change.next);
}

function advanceMarkingTurn(expectedMemberId) {
  const previous = currentMarkingTurn();
  if (!previous || previous.member_id !== expectedMemberId) return null;
  const next = db.prepare(`SELECT m.id,m.rank,m.operational_name,m.seniority_position,m.phone_number,m.whatsapp_jid,d.deadline_at
    FROM members m JOIN marking_deadlines d ON d.member_id=m.id
    WHERE m.seniority_position>? AND m.active=1 AND m.operational_status IN ('ACTIVE','VACATION','LEAVE')
      AND m.authorization_status='AUTHORIZED'
    ORDER BY m.seniority_position LIMIT 1`).get(previous.seniority_position);
  const nextDeadline = next?.deadline_at ?? null;
  const nextIsSameDay = Boolean(next && nextDeadline
    && dayjs(nextDeadline).format('YYYY-MM-DD') === dayjs(previous.deadline_at).format('YYYY-MM-DD'));
  const stamp = now();
  const changed = db.transaction(() => {
    const closed = db.prepare('UPDATE marking_turns SET active=0,closed_at=? WHERE id=? AND active=1').run(stamp, previous.id);
    if (!closed.changes) return false;
    if (nextIsSameDay) {
      db.prepare('INSERT INTO marking_turns (member_id,deadline_at,active,created_by,created_at) VALUES (?,?,1,?,?)')
        .run(next.id, nextDeadline, previous.created_by, stamp);
    }
    return true;
  })();
  if (!changed) return null;
  return { previous, next: nextIsSameDay ? { ...next, deadline_at: nextDeadline } : null, needsSchedule: Boolean(next && !nextDeadline) };
}

async function resultWithNextTurn(member, text, reason = 'MARKED') {
  const request = commandMonthContext.getStore();
  if (request && request.competency.id !== request.selectedCompetencyId) return text;
  const change = advanceMarkingTurn(member.id);
  const announcement = await turnAnnouncement(change, reason);
  if (!announcement) return text;
  writeSetting('automation_last_marking_reminder_at', now(), null);
  return { ...announcement, text: `${text}\n\n${announcement.text}` };
}

async function changeMemberOperationalStatus(targetMember, status, requestedBy, groupJid = null) {
  const current = db.prepare('SELECT * FROM members WHERE id=?').get(targetMember.id);
  if (!current) return 'Militar não encontrado no efetivo.';
  const administrator = db.prepare(`SELECT id FROM users WHERE role='ADMIN' AND active=1 ORDER BY id LIMIT 1`).get();
  if (!administrator) return 'Administrador do sistema não encontrado.';
  const competency = activeCompetency();
  const active = status === 'INACTIVE' ? 0 : 1;
  const stamp = now();
  const vacationResult = status === 'VACATION' && competency
    ? applyVacationToCompetency({
      memberId: current.id,
      competencyId: competency.id,
      userId: administrator.id,
      reason: `Férias aplicadas pelo WhatsApp por ${requestedBy.rank} ${requestedBy.operational_name}`
    })
    : null;
  db.transaction(() => {
    db.prepare('UPDATE members SET operational_status=?,active=?,updated_at=? WHERE id=?')
      .run(status, active, stamp, current.id);
    const history = db.prepare(`INSERT INTO member_history
      (member_id,field_name,old_value,new_value,changed_by,reason,changed_at) VALUES (?,?,?,?,?,?,?)`);
    if (current.operational_status !== status) {
      history.run(current.id, 'operational_status', current.operational_status, status, administrator.id,
        `Alterado pelo WhatsApp por ${requestedBy.rank} ${requestedBy.operational_name}`, stamp);
    }
    if (Number(current.active) !== active) {
      history.run(current.id, 'active', String(current.active), String(active), administrator.id,
        `Alterado pelo WhatsApp por ${requestedBy.rank} ${requestedBy.operational_name}`, stamp);
    }
  })();
  audit({
    userId: administrator.id,
    action: 'WHATSAPP_MEMBER_OPERATIONAL_STATUS_CHANGE',
    entityType: 'MEMBER',
    entityId: current.id,
    before: { operationalStatus: current.operational_status, active: current.active },
    after: {
      operationalStatus: status,
      active,
      competencyId: competency?.id ?? null,
      removedOrdinaryAssignments: vacationResult?.ordinaryAssignmentsRemoved ?? 0,
      removedExtraordinaryAssignments: vacationResult?.extraordinaryAssignmentsRemoved ?? 0,
      keptExtraordinaryAssignments: vacationResult?.extraordinaryAssignmentsKept ?? 0
    },
    reason: `Alterado pelo WhatsApp por ${requestedBy.rank} ${requestedBy.operational_name}`
  });
  const reactivationGeneration = status === 'ACTIVE' && current.operational_status !== 'ACTIVE' && competency
    ? regenerateOrdinaryAssignments({
      competencyId: competency.id,
      userId: administrator.id,
      reason: `Escala regerada após retorno de ${current.rank} ${current.operational_name} ao status Ativo pelo WhatsApp`
    })
    : null;
  const response = `*SITUAÇÃO ATUALIZADA*\n${current.rank} ${current.operational_name}: ${operationalLabel[status]}.`;
  const result = ['AWAY', 'INACTIVE'].includes(status)
    ? await resultWithNextTurn(current, response, 'STATUS_CHANGED')
    : response;
  if ((status !== 'VACATION' && !reactivationGeneration) || !competency) return result;
  const pdf = await schedulePdfMessage();
  return typeof result === 'string'
    ? { type: 'TEXT', text: result, mentions: [], pdf: pdf?.type === 'PDF' ? pdf : null }
    : { ...result, pdf: pdf?.type === 'PDF' ? pdf : null };
}

export async function notifyCurrentMarkingTurn() {
  if (pendingMarkingRoundStart()) return false;
  const turn = currentMarkingTurn();
  if (!turn) return false;
  const reminder = await buildMarkingReminder({ ...turn, id: turn.member_id });
  await sendWhatsAppText(reminder.text, { mentions: reminder.mentions });
  if (reminder.pdf) await sendWhatsAppDocument(reminder.pdf);
  writeSetting('automation_last_marking_reminder_at', now(), null);
  return true;
}

export async function advanceExpiredMarkingTurn() {
  if (connection.status !== 'CONNECTED') return false;
  if (pendingMarkingRoundStart()) return false;
  const turn = currentMarkingTurn();
  if (!turn || !dayjs(turn.deadline_at).isBefore(dayjs())) return false;
  const announcement = await turnAnnouncement(advanceMarkingTurn(turn.member_id), 'EXPIRED');
  if (!announcement) return false;
  await sendWhatsAppText(announcement.text, { mentions: announcement.mentions });
  if (announcement.pdf) await sendWhatsAppDocument(announcement.pdf);
  writeSetting('automation_last_marking_reminder_at', now(), null);
  return true;
}

function legacyMarkingTurnMessage() {
  const turn = currentMarkingTurn();
  if (!turn) return '*QUEM ESTÁ NA VEZ*\nNenhuma vez está aberta no momento.';
  return `*QUEM ESTÁ NA VEZ*\n${turn.rank} ${turn.operational_name}`;
}

function markingTurnMessage() {
  const turn = currentMarkingTurn();
  if (!turn) return '*QUEM ESTÁ NA VEZ*\nNenhuma vez está aberta no momento.';
  return `*PRAZO PARA MARCAR*\n${turn.rank} ${turn.operational_name} pode marcar até *${dayjs(turn.deadline_at).format('DD/MM [às] HH:mm')}*.\n\n*AGORA É A VEZ DE*\n${turn.rank} ${turn.operational_name}`;
}

function slotRows(competencyId, { onlyAvailable = false } = {}) {
  return db.prepare(`SELECT s.id,s.service_date,s.period,s.is_majorado,s.current_capacity,s.status,s.homologated_at,s.homologation_deadline,
      COUNT(a.id) AS confirmed_count,
      (SELECT GROUP_CONCAT(name, ' | ') FROM (SELECT m2.rank || ' ' || m2.operational_name || COALESCE(' (' || NULLIF(TRIM(a2.display_prefix),'') || ')', '') AS name FROM assignments a2 JOIN members m2 ON m2.id=a2.member_id WHERE a2.service_slot_id=s.id AND a2.status='CONFIRMED' ORDER BY a2.position_number)) AS members
    FROM service_slots s LEFT JOIN assignments a ON a.service_slot_id=s.id AND a.status='CONFIRMED'
    WHERE s.competency_id=? GROUP BY s.id
    ${onlyAvailable ? "HAVING s.status='OPEN' AND s.homologated_at IS NULL AND confirmed_count<s.current_capacity" : ''}
    ORDER BY s.service_date, CASE s.period WHEN 'DIURNO' THEN 0 ELSE 1 END`).all(competencyId).map((row) => ({
      ...row, confirmed_count: Number(row.confirmed_count), available_positions: row.current_capacity - Number(row.confirmed_count),
      members: row.members ? row.members.split(' | ') : []
    }));
}

export function availableSlotsMessage(member = null, { personLabel = null } = {}) {
  const competency = activeCompetency();
  if (!competency) return 'Não há uma competência com horários cadastrados.';
  const rows = slotRows(competency.id);
  if (!rows.length) return 'Não há horários cadastrados nesta competência.';
  const memberId = member?.member_id ?? member?.id;
  const markedSlotIds = memberId ? new Set(db.prepare(`SELECT a.service_slot_id FROM assignments a
    JOIN service_slots s ON s.id=a.service_slot_id
    WHERE a.member_id=? AND a.status='CONFIRMED' AND s.competency_id=?`).all(memberId, competency.id).map((row) => row.service_slot_id)) : new Set();
  const available = (slot) => slot.status === 'OPEN' && !slot.homologated_at && slot.available_positions > 0;
  const joinDays = (days) => {
    const unique = [...new Set(days)].sort((a, b) => Number(a) - Number(b));
    if (!unique.length) return '';
    if (unique.length === 1) return unique[0];
    return `${unique.slice(0, -1).join(', ')} e ${unique.at(-1)}`;
  };
  const vacancyText = (majorado) => {
    const byDate = new Map();
    for (const slot of rows.filter((row) => Boolean(row.is_majorado) === majorado && available(row) && !markedSlotIds.has(row.id))) {
      const periods = byDate.get(slot.service_date) ?? new Set();
      periods.add(slot.period);
      byDate.set(slot.service_date, periods);
    }
    const both = []; const day = []; const night = [];
    for (const [date, periods] of byDate) {
      const label = dayjs(date).format('DD');
      if (periods.has('DIURNO') && periods.has('NOTURNO')) both.push(label);
      else if (periods.has('DIURNO')) day.push(label);
      else if (periods.has('NOTURNO')) night.push(label);
    }
    const lines = [];
    if (both.length) lines.push(`${joinDays(both)} — dia e noite.`);
    if (day.length) lines.push(`${joinDays(day)} — somente dia.`);
    if (night.length) lines.push(`${joinDays(night)} — somente noite.`);
    return lines.join('\n') || 'Nenhuma disponível.';
  };
  const turn = currentMarkingTurn();
  const deadline = turn?.deadline_at
    ? dayjs(turn.deadline_at).format('DD/MM [às] HH:mm')
    : dayjs(`${rows[0].service_date}T07:00:00`).subtract(1, 'day').format('DD/MM [às] HH:mm');
  const person = personLabel ?? (member ? `${member.rank} ${member.operational_name}` : 'Militar');
  return `⏰ *${person}.*

Vagas normais:

${vacancyText(false)}

Vagas majoradas:

${vacancyText(true)}

Prazo: até dia ${deadline}.

O Sr. pode responder assim:

“04; 05 noite”

Informar somente o dia significa *dia e noite (24 horas)*.

Se não desejar marcar agora, responda:

“PASSO A VEZ”.`;
}

export async function buildMarkingReminder(turn) {
  const jid = await mentionJidForMember(turn);
  const personLabel = jid
    ? `@${jidAccount(jid)} — ${turn.rank} ${turn.operational_name}`
    : `${turn.rank} ${turn.operational_name}`;
  const pdf = await schedulePdfMessage();
  return {
    type: 'TEXT',
    text: availableSlotsMessage(turn, { personLabel }),
    mentions: jid ? [jid] : [],
    pdf: pdf?.type === 'PDF' ? pdf : null
  };
}

async function vacanciesWithPdf(member) {
  const pdf = await schedulePdfMessage();
  return {
    type: 'TEXT',
    text: availableSlotsMessage(member),
    mentions: [],
    pdf: pdf?.type === 'PDF' ? pdf : null
  };
}

function justifyOrdinaryAssignments(targetMember, choices, displayPrefix, requestedBy, {
  ordinaryOnly = true, registeredHeading = 'JUSTIFICATIVA REGISTRADA', notRegisteredHeading = 'JUSTIFICATIVA NÃO REGISTRADA'
} = {}) {
  const competency = activeCompetency();
  if (!competency) return 'Não há competência ativa para registrar a justificativa.';
  const rows = slotRows(competency.id);
  let updated = 0;

  db.transaction(() => {
    for (const choice of choices) {
      const daySlots = rows.filter((row) => Number(dayjs(row.service_date).format('D')) === choice.day);
      for (const period of choice.periods) {
        const slot = daySlots.find((row) => row.period === period);
        if (!slot) continue;
        const assignment = db.prepare(`SELECT * FROM assignments
          WHERE service_slot_id=? AND member_id=? AND status='CONFIRMED'
            AND (?=0 OR service_type='ORDINARY')`).get(slot.id, targetMember.id, ordinaryOnly ? 1 : 0);
        if (!assignment) continue;
        db.prepare('UPDATE assignments SET display_prefix=?,updated_at=? WHERE id=?')
          .run(displayPrefix, now(), assignment.id);
        audit({ action: ordinaryOnly ? 'BOT_ORDINARY_JUSTIFICATION' : 'BOT_SERVICE_ANNOTATION', entityType: 'ASSIGNMENT', entityId: assignment.id,
          before: assignment, after: db.prepare('SELECT * FROM assignments WHERE id=?').get(assignment.id),
          reason: `Justificativa registrada por ${requestedBy.rank} ${requestedBy.operational_name}` });
        updated += 1;
      }
    }
  })();

  const requestedDates = [...new Set(choices.map((choice) =>
    `${String(choice.day).padStart(2, '0')}/${String(competency.month).padStart(2, '0')}/${competency.year}`))];
  const summary = `*${updated ? registeredHeading : notRegisteredHeading}*
Data: ${requestedDates.join(', ')}
Militar: ${targetMember.rank} ${targetMember.operational_name}${!ordinaryOnly && updated ? ` (${displayPrefix})` : ''}`;
  return updated ? summary : `${summary}
${ordinaryOnly ? 'Nenhuma escala ordinária encontrada' : 'Nenhum serviço encontrado'} nessa data e turno.`;
}

function writtenServiceDate(value) {
  return new Date(`${value.slice(0, 10)}T12:00:00`).toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', year: 'numeric' });
}

function parseSingleChangeChoice(value, { optional = false } = {}) {
  const decorated = extractDisplayPrefix(String(value ?? '').replace(/\b(?:POR|PARA|COM)\s*$/i, ' '));
  if (decorated.error) return { error: decorated.error };
  const parsed = parseActiveMarkingRequest(decorated.text);
  if (parsed.error) return { error: parsed.error };
  if (!parsed.choices.length && optional) return { choice: null };
  if (parsed.choices.length !== 1 || parsed.choices[0].periods.length !== 1) {
    return { error: 'Informe exatamente um dia e um turno em cada lado da troca. Exemplo: dia 17 noite.' };
  }
  return { choice: parsed.choices[0] };
}

function changeSlot(choice) {
  const competency = activeCompetency();
  if (!competency) return null;
  return db.prepare(`SELECT * FROM service_slots
    WHERE competency_id=? AND CAST(strftime('%d',service_date) AS INTEGER)=? AND period=?`).get(
    competency.id, choice.day, choice.periods[0]);
}

function extraAssignment(member, slot) {
  if (!slot) return null;
  return db.prepare(`SELECT * FROM assignments
    WHERE member_id=? AND service_slot_id=? AND status='CONFIRMED' AND service_type='EXTRAORDINARY'`).get(member.id, slot.id);
}

function changeDescription(member, slot) {
  return `${member.rank} ${member.operational_name} — ${dayjs(slot.service_date).format('DD/MM/YYYY')} ${periodLabel(slot.period)}`;
}

function destinationError(member, slot, ignoredAssignmentId = null) {
  if (!slot) return 'O horário de destino não existe no mês ativo.';
  if (!eligible(member)) return `${member.rank} ${member.operational_name} não está ativo e autorizado para marcação.`;
  if (slot.status !== 'OPEN' || slot.homologated_at) return 'O horário de destino está fechado ou homologado.';
  if (slot.service_date < dayjs().format('YYYY-MM-DD')) return 'Não é possível alterar um horário já iniciado.';
  const unavailable = db.prepare(`SELECT 1 FROM unavailabilities
    WHERE member_id=? AND status='ACTIVE' AND starts_at<=? AND ends_at>=? LIMIT 1`).get(member.id, slot.ends_at, slot.starts_at);
  if (unavailable) return `${member.rank} ${member.operational_name} possui indisponibilidade no destino.`;
  const duplicate = db.prepare(`SELECT 1 FROM assignments
    WHERE service_slot_id=? AND member_id=? AND status='CONFIRMED' AND id<>?`).get(slot.id, member.id, ignoredAssignmentId ?? -1);
  return duplicate ? `${member.rank} ${member.operational_name} já está marcado no horário de destino.` : null;
}

function ensureExtraSource(member, choice) {
  const slot = changeSlot(choice);
  if (!slot) return { error: 'O horário de origem não existe no mês ativo.' };
  if (slot.service_date < dayjs().format('YYYY-MM-DD')) return { error: 'Não é possível alterar um horário já iniciado.' };
  const assignment = extraAssignment(member, slot);
  if (!assignment) {
    const ordinary = db.prepare(`SELECT 1 FROM assignments
      WHERE member_id=? AND service_slot_id=? AND status='CONFIRMED' AND service_type='ORDINARY'`).get(member.id, slot.id);
    return { error: ordinary
      ? 'Esse serviço é ordinário e não pode ser alterado pelo grupo.'
      : `${member.rank} ${member.operational_name} não possui serviço extra nesse horário.` };
  }
  return { slot, assignment };
}

function replaceExtraMember(requestedBy, sourceMember, targetMember, sourceChoice) {
  if (sourceMember.id === targetMember.id) return 'Informe dois militares diferentes para realizar a troca.';
  const source = ensureExtraSource(sourceMember, sourceChoice);
  if (source.error) return source.error;
  const invalidDestination = destinationError(targetMember, source.slot, source.assignment.id);
  if (invalidDestination) return invalidDestination;
  const before = { ...source.assignment };
  db.prepare('UPDATE assignments SET member_id=?,display_prefix=NULL,updated_at=? WHERE id=?')
    .run(targetMember.id, now(), source.assignment.id);
  audit({ action: 'BOT_EXTRA_REPLACE', entityType: 'ASSIGNMENT', entityId: source.assignment.id,
    before, after: db.prepare('SELECT * FROM assignments WHERE id=?').get(source.assignment.id),
    reason: `Troca solicitada por ${requestedBy.rank} ${requestedBy.operational_name}` });
  return `*TROCA REALIZADA*

Antes: ${changeDescription(sourceMember, source.slot)}
Agora: ${changeDescription(targetMember, source.slot)}

Somente o serviço extra informado foi alterado.`;
}

// "Retirar Pedro Neto do dia 28, lançar só o Sgt Jansen" is one atomic
// replacement. Keep the original cells/types and never delete then rebook.
function replaceExtraChoices(requestedBy, sourceMember, targetMember, choices) {
  if (sourceMember.id === targetMember.id) return 'Informe dois militares diferentes. Nenhuma alteração foi feita.';
  const competency = activeCompetency();
  if (!competency) return 'Não há mês selecionado para realizar a troca.';
  const plan = [];
  for (const choice of choices) for (const period of choice.periods) {
    const slot = changeSlot({ day: choice.day, periods: [period] });
    const assignment = extraAssignment(sourceMember, slot);
    if (!assignment) continue;
    if (slot.status !== 'OPEN' || slot.homologated_at) return 'O serviço está fechado ou homologado. Nenhuma alteração foi feita.';
    const error = destinationError(targetMember, slot, assignment.id);
    if (error) return `${error} Nenhuma alteração foi feita.`;
    plan.push({ slot, assignment });
  }
  if (!plan.length) return 'Nenhum serviço extra encontrado para o militar de origem. Serviços ordinários são preservados. Nenhuma alteração foi feita.';
  const limit = memberHourLimit(targetMember, competency);
  const hours = db.prepare(`SELECT COUNT(*)*12 hours FROM assignments a JOIN service_slots s ON s.id=a.service_slot_id
    WHERE s.competency_id=? AND a.member_id=? AND a.status='CONFIRMED' AND a.service_type='EXTRAORDINARY'`).get(competency.id, targetMember.id).hours;
  if (limit !== null && hours + plan.length * 12 > limit) return 'O militar de destino ultrapassaria o limite de horas extras. Nenhuma alteração foi feita.';
  db.transaction(() => {
    for (const { assignment } of plan) {
      db.prepare('UPDATE assignments SET member_id=?,display_prefix=NULL,updated_at=? WHERE id=?').run(targetMember.id, now(), assignment.id);
      audit({ action: 'BOT_EXTRA_REPLACE', entityType: 'ASSIGNMENT', entityId: assignment.id,
        before: assignment, after: db.prepare('SELECT * FROM assignments WHERE id=?').get(assignment.id),
        reason: `Troca solicitada por ${requestedBy.rank} ${requestedBy.operational_name}` });
    }
  })();
  return `*TROCA REALIZADA*\n*Mês: ${competency.name}*\nAntes: ${sourceMember.rank} ${sourceMember.operational_name}\nAgora: ${targetMember.rank} ${targetMember.operational_name}\n${plan.map(({ slot, assignment }) => `${writtenServiceDate(slot.service_date)} — ${periodLabel(slot.period)} — ${assignment.position_number}ª coluna`).join('\n')}\n\nSomente os serviços extras foram trocados. Colunas e tipos foram mantidos.`;
}

function moveExtraAssignment(requestedBy, member, sourceChoice, targetChoice) {
  const source = ensureExtraSource(member, sourceChoice);
  if (source.error) return source.error;
  const targetSlot = changeSlot(targetChoice);
  if (!targetSlot) return 'O horário de destino não existe no mês ativo.';
  if (source.slot.id === targetSlot.id) return 'Origem e destino são o mesmo horário. Nenhuma alteração foi feita.';
  const invalidDestination = destinationError(member, targetSlot, source.assignment.id);
  if (invalidDestination) return invalidDestination;
  const occupied = new Set(db.prepare(`SELECT position_number FROM assignments
    WHERE service_slot_id=? AND status='CONFIRMED'`).all(targetSlot.id).map((item) => Number(item.position_number)));
  const targetPosition = source.assignment.position_number <= targetSlot.current_capacity
    && !occupied.has(source.assignment.position_number)
    ? source.assignment.position_number
    : Array.from({ length: Number(targetSlot.current_capacity) }, (_, index) => index + 1)
      .find((position) => !occupied.has(position));
  if (!targetPosition) return 'O horário de destino não possui vaga livre.';
  const before = { ...source.assignment };
  db.prepare('UPDATE assignments SET service_slot_id=?,position_number=?,updated_at=? WHERE id=?')
    .run(targetSlot.id, targetPosition, now(), source.assignment.id);
  audit({ action: 'BOT_EXTRA_MOVE', entityType: 'ASSIGNMENT', entityId: source.assignment.id,
    before, after: db.prepare('SELECT * FROM assignments WHERE id=?').get(source.assignment.id),
    reason: `Remanejamento solicitado por ${requestedBy.rank} ${requestedBy.operational_name}` });
  return `*REMANEJAMENTO REALIZADO*

${member.rank} ${member.operational_name}
Antes: ${dayjs(source.slot.service_date).format('DD/MM/YYYY')} ${periodLabel(source.slot.period)}
Agora: ${dayjs(targetSlot.service_date).format('DD/MM/YYYY')} ${periodLabel(targetSlot.period)}

A posição de destino é ${targetPosition}.`;
}

function swapExtraAssignments(requestedBy, firstMember, firstChoice, secondMember, secondChoice) {
  if (firstMember.id === secondMember.id) return 'Informe dois militares diferentes para realizar a troca.';
  const first = ensureExtraSource(firstMember, firstChoice);
  if (first.error) return first.error;
  const second = ensureExtraSource(secondMember, secondChoice);
  if (second.error) return second.error;
  if (first.slot.id === second.slot.id) return 'Os dois militares já estão no mesmo horário. Nenhuma troca foi necessária.';
  const firstDestinationError = destinationError(firstMember, second.slot, first.assignment.id);
  if (firstDestinationError) return firstDestinationError;
  const secondDestinationError = destinationError(secondMember, first.slot, second.assignment.id);
  if (secondDestinationError) return secondDestinationError;

  const stamp = now();
  db.transaction(() => {
    db.prepare('UPDATE assignments SET position_number=?,updated_at=? WHERE id=?')
      .run(-first.assignment.id, stamp, first.assignment.id);
    db.prepare('UPDATE assignments SET service_slot_id=?,position_number=?,updated_at=? WHERE id=?')
      .run(first.slot.id, first.assignment.position_number, stamp, second.assignment.id);
    db.prepare('UPDATE assignments SET service_slot_id=?,position_number=?,updated_at=? WHERE id=?')
      .run(second.slot.id, second.assignment.position_number, stamp, first.assignment.id);
  })();
  audit({ action: 'BOT_EXTRA_SWAP', entityType: 'ASSIGNMENT',
    entityId: `${first.assignment.id},${second.assignment.id}`,
    before: { first: first.assignment, second: second.assignment },
    after: {
      first: db.prepare('SELECT * FROM assignments WHERE id=?').get(first.assignment.id),
      second: db.prepare('SELECT * FROM assignments WHERE id=?').get(second.assignment.id)
    }, reason: `Troca solicitada por ${requestedBy.rank} ${requestedBy.operational_name}` });
  return `*TROCA REALIZADA*

${firstMember.rank} ${firstMember.operational_name}:
${dayjs(first.slot.service_date).format('DD/MM/YYYY')} ${periodLabel(first.slot.period)} → ${dayjs(second.slot.service_date).format('DD/MM/YYYY')} ${periodLabel(second.slot.period)}

${secondMember.rank} ${secondMember.operational_name}:
${dayjs(second.slot.service_date).format('DD/MM/YYYY')} ${periodLabel(second.slot.period)} → ${dayjs(first.slot.service_date).format('DD/MM/YYYY')} ${periodLabel(first.slot.period)}

Somente os dois serviços extras informados foram trocados.`;
}

async function changeExtraAssignment(socket, message, body, directText, targets, requestedBy) {
  if (!commandMonthContext.getStore()) {
    const request = resolveRequestedMonth(body);
    if (request.error) return request.error;
    if (request.requested) return commandMonthContext.run(request, () =>
      changeExtraAssignment(socket, message, request.text, withoutBotMention(request.text), targets, requestedBy));
  }
  if (!activeCompetency()) return 'Não há competência ativa para realizar a alteração.';
  const normalized = normalizeMentionLabel(directText);
  const isRemaneuver = remaneuverPattern.test(normalized);
  let segments = null;
  if (targets.length === 1 && !isRemaneuver) {
    // O remetente não consegue selecionar o próprio contato no WhatsApp.
    // Aceite uma referência explícita a ele como segundo participante.
    const senderName = normalizeMentionLabel(`${requestedBy.rank} ${requestedBy.operational_name}`)
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const selfPattern = new RegExp(`\\b(?:COMIGO|MIM|EU|${senderName})\\b`, 'g');
    const selfMatches = [...normalized.matchAll(selfPattern)];
    if (selfMatches.length !== 1) {
      return 'Marque o outro militar e escreva *por mim* para assumir o serviço ou *comigo* para trocar horários. Exemplo: *@Escalante troque @militar dia 17 noite comigo dia 20 dia*. Nenhuma alteração foi feita.';
    }
    const self = selfMatches[0];
    segments = [
      { member: targets[0].member, text: normalized.slice(0, self.index).replace(/[()]\s*$/g, '') },
      { member: requestedBy, text: normalized.slice(self.index + self[0].length).replace(/^\s*[()]/g, '') }
    ];
  }
  if (targets.length === 1 && isRemaneuver) {
    const parts = normalized.split(/\bPARA\b/);
    if (parts.length !== 2) {
      return 'Para remanejar, use: *@Escalante remaneje @militar do dia 17 noite para dia 20 dia*.';
    }
    const source = parseSingleChangeChoice(parts[0]);
    if (source.error) return source.error;
    const destination = parseSingleChangeChoice(parts[1]);
    if (destination.error) return destination.error;
    return moveExtraAssignment(requestedBy, targets[0].member, source.choice, destination.choice);
  }
  if (!segments && (targets.length !== 2 || targets.some((target) => !target.member || !target.jid))) {
    return isRemaneuver
      ? 'Marque um militar e informe a origem e o destino do remanejamento.'
      : 'Marque os dois militares da troca. Nenhuma alteração foi feita.';
  }
  segments ??= multiTargetSegments(socket, message, body, targets);
  if (!segments) return 'Não consegui separar os dois militares e seus horários. Nenhuma alteração foi feita.';
  const first = parseSingleChangeChoice(segments[0].text);
  if (first.error) return first.error;
  const second = parseSingleChangeChoice(segments[1].text, { optional: true });
  if (second.error) return second.error;
  if (!second.choice) {
    return replaceExtraMember(requestedBy, segments[0].member, segments[1].member, first.choice);
  }
  return swapExtraAssignments(requestedBy, segments[0].member, first.choice, segments[1].member, second.choice);
}

function removeExtraNaturalChoices(targetMember, choices, requestedBy) {
  const competency = activeCompetency();
  if (!competency) return 'Não há uma competência ativa para retirada.';
  const rows = slotRows(competency.id);
  const responses = [];
  const today = dayjs().format('YYYY-MM-DD');

  db.transaction(() => {
    for (const choice of choices) {
      const daySlots = rows.filter((row) => Number(dayjs(row.service_date).format('D')) === choice.day);
      for (const period of choice.periods) {
        const label = `${String(choice.day).padStart(2, '0')} ${period === 'DIURNO' ? 'dia' : 'noite'}`;
        const slot = daySlots.find((row) => row.period === period);
        if (!slot) {
          responses.push(`${label}: horário inexistente nesta competência.`);
          continue;
        }
        if (slot.service_date < today) {
          responses.push(`${label}: não é possível retirar um horário já iniciado.`);
          continue;
        }
        const assignments = db.prepare(`SELECT * FROM assignments
          WHERE service_slot_id=? AND member_id=? AND status='CONFIRMED' AND service_type='EXTRAORDINARY'`).all(slot.id, targetMember.id);
        if (!assignments.length) {
          responses.push(`${label}: nenhum serviço extra encontrado.`);
          continue;
        }
        for (const assignment of assignments) {
          db.prepare("DELETE FROM assignments WHERE id=? AND service_type='EXTRAORDINARY'").run(assignment.id);
          audit({
            action: 'BOT_DELEGATED_EXTRA_REMOVAL',
            entityType: 'ASSIGNMENT',
            entityId: assignment.id,
            before: assignment,
            reason: `Retirada pelo WhatsApp solicitada por ${requestedBy.rank} ${requestedBy.operational_name}`
          });
        }
        responses.push(`${label}: serviço extra retirado.`);
      }
    }
  })();

  return `*RETIRADA PARA ${targetMember.rank.toUpperCase()} ${targetMember.operational_name.toUpperCase()}*\n\n${responses.join('\n')}\n\nSomente serviços extras foram retirados. Serviços ordinários foram preservados.`;
}


function bookingDayLabel(day, period = null) {
  const label = `Dia ${String(day).padStart(2, '0')}`;
  return period ? `*${label} ${periodLabel(period).toLowerCase()} 12hrs*` : `*${label}*`;
}

async function assignNaturalChoices(member, choices, { displayPrefix = null } = {}) {
  const competency = activeCompetency();
  if (!competency) return 'Não há uma competência ativa para marcação.';
  const turn = currentMarkingTurn();
  if (turn && turn.member_id !== member.id) {
    return `Aguarde a sua vez. Agora é a vez de *${turn.rank} ${turn.operational_name}*.`;
  }
  const rows = slotRows(competency.id);
  const responses = [];
  let confirmed = false;
  for (const choice of choices) {
    const isFullDay = choice.periods.includes('DIURNO') && choice.periods.includes('NOTURNO');
    const daySlots = rows.filter((row) => Number(dayjs(row.service_date).format('D')) === choice.day);
    if (isFullDay && member.unit_type === 'CICC') {
      const result = assignFullDayWithBasePreference(member, daySlots, displayPrefix);
      const label = bookingDayLabel(choice.day);
      if (result.error) {
        responses.push(`${label} — ${result.error}`);
      } else {
        confirmed = confirmed || result.created > 0;
        responses.push(`${label} — confirmado.${result.replaced > 0 ? ' Marcação parcial anterior substituída.' : ''}`);
      }
      continue;
    }
    const turnResponses = [];
    let confirmedTurns = 0;
    for (const period of choice.periods) {
      const slot = daySlots.find((row) => row.period === period);
      const label = bookingDayLabel(choice.day, period);
      const result = slot ? assignMemberToSlot(member, slot.id, displayPrefix) : { error: 'não existe nesta competência.' };
      if (!result.error) confirmedTurns += 1;
      confirmed = confirmed || Boolean(result.protocol);
      turnResponses.push(`${label} — ${result.error ?? 'confirmado.'}`);
    }
    if (isFullDay && confirmedTurns === 2) responses.push(`${bookingDayLabel(choice.day)} — confirmado.`);
    else responses.push(...turnResponses);
  }
  const message = `*RESULTADO DA MARCAÇÃO*\n*Mês: ${competency.name}*\n\n${responses.join('\n')}`;
  return confirmed ? await resultWithNextTurn(member, message) : message;
}

async function registerPass(member) {
  const waitingMessage = markingRoundWaitingMessage();
  if (waitingMessage) return waitingMessage;
  const competency = activeCompetency();
  if (!competency) return 'Não há uma rodada de marcação ativa.';
  const turn = currentMarkingTurn();
  if (turn && dayjs(turn.deadline_at).isBefore(dayjs())) {
    const announcement = await turnAnnouncement(advanceMarkingTurn(turn.member_id), 'EXPIRED');
    return announcement ?? `O prazo da vez de *${turn.rank} ${turn.operational_name}* já encerrou.`;
  }
  if (turn && turn.member_id !== member.id) return `A vez de marcação é de *${turn.rank} ${turn.operational_name}*. Aguarde a sua vez.`;
  db.prepare(`INSERT INTO bot_passes (competency_id,member_id,passed_at) VALUES (?,?,?)
    ON CONFLICT(competency_id,member_id) DO UPDATE SET passed_at=excluded.passed_at`).run(competency.id, member.id, now());
  audit({ memberId: member.id, action: 'BOT_PASS', entityType: 'COMPETENCY', entityId: competency.id, reason: 'Passou a vez pelo WhatsApp' });
  const message = `Passo a vez registrado para *${competency.name}*.`;
  return turn ? await resultWithNextTurn(member, message, 'PASSED') : message;
}

async function schedulePdfMessage() {
  const competency = activeCompetency();
  if (!competency) return 'Não há escala cadastrada para gerar o PDF.';
  const buffer = await buildSchedulePdf({ competency, slots: slotRows(competency.id) });
  return { type: 'PDF', buffer, competencyName: competency.name, fileName: `escala-${competency.year}-${String(competency.month).padStart(2, '0')}.pdf`, caption: `Escala de ${competency.name}.` };
}

function memberAssignmentsMessage(member) {
  const competency = activeCompetency();
  const rows = db.prepare(`SELECT s.id,s.service_date,s.period,a.service_type FROM assignments a JOIN service_slots s ON s.id=a.service_slot_id
    WHERE a.member_id=? AND a.status='CONFIRMED' AND s.service_date>=? ORDER BY s.service_date,s.period LIMIT 20`).all(member.id, dayjs().format('YYYY-MM-DD'));
  const monthHours = competency ? Number(db.prepare(`SELECT COUNT(a.id)*12 AS hours FROM assignments a JOIN service_slots s ON s.id=a.service_slot_id
    WHERE a.member_id=? AND a.status='CONFIRMED' AND a.service_type='EXTRAORDINARY' AND s.competency_id=?`).get(member.id, competency.id).hours || 0) : 0;
  const hourLimit = memberHourLimit(member, competency);
  if (!rows.length) return `Você não possui marcações futuras.\n\n*HORAS EXTRAS NO MÊS:* ${hourSummary(monthHours, hourLimit)}`;
  const firstId = rows[0].id;
  return `*SUAS MARCAÇÕES*\n\n${rows.map((slot) => `ID ${slot.id} — ${dayjs(slot.service_date).format('DD/MM/YYYY')} | ${periodLabel(slot.period)} | 12h | ${slot.service_type === 'ORDINARY' ? 'Ordinário' : 'Extra'}`).join('\n')}\n\n*HORAS EXTRAS NO MÊS:* ${hourSummary(monthHours, hourLimit)}\n\nPara retirar, responda:\n*cancelar ${firstId}*\n\nTambém funciona: /cancelar ${firstId}. Troque ${firstId} pelo ID desejado.`;
}

function hoursReport({ selector }, target) {
  if (target.error) return 'Não identifiquei todos os militares marcados. Selecione os contatos no WhatsApp usando @.';
  const request = resolveRequestedMonth(selector, true);
  if (request.error) return request.error;
  const members = target.targets.length ? target.targets.map(({ member }) => member) : target.member ? [target.member] : [];
  const remainder = request.text.replace(/[,.:!?]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!members.length && !/^(?:GERAL|(?:DE\s+)?TODOS(?:\s+OS\s+MILITARES)?|(?:DO\s+)?EFETIVO)?$/.test(remainder)) {
    return 'Envie */horas* para consultar todos ou marque os contatos com @ para filtrar. Exemplo: */horas @militar1 @militar2*.';
  }
  const competency = request.competency ?? activeCompetency();
  if (!competency) return 'Não há mês de escala ativo para consultar as horas.';
  const requestedIds = new Set(members.map(({ id }) => id));
  const roster = db.prepare(`SELECT id,rank,operational_name,monthly_hour_limit,hour_limit_exempt
    FROM members m WHERE NOT EXISTS (SELECT 1 FROM hidden_hours_report_members h WHERE h.member_id=m.id)
    ORDER BY seniority_position IS NULL,seniority_position,operational_name,id`).all()
    .filter((member) => !requestedIds.size || requestedIds.has(member.id));
  if (!roster.length) {
    return requestedIds.size
      ? 'Nenhum dos contatos marcados está visível no banco de horas.'
      : 'Nenhum militar está visível no banco de horas.';
  }
  if (requestedIds.size === 1) return memberHoursMessage(roster[0], competency);

  const totals = new Map(db.prepare(`SELECT a.member_id, COUNT(*) * 12 AS hours
    FROM assignments a JOIN service_slots s ON s.id=a.service_slot_id
    WHERE s.competency_id=? AND a.status='CONFIRMED' AND a.service_type='EXTRAORDINARY'
    GROUP BY a.member_id`).all(competency.id).map(({ member_id, hours }) => [member_id, hours]));
  const withHours = [];
  const withoutHours = [];
  let totalHours = 0;
  for (const member of roster) {
    const hours = totals.get(member.id) ?? 0;
    const limit = memberHourLimit(member, competency);
    const lines = hours > 0 ? withHours : withoutHours;
    lines.push(`• ${member.rank} ${member.operational_name} · ${reportHours(hours, limit)}`);
    totalHours += hours;
  }
  const sections = [
    `🕒 *BANCO DE HORAS EXTRAS*\n_${competency.name}_\n*${totalHours}h confirmadas* · ${roster.length} ${roster.length === 1 ? 'militar' : 'militares'}`
  ];
  if (withHours.length) sections.push(`*Com extras confirmados*\n${withHours.join('\n')}`);
  if (withoutHours.length) sections.push(`*Sem extras no mês*\n${withoutHours.join('\n')}`);
  return sections.join('\n\n');
}

function reportHours(hours, limit) {
  return `*${hours}h*${limit === null ? ' · sem limite' : ` / ${limit}h`}`;
}

function memberHoursMessage(member, competency) {
  const rows = db.prepare(`SELECT s.service_date,s.period FROM assignments a JOIN service_slots s ON s.id=a.service_slot_id
    WHERE a.member_id=? AND a.status='CONFIRMED' AND a.service_type='EXTRAORDINARY'
      AND s.competency_id=? ORDER BY s.service_date,s.period`).all(member.id, competency.id);
  const markedHours = rows.length * 12;
  const hourLimit = memberHourLimit(member, competency);
  const slotsByDate = new Map();
  for (const slot of rows) {
    const periods = slotsByDate.get(slot.service_date) ?? [];
    periods.push(slot.period);
    slotsByDate.set(slot.service_date, periods);
  }
  const slots = rows.length
    ? [...slotsByDate.entries()].map(([date, periods]) => {
      const fullDay = periods.includes('DIURNO') && periods.includes('NOTURNO');
      return `• ${dayjs(date).format('DD/MM')} — ${fullDay ? '24h' : `${periodLabel(periods[0])} (12h)`}`;
    }).join('\n')
    : 'Nenhum horário confirmado neste mês.';
  return `🕒 *HORAS EXTRAS*\n*${member.rank} ${member.operational_name}*\n_${competency.name}_\n\n${reportHours(markedHours, hourLimit)}\n\n*SERVIÇOS EXTRAS CONFIRMADOS*\n${slots}`;
}

function eligible(member) {
  return member.active === 1 && ['ACTIVE', 'VACATION', 'LEAVE'].includes(member.operational_status) && member.authorization_status === 'AUTHORIZED';
}

function memberHourLimit(member, competency) {
  const settings = member.monthly_hour_limit !== undefined && member.hour_limit_exempt !== undefined
    ? member
    : db.prepare('SELECT monthly_hour_limit,hour_limit_exempt FROM members WHERE id=?').get(member.id);
  if (Number(settings?.hour_limit_exempt) === 1) return null;
  const configured = settings?.monthly_hour_limit;
  return Math.min(Math.max(Number(configured ?? competency?.current_hour_limit ?? 192), 12), 192);
}

function hourSummary(markedHours, hourLimit) {
  return hourLimit === null ? 'Não contabilizadas (sem limite)' : `${markedHours}h / ${hourLimit}h`;
}

function saveColonelObservation(assignment, displayPrefix) {
  if (assignment.display_prefix === displayPrefix) return;
  db.prepare('UPDATE assignments SET display_prefix=?,updated_at=? WHERE id=?')
    .run(displayPrefix, now(), assignment.id);
  audit({ memberId: assignment.member_id, action: 'BOT_SERVICE_ANNOTATION', entityType: 'ASSIGNMENT', entityId: assignment.id,
    before: assignment, after: db.prepare('SELECT * FROM assignments WHERE id=?').get(assignment.id),
    reason: displayPrefix });
}

function assignFullDayWithBasePreference(member, rawSlots, displayPrefix = null) {
  if (!eligible(member)) return { error: 'Sua situação atual não permite marcação.' };
  const waitingMessage = markingRoundWaitingMessage();
  if (waitingMessage) return { error: waitingMessage };
  const slots = ['DIURNO', 'NOTURNO'].map((period) => rawSlots.find((slot) => slot.period === period));
  if (slots.some((slot) => !slot)) return { error: 'não existem os dois turnos nesta competência.' };
  const turn = currentMarkingTurn();
  if (turn && dayjs(turn.deadline_at).isBefore(dayjs())) return { error: 'seu prazo de marcação encerrou.' };
  if (turn && turn.member_id !== member.id) return { error: 'aguarde a sua vez.' };

  return db.transaction(() => {
    const detailedSlots = slots.map((slot) => db.prepare(`SELECT * FROM service_slots WHERE id=?`).get(slot.id));
    if (detailedSlots.some((slot) => slot.status !== 'OPEN' || slot.homologated_at)) return { error: 'o dia completo não está disponível.' };
    if (detailedSlots.some((slot) => slot.service_date < dayjs().format('YYYY-MM-DD'))) return { error: 'não é possível marcar um horário já iniciado.' };

    const ownAssignments = detailedSlots.map((slot) => db.prepare(`SELECT * FROM assignments
      WHERE service_slot_id=? AND member_id=? AND status='CONFIRMED'`).get(slot.id, member.id));
    const colonelBooking = isColonelAssignment('EXTRAORDINARY', displayPrefix);
    if (colonelBooking) {
      if (ownAssignments.some((assignment) => assignment?.service_type === 'ORDINARY')) {
        return { error: 'a indicação do coronel vale somente para serviços extras.' };
      }
      if (ownAssignments.every(Boolean)) {
        for (const assignment of ownAssignments) saveColonelObservation(assignment, displayPrefix);
        return { created: 0, replaced: 0 };
      }
    }

    for (const slot of detailedSlots) {
      const unavailable = db.prepare(`SELECT 1 FROM unavailabilities
        WHERE member_id=? AND status='ACTIVE' AND starts_at<=? AND ends_at>=? LIMIT 1`)
        .get(member.id, slot.ends_at, slot.starts_at);
      if (unavailable) return { error: 'você possui indisponibilidade para esta data.' };
    }

    const forcedPosition = ownAssignments.find(Boolean)?.position_number ?? null;
    if (ownAssignments.filter(Boolean).some((assignment) => assignment.position_number !== forcedPosition)) {
      return { error: 'suas marcações deste dia estão em posições diferentes; procure o escalante.' };
    }
    const maxPosition = Math.min(...detailedSlots.map((slot) => Number(slot.current_capacity)));
    const candidatePositions = forcedPosition
      ? (forcedPosition <= maxPosition ? [forcedPosition] : [])
      : Array.from({ length: maxPosition }, (_, index) => index + 1);
    const assignmentsBySlot = new Map(detailedSlots.map((slot) => [
      slot.id,
      db.prepare(`SELECT a.*,m.rank,m.operational_name,m.unit_type
        FROM assignments a JOIN members m ON m.id=a.member_id
        WHERE a.service_slot_id=? AND a.status='CONFIRMED'`).all(slot.id)
    ]));
    let selected = null;

    for (const position of candidatePositions) {
      const occupants = detailedSlots.map((slot) => assignmentsBySlot.get(slot.id).find((assignment) => assignment.position_number === position) ?? null);
      const replaceable = occupants.every((occupant, slotIndex) => {
        if (!occupant || occupant.member_id === member.id) return true;
        if (colonelBooking && occupant.service_type !== 'EXTRAORDINARY') return false;
        if (occupant.unit_type !== 'CICC') return false;
        const oppositeSlot = detailedSlots[slotIndex === 0 ? 1 : 0];
        const hasOtherHalf = db.prepare(`SELECT 1 FROM assignments
          WHERE service_slot_id=? AND member_id=? AND status='CONFIRMED' LIMIT 1`).get(oppositeSlot.id, occupant.member_id);
        return !hasOtherHalf;
      });
      if (!replaceable) continue;
      const replacements = occupants.filter((occupant) => occupant && occupant.member_id !== member.id);
      const requesterAlreadyOccupiesPosition = occupants.some((occupant) => occupant?.member_id === member.id);
      const emptyPositions = occupants.filter((occupant) => !occupant).length;
      // A preferência de 24h só pode trocar uma única marcação parcial quando
      // o outro turno da mesma coluna está vazio. Nunca remove duas pessoas
      // que já estejam preenchendo Dia e Noite.
      if (replacements.length > 1) continue;
      if (replacements.length === 1 && (requesterAlreadyOccupiesPosition || emptyPositions !== 1)) continue;
      if (!selected || replacements.length < selected.replacements.length) selected = { position, occupants, replacements };
    }
    if (!selected) {
      return { error: 'não há uma coluna completa livre. Uma marcação de 12h só pode ser substituída quando o outro turno da mesma coluna estiver vazio.' };
    }

    for (const replaced of selected.replacements) {
      db.prepare('DELETE FROM assignments WHERE id=?').run(replaced.id);
      audit({
        action: 'BOT_FULL_DAY_PREFERENCE',
        entityType: 'ASSIGNMENT',
        entityId: replaced.id,
        before: replaced,
        after: { replacedByMemberId: member.id },
        reason: 'Marcação de 24h da Base CICC substituiu marcação parcial de 12h'
      });
    }

    const stamp = now();
    let inserted = 0;
    for (const [index, slot] of detailedSlots.entries()) {
      const existing = ownAssignments[index];
      if (existing) {
        if (colonelBooking) saveColonelObservation(existing, displayPrefix);
        continue;
      }
      const protocol = `BOT-24H-${Date.now()}-${member.id}-${slot.id}`;
      db.prepare(`INSERT INTO assignments
        (service_slot_id,position_number,member_id,service_type,status,display_prefix,protocol,confirmed_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(slot.id, selected.position, member.id, 'EXTRAORDINARY', 'CONFIRMED', displayPrefix, protocol, stamp, stamp, stamp);
      inserted += 1;
    }
    audit({
      action: 'BOT_FULL_DAY_ASSIGNMENT',
      entityType: 'MEMBER',
      entityId: member.id,
      after: { serviceDate: detailedSlots[0].service_date, position: selected.position, inserted, replaced: selected.replacements.map((item) => item.id) },
      reason: 'Marcação de 24h pela Base CICC'
    });
    return { created: inserted, replaced: selected.replacements.length };
  })();
}

function assignMemberToSlot(member, rawSlotId, displayPrefix = null) {
  const slotId = Number(rawSlotId);
  if (!Number.isInteger(slotId) || slotId < 1) return { error: 'Informe os dias desejados. Exemplo: /marcar 04; 05 noite' };
  if (!eligible(member)) return { error: 'Sua situação atual não permite marcação. Consulte STATUS ou fale com o escalante.' };
  const waitingMessage = markingRoundWaitingMessage();
  if (waitingMessage) return { error: waitingMessage };
  const turn = currentMarkingTurn();
  if (turn && dayjs(turn.deadline_at).isBefore(dayjs())) return { error: `O prazo da vez de *${turn.rank} ${turn.operational_name}* encerrou em ${dayjs(turn.deadline_at).format('DD/MM [às] HH:mm')}. Aguarde o escalante abrir a próxima vez.` };
  if (turn && turn.member_id !== member.id) return { error: `A vez de marcação é de *${turn.rank} ${turn.operational_name}* até ${dayjs(turn.deadline_at).format('DD/MM [às] HH:mm')}. Aguarde a sua vez.` };
  return db.transaction(() => {
    const slot = db.prepare(`SELECT s.*,COUNT(a.id) AS confirmed_count FROM service_slots s LEFT JOIN assignments a ON a.service_slot_id=s.id AND a.status='CONFIRMED' WHERE s.id=? GROUP BY s.id`).get(slotId);
    if (!slot || slot.status !== 'OPEN' || slot.homologated_at) return { error: 'Esta vaga não está mais disponível.' };
    const existing = db.prepare("SELECT * FROM assignments WHERE service_slot_id=? AND member_id=? AND status='CONFIRMED'").get(slot.id, member.id);
    const colonelBooking = isColonelAssignment('EXTRAORDINARY', displayPrefix);
    if (colonelBooking && existing) {
      if (slot.service_date < dayjs().format('YYYY-MM-DD')) return { error: 'Não é possível alterar um horário já iniciado.' };
      if (existing.service_type !== 'EXTRAORDINARY') return { error: 'A indicação do coronel vale somente para serviços extras.' };
      saveColonelObservation(existing, displayPrefix);
      return { slot };
    }
    if (slot.confirmed_count >= slot.current_capacity) return { error: 'Esta vaga não está mais disponível.' };
    if (slot.service_date < dayjs().format('YYYY-MM-DD')) return { error: 'Não é possível marcar um horário já iniciado.' };
    const competency = db.prepare('SELECT current_hour_limit FROM competencies WHERE id=?').get(slot.competency_id);
    const markedHours = Number(db.prepare(`SELECT COUNT(a.id)*12 AS hours FROM assignments a JOIN service_slots s ON s.id=a.service_slot_id
      WHERE a.member_id=? AND a.status='CONFIRMED' AND a.service_type='EXTRAORDINARY'
        AND s.competency_id=?`).get(member.id, slot.competency_id).hours || 0);
    const hourLimit = memberHourLimit(member, competency);
    // O limite é somente um alerta administrativo neste momento: nunca bloqueia a marcação pelo WhatsApp.
    const unavailable = db.prepare(`SELECT 1 FROM unavailabilities WHERE member_id=? AND status='ACTIVE' AND starts_at<=? AND ends_at>=? LIMIT 1`).get(member.id, slot.ends_at, slot.starts_at);
    if (unavailable) return { error: 'Você possui uma indisponibilidade para esta data.' };
    if (existing) return { error: 'Você já está marcado neste horário.' };
    const occupiedPositions = new Set(db.prepare(`SELECT position_number FROM assignments
      WHERE service_slot_id=? AND status='CONFIRMED'`).all(slot.id).map((item) => Number(item.position_number)));
    const position = Array.from({ length: Number(slot.current_capacity) }, (_, index) => index + 1)
      .find((candidate) => !occupiedPositions.has(candidate));
    if (!position) return { error: 'Esta vaga não possui mais uma posição livre.' };
    const protocol = `BOT-${Date.now()}-${member.id}-${slot.id}`;
    db.prepare(`INSERT INTO assignments (service_slot_id,position_number,member_id,service_type,status,display_prefix,protocol,confirmed_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`).run(slot.id, position, member.id, 'EXTRAORDINARY', 'CONFIRMED', displayPrefix, protocol, now(), now(), now());
    audit({ memberId: member.id, action: 'BOT_ASSIGNMENT', entityType: 'ASSIGNMENT', entityId: protocol, after: { slotId: slot.id, position }, reason: 'Marcação por WhatsApp' });
    return { slot, protocol, markedHours: markedHours + 12, hourLimit };
  })();
}

function cancelMemberAssignment(member, rawSlotId) {
  const slotId = Number(rawSlotId);
  if (!Number.isInteger(slotId) || slotId < 1) return 'Informe o código do horário. Exemplo: /cancelar 125';
  const assignment = db.prepare(`SELECT a.id,a.service_type,s.service_date,s.period FROM assignments a JOIN service_slots s ON s.id=a.service_slot_id WHERE a.service_slot_id=? AND a.member_id=? AND a.status='CONFIRMED'`).get(slotId, member.id);
  if (!assignment) return 'Não encontrei uma marcação sua com este código.';
  if (assignment.service_type === 'ORDINARY') return 'O serviço ordinário não pode ser retirado pelo grupo. Procure o escalante para ajustar sua situação.';
  if (assignment.service_date < dayjs().format('YYYY-MM-DD')) return 'Não é possível cancelar um horário já iniciado.';
  db.prepare('DELETE FROM assignments WHERE id=?').run(assignment.id);
  audit({ memberId: member.id, action: 'BOT_CANCELLATION', entityType: 'ASSIGNMENT', entityId: assignment.id, reason: 'Cancelamento por WhatsApp' });
  return `Marcação cancelada: ${dayjs(assignment.service_date).format('DD/MM/YYYY')} — ${periodLabel(assignment.period)}.`;
}

export async function disconnectWhatsApp() {
  clearReconnectTimer();
  connection.manualDisconnect = true;
  writeSetting('whatsapp_auto_connect', '0', null);
  writeSetting('whatsapp_manual_stop', '1', null);
  const socket = connection.socket;
  connection.socket = null;
  connection.saveCreds = null;
  if (socket) await socket.end(undefined).catch(() => {});
  connection.status = 'DISCONNECTED'; connection.qrDataUrl = null; connection.qrIssued = false; connection.phoneNumber = null; connection.error = null;
  return publicStatus();
}

// Fecha o socket para reinício do processo sem apagar o vínculo nem desligar
// a reconexão automática. O QR Code só volta a ser necessário após Resetar sessão.
export async function closeWhatsAppForRestart() {
  clearReconnectTimer();
  connection.manualDisconnect = true;
  const socket = connection.socket;
  const saveCreds = connection.saveCreds;
  connection.socket = null;
  connection.saveCreds = null;
  await saveCreds?.().catch(() => {});
  await socket?.end(undefined).catch(() => {});
  connection.status = 'DISCONNECTED';
}

export async function resetWhatsAppSession() {
  clearReconnectTimer();
  connection.manualDisconnect = true;
  writeSetting('whatsapp_auto_connect', '0', null);
  writeSetting('whatsapp_manual_stop', '0', null);
  const socket = connection.socket;
  connection.socket = null;
  connection.saveCreds = null;
  if (socket) await socket.logout().catch(() => {});
  if (fs.existsSync(authDirectory)) fs.rmSync(authDirectory, { recursive: true, force: true });
  connection.status = 'DISCONNECTED';
  connection.qrDataUrl = null;
  connection.qrIssued = false;
  connection.phoneNumber = null;
  connection.error = null;
  return connectWhatsApp();
}

export async function restoreWhatsAppSession() {
  const hasSession = hasStoredWhatsAppSession();
  if (!hasSession || isManualConnectionStop()) return publicStatus();
  connection.manualDisconnect = false;
  writeSetting('whatsapp_auto_connect', '1', null);
  return connectWhatsApp({ automatic: true });
}

export async function getWhatsAppGroups() {
  if (!connection.socket || connection.status !== 'CONNECTED') throw new Error('Conecte o WhatsApp antes de carregar os grupos.');
  const groups = await connection.socket.groupFetchAllParticipating();
  return Object.values(groups).map((group) => ({ jid: group.id, name: group.subject })).sort((a, b) => a.name.localeCompare(b.name));
}

function configuredDestinations() {
  const groupJids = configuredGroupJids();
  if (!groupJids.length) throw new Error('Configure pelo menos um grupo de destino no painel.');
  if (!connection.socket || connection.status !== 'CONNECTED') throw new Error('O WhatsApp não está conectado.');
  return groupJids;
}

export async function sendWhatsAppText(text, { mentions = [] } = {}) {
  const results = [];
  for (const destination of configuredDestinations()) {
    const result = await connection.socket.sendMessage(destination, { text, mentions });
    logOutboundMessage(connection.socket, result, destination, text);
    results.push(result);
  }
  return results;
}

export async function sendWhatsAppDocument({ buffer, fileName, caption, groupJid }) {
  const configuredGroups = configuredDestinations();
  return sendGroupDocument({ socket: connection.socket, configuredGroups, groupJid, buffer, fileName, caption,
    onSent: (result, destination, text) => logOutboundMessage(connection.socket, result, destination, text) });
}
