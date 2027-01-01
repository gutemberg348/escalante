import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client.js';
import { useMonthRollover } from '../hooks/useMonthRollover.js';
import DeleteMonthButton from '../components/DeleteMonthButton.jsx';
import ConfirmationDialog from '../components/ConfirmationDialog.jsx';
import ObservationDialog from '../components/ObservationDialog.jsx';
import ScheduleChangeNotice from '../components/ScheduleChangeNotice.jsx';
import { scheduleContext, serviceTypeLabel } from '../utils/schedule-context.js';
import { edenioAssignmentSuffix, isColonelAssignment } from '../../../shared/colonel-assignment.js';

const dateLabel = (date) => new Date(`${date}T00:00`).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', weekday: 'short' });
const periodLabel = (period) => period === 'DIURNO' ? 'Dia · 07h às 19h' : 'Noite · 19h às 07h';
const fullName = (member) => `${member.rank} ${member.operational_name}`;

export default function ScheduleManagement() {
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const [competencyId, setCompetencyId] = useState(searchParams.get('competency_id') || '');
  const [editor, setEditor] = useState(null);
  const [selectedMemberId, setSelectedMemberId] = useState('');
  const [selectedServiceType, setSelectedServiceType] = useState('EXTRAORDINARY');
  const [moving, setMoving] = useState(null);
  const [target, setTarget] = useState('');
  const [deletingMonth, setDeletingMonth] = useState(false);
  const [monthFeedback, setMonthFeedback] = useState('');
  const [removing, setRemoving] = useState(null);
  const [observing, setObserving] = useState(null);
  const [review, setReview] = useState(null);
  const [opening, setOpening] = useState(null);
  const { data: me } = useQuery({ queryKey: ['me'], queryFn: () => api.get('/auth/me').then((response) => response.data.user) });
  const { data: competencies = [] } = useQuery({ queryKey: ['competencies'], queryFn: () => api.get('/competencies').then((response) => response.data.items) });
  const generatedCompetencies = useMemo(() => competencies.filter((item) => item.generated_at), [competencies]);
  useMonthRollover(competencies, competencyId, (id) => {
    setCompetencyId(id);
    setSearchParams({ competency_id: id }, { replace: true });
  }, Boolean(editor || moving || deletingMonth || removing || observing || review || opening));
  const { data: schedule, isLoading } = useQuery({
    queryKey: ['schedule-management', competencyId],
    queryFn: () => api.get('/service-slots/manage', { params: { competency_id: competencyId } }).then((response) => response.data),
    enabled: Boolean(competencyId)
  });
  const { data: members = [] } = useQuery({
    queryKey: ['members', 'schedule-management', competencyId],
    queryFn: () => api.get('/members', { params: { competency_id: competencyId } }).then((response) => response.data.items),
    enabled: Boolean(competencyId)
  });
  const editable = ['ADMIN', 'SCHEDULER'].includes(me?.role);
  const eligibleMembers = useMemo(() => members.filter((member) => member.active
    && (member.operational_status === 'ACTIVE' || (selectedServiceType === 'EXTRAORDINARY' && ['VACATION', 'LEAVE'].includes(member.operational_status)))
    && member.authorization_status === 'AUTHORIZED'), [members, selectedServiceType]);
  const slots = schedule?.items || [];
  const days = useMemo(() => {
    const grouped = new Map();
    slots.forEach((slot) => {
      if (!grouped.has(slot.service_date)) grouped.set(slot.service_date, { date: slot.service_date });
      grouped.get(slot.service_date)[slot.period] = slot;
    });
    return [...grouped.values()];
  }, [slots]);
  const vacancies = useMemo(() => slots.flatMap((slot) => Array.from({ length: Number(slot.current_capacity) }, (_, index) => {
    const position = index + 1;
    return slot.assignments?.some((assignment) => assignment.positionNumber === position) ? [] : [{ slot, position }];
  })).flat(), [slots]);
  const destinations = useMemo(() => slots.flatMap((slot) => Array.from({ length: Number(slot.current_capacity) }, (_, index) => {
    const position = index + 1;
    return { slot, position, assignment: slot.assignments?.find((item) => item.positionNumber === position) || null };
  })), [slots]);
  const selectedDestination = destinations.find(({ slot, position }) => `${slot.id}:${position}` === target);

  useEffect(() => {
    if (!generatedCompetencies.length || generatedCompetencies.some((item) => String(item.id) === competencyId)) return;
    const today = new Date();
    const current = generatedCompetencies.find((item) => item.year === today.getFullYear() && item.month === today.getMonth() + 1);
    const nextId = String((current || generatedCompetencies[0]).id);
    setCompetencyId(nextId);
    setSearchParams({ competency_id: nextId }, { replace: true });
  }, [generatedCompetencies, competencyId, setSearchParams]);

  const refresh = () => Promise.all(['schedule-management', 'slots', 'members', 'dashboard', 'slot-confirmations', 'pdf-columns'].map((key) => queryClient.invalidateQueries({ queryKey: [key] })));
  const openPosition = useMutation({
    mutationFn: ({ slot, position, competencyId: monthId, action = 'open' }) => api.post(`/service-slots/${slot.id}/positions/${position}/${action}`, { competencyId: monthId }),
    onSuccess: async (response, context) => {
      queryClient.setQueryData(['schedule-management', String(context.competencyId)], (current) => current ? { ...current,
        items: current.items.map((slot) => slot.id === context.slot.id ? { ...slot, ...response.data.item } : slot)
      } : current);
      setOpening(null);
      const closing = context.action === 'close';
      const affected = (closing ? response.data.closedPositions : response.data.openedPositions)
        .filter((position) => position !== context.position);
      const extra = affected.length ? ` ${closing ? 'Também fechou' : 'Também abriu'} neste turno: ${affected.map((position) => `${position}ª`).join(', ')}.` : '';
      setMonthFeedback(`${scheduleContext(context.month, context.slot, context.position)}: vaga ${closing ? 'fechada' : 'aberta'}.${extra}`);
      await refresh();
    },
    onError: (error) => { if (error.response?.status === 409) refresh(); }
  });
  const saveObservation = useMutation({
    mutationFn: ({ assignment, displayPrefix }) => api.patch(`/service-slots/assignments/${assignment.id}/observation`, { displayPrefix, expectedUpdatedAt: assignment.updatedAt }),
    onSuccess: async (response, { assignment, displayPrefix, context }) => {
      queryClient.setQueryData(['schedule-management', competencyId], (current) => current ? { ...current,
        items: current.items.map((slot) => ({ ...slot, assignments: slot.assignments.map((item) => item.id === assignment.id
          ? { ...item, displayPrefix: response.data.item.display_prefix, updatedAt: response.data.item.updated_at } : item) }))
      } : current);
      setObserving(null);
      setMonthFeedback(`${scheduleContext(context.month, context.slot, context.position)}: ${displayPrefix ? 'observação registrada' : 'observação removida'}.`);
      await refresh();
    },
    onError: (error) => { if (error.response?.status === 409) refresh(); }
  });
  const savePosition = useMutation({
    mutationFn: ({ slotId, position, memberId, serviceType }) => api.put(`/service-slots/${slotId}/positions/${position}`, { memberId, serviceType }),
    onSuccess: (_response, { context }) => { setMonthFeedback(`${scheduleContext(context.month, context.slot, context.position)}: militar atualizado · ${serviceTypeLabel(context.payload.serviceType)}.`); refresh(); setReview(null); setEditor(null); setSelectedMemberId(''); }
  });
  const moveAssignment = useMutation({
    mutationFn: ({ assignmentId, targetSlotId, targetPosition }) => api.post(`/service-slots/assignments/${assignmentId}/move`, { targetSlotId, targetPosition }),
    onSuccess: (_response, { context }) => { setMonthFeedback(`${scheduleContext(context.month, context.destination.slot, context.destination.position)}: serviço remanejado. Tipo preservado: ${serviceTypeLabel(context.assignment.serviceType)}.`); refresh(); setReview(null); setMoving(null); setTarget(''); }
  });
  const changeServiceType = useMutation({
    mutationFn: ({ assignmentId, serviceType }) => api.patch(`/service-slots/assignments/${assignmentId}/type`, { serviceType }),
    onSuccess: (_response, { context }) => { setMonthFeedback(`${scheduleContext(context.month, context.slot, context.position)}: tipo alterado de ${serviceTypeLabel(context.assignment.serviceType)} para ${serviceTypeLabel(context.payload.serviceType)}.`); setReview(null); return refresh(); }
  });
  const removePosition = useMutation({
    mutationFn: ({ slot, position }) => api.put(`/service-slots/${slot.id}/positions/${position}`, { memberId: null }),
    onSuccess: async (_response, { slot, position, month }) => {
      // Reflect the empty position immediately, keeping every other position intact.
      queryClient.setQueryData(['schedule-management', competencyId], (current) => current ? { ...current,
        items: current.items.map((item) => item.id === slot.id ? { ...item, assignments: item.assignments.filter((assignment) => assignment.positionNumber !== position) } : item)
      } : current);
      setRemoving(null);
      setMonthFeedback(`${scheduleContext(month, slot, position)}: militar retirado. A vaga ficou aberta.`);
      await refresh();
    }
  });

  const openEditor = (slot, position, assignment = null) => {
    savePosition.reset();
    setEditor({ slot, position, assignment, month: schedule.competency.name });
    setSelectedMemberId(assignment ? String(assignment.memberId) : '');
    setSelectedServiceType(assignment?.serviceType || 'EXTRAORDINARY');
  };
  const submitEditor = () => {
    if (!editor || !selectedMemberId) return;
    const member = members.find((item) => String(item.id) === selectedMemberId);
    setReview({ ...editor, kind: 'SAVE', member,
      payload: { slotId: editor.slot.id, position: editor.position, memberId: Number(selectedMemberId), serviceType: selectedServiceType, assignment: editor.assignment } });
  };
  const removeAssignment = (slot, position, assignment) => {
    removePosition.reset();
    setRemoving({ slot, position, assignment, month: schedule.competency.name });
  };
  const downloadPdf = async () => {
    const response = await api.get('/service-slots/pdf', { params: { competency_id: competencyId }, responseType: 'blob' });
    const url = URL.createObjectURL(new Blob([response.data], { type: 'application/pdf' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `escala-${schedule?.competency?.year}-${String(schedule?.competency?.month).padStart(2, '0')}.pdf`;
    link.click();
    URL.revokeObjectURL(url);
  };
  const actionError = savePosition.error || moveAssignment.error || changeServiceType.error;
  const reviewMutation = review?.kind === 'SAVE' ? savePosition : review?.kind === 'MOVE' ? moveAssignment : changeServiceType;
  const actionPending = savePosition.isPending || moveAssignment.isPending || changeServiceType.isPending || removePosition.isPending || saveObservation.isPending || openPosition.isPending;

  return <>
    <header className="page-header"><div><span className="eyebrow">ADMINISTRAÇÃO DA ESCALA</span><h1>Gerenciar escala</h1><p>Edite a planilha mensal: inclua, troque, mova ou retire militares de qualquer vaga aberta.</p></div>
      <div className="month-toolbar-actions"><button type="button" className="secondary-button" disabled={!competencyId} onClick={downloadPdf}>Baixar PDF da escala</button>
        {editable && <DeleteMonthButton competencyId={competencyId} onOpenChange={setDeletingMonth} onDeleted={(id, message) => {
          setCompetencyId(id); setSearchParams(id ? { competency_id: id } : {}, { replace: true }); setMonthFeedback(message);
        }} />}</div>
    </header>

    <section className="panel schedule-manager-filter"><div><span className="eyebrow">MÊS DA ESCALA</span><h2>{schedule?.competency?.name || 'Selecione o mês'}</h2><p>Somente meses já gerados aparecem aqui. O PDF usa o mesmo layout encaminhado pelo WhatsApp.</p></div><label>Competência<select disabled={!generatedCompetencies.length || actionPending || Boolean(removing || editor || moving || deletingMonth || observing || review || opening)} value={competencyId} onChange={(event) => { const id = event.target.value; setCompetencyId(id); setSearchParams({ competency_id: id }, { replace: true }); }}>{!generatedCompetencies.length && <option value="">Nenhum mês gerado</option>}{generatedCompetencies.map((competency) => <option key={competency.id} value={competency.id}>{competency.name}</option>)}</select></label></section>

    {!editable && <p className="error">Seu perfil pode consultar a escala e baixar o PDF, mas as alterações são restritas a administradores e escalantes.</p>}
    {monthFeedback && <p className="success" role="status">{monthFeedback}</p>}
    {!generatedCompetencies.length && <section className="panel"><p>Nenhum mês gerado. Use Gestão do mês para gerar a escala desejada.</p></section>}
    {actionError && <p className="error schedule-manager-feedback">{actionError.response?.data?.message || 'Não foi possível atualizar a escala.'}</p>}
    {isLoading && <section className="panel"><p className="modal-copy">Carregando planilha...</p></section>}
    {competencyId && !isLoading && <section className="roster-calendar" aria-label="Calendário da escala">
      <div className="roster-toolbar"><div><span className="eyebrow">CALENDÁRIO DA ESCALA</span><h2>{schedule?.competency?.name}</h2><p>{vacancies.length} vagas livres · Confira a data e o turno antes de alterar.</p></div>
        <label>Ir para o dia<select value="" disabled={!days.length} onChange={(event) => {
          const dayHeading = document.getElementById(`roster-day-${event.target.value}`);
          dayHeading?.scrollIntoView({ block: 'start' });
          dayHeading?.focus({ preventScroll: true });
        }}><option value="">Escolha uma data</option>{days.map((day) => <option value={day.date} key={day.date}>{dateLabel(day.date)}</option>)}</select></label>
      </div>
      <div className="roster-days">
        {days.map((day) => {
          const hasFifth = [day.DIURNO, day.NOTURNO].some((slot) =>
            slot?.current_capacity >= 5 || slot?.assignments?.some((assignment) => assignment.positionNumber === 5));
          const columns = hasFifth ? [1, 2, 3, 4, 5] : [1, 2, 3, 4];
          return <section className="roster-day" key={day.date} aria-labelledby={`roster-day-${day.date}`}>
          <h3 className="roster-date" id={`roster-day-${day.date}`} tabIndex={-1}>
            <time dateTime={day.date}>{day.date.slice(8, 10)}<span>/{day.date.slice(5, 7)}</span></time>
            <span className="roster-date-detail"><strong>{new Date(`${day.date}T00:00`).toLocaleDateString('pt-BR', { weekday: 'long' })}</strong><span>{new Date(`${day.date}T00:00`).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' })}</span></span>
          </h3>
          <div className={`roster-columns${hasFifth ? ' has-fifth-column' : ''}`}>
          {columns.map((position) => <section className="roster-column" key={position} aria-label={`${position}ª coluna de ${dateLabel(day.date)}`}>
            <h4 className="roster-column-title">{position}ª coluna</h4>
            <div className="roster-column-shifts">{['DIURNO', 'NOTURNO'].map((period) => {
            const slot = day[period];
            if (!slot) return null;
            const isDay = period === 'DIURNO';
            const assignment = slot.assignments?.find((item) => item.positionNumber === position);
            const locked = !assignment && position > Number(slot.current_capacity);
            if (position === 5 && locked) return null;
            const canOpen = slot.status === 'OPEN' && !slot.homologated_at && schedule.competency.status !== 'HOMOLOGATED';
            return <section className={`roster-shift ${isDay ? 'roster-shift-day' : 'roster-shift-night'}`} key={slot.id} aria-label={`${dateLabel(day.date)} · ${periodLabel(period)}`}>
              <div className="roster-shift-heading"><span className="roster-shift-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{isDay ? <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" /></> : <path d="M20.8 13.2A9 9 0 0 1 10.8 3.1 9 9 0 1 0 20.8 13.2Z" />}</svg></span><h5>{isDay ? 'Dia' : 'Noite'}<span>{isDay ? '07h às 19h' : '19h às 07h'}{!isDay && <small>do dia seguinte</small>}</span></h5></div>
              <ScheduleCell slot={slot} position={position} assignment={assignment} locked={locked} editable={editable} actionPending={actionPending}
                  canOpen={canOpen}
                  onOpen={() => { openPosition.reset(); setOpening({ slot, position, month: schedule.competency.name, competencyId: Number(competencyId) }); }}
                  onClose={() => { openPosition.reset(); setOpening({ slot, position, month: schedule.competency.name, competencyId: Number(competencyId), action: 'close' }); }}
                  onAdd={() => openEditor(slot, position)} onReplace={() => openEditor(slot, position, assignment)}
                  onMove={() => { moveAssignment.reset(); setMoving({ slot, position, assignment, month: schedule.competency.name }); setTarget(''); }} onRemove={() => removeAssignment(slot, position, assignment)}
                  onObservation={() => { saveObservation.reset(); setObserving({ slot, position, assignment, month: schedule.competency.name }); }}
                  onToggleType={() => { changeServiceType.reset(); setReview({ kind: 'TYPE', slot, position, assignment, month: schedule.competency.name,
                    payload: { assignmentId: assignment.id, assignment, serviceType: assignment.serviceType === 'ORDINARY' ? 'EXTRAORDINARY' : 'ORDINARY' } }); }} typePending={changeServiceType.isPending} />
              {position === 4 && slot.current_capacity < 5 && editable && canOpen && <button type="button" className="table-button" disabled={actionPending}
                onClick={() => { openPosition.reset(); setOpening({ slot, position: 5, month: schedule.competency.name, competencyId: Number(competencyId) }); }}>Abrir 5ª coluna</button>}
            </section>;
            })}</div>
          </section>)}</div>
        </section>;
        })}</div>
      {!days.length && <p className="empty-table">Não há horários preparados neste mês.</p>}
    </section>}

    {opening && <ConfirmationDialog title={opening.action === 'close' ? 'Fechar esta vaga?' : 'Abrir esta vaga?'} destructive={false}
      pending={openPosition.isPending} pendingLabel="Salvando…" confirmLabel={opening.action === 'close' ? 'Fechar vaga' : 'Abrir vaga'} onClose={() => setOpening(null)}
      onConfirm={() => openPosition.mutate(opening)} error={openPosition.error ? openPosition.error.response?.data?.message || 'Não foi possível alterar a vaga. Tente novamente.' : ''}>
      <ScheduleChangeNotice month={opening.month} slot={opening.slot} position={opening.position} />
      {opening.action === 'close' ? <>
        <p>A vaga vazia ficará trancada somente nesta data e neste turno.</p>
        {opening.position < Number(opening.slot.current_capacity) && <p>As colunas seguintes também serão fechadas neste turno. Todas as vagas afetadas precisam estar vazias.</p>}
      </> : <>
        <p>A vaga será liberada somente nesta data e neste turno. Depois, use <strong>Adicionar</strong> para escolher o militar.</p>
        {opening.position > Number(opening.slot.current_capacity) + 1 && <p>A abertura também inclui as colunas anteriores que estiverem fechadas neste turno.</p>}
      </>}
    </ConfirmationDialog>}

    {observing && <ObservationDialog assignment={observing.assignment} members={members} pending={saveObservation.isPending}
      contextLabel={scheduleContext(observing.month, observing.slot, observing.position)}
      error={saveObservation.error ? saveObservation.error.response?.data?.message || 'Não foi possível salvar a observação.' : ''}
      onClose={() => setObserving(null)} onSave={(displayPrefix) => saveObservation.mutate({ assignment: observing.assignment, displayPrefix, context: observing })} />}

    {removing && <ConfirmationDialog title={`Retirar ${removing.assignment.rank} ${removing.assignment.operationalName}?`}
      pending={removePosition.isPending} pendingLabel="Retirando…" confirmLabel="Retirar desta vaga" onClose={() => setRemoving(null)}
      onConfirm={() => removePosition.mutate(removing)} error={removePosition.error ? removePosition.error.response?.data?.message || 'Não foi possível retirar o militar. Tente novamente.' : ''}>
      <ScheduleChangeNotice month={removing.month} slot={removing.slot} position={removing.position}><p>{serviceTypeLabel(removing.assignment.serviceType)}</p></ScheduleChangeNotice>
      <p>Somente esta marcação será retirada. A coluna ficará vaga e os outros militares continuarão nas mesmas colunas.</p>
    </ConfirmationDialog>}

    {editor && <div className="modal-backdrop" role="presentation"><section className="edit-modal schedule-action-modal" role="dialog" aria-modal="true" aria-label="Definir militar da vaga"><div className="modal-header"><div><span className="eyebrow">{editor.assignment ? 'TROCAR MILITAR' : 'PREENCHER VAGA'}</span><h2>{dateLabel(editor.slot.service_date)} · {periodLabel(editor.slot.period)} · Coluna {editor.position}</h2></div><button className="close-button" onClick={() => setEditor(null)} aria-label="Fechar">×</button></div>
      <ScheduleChangeNotice month={editor.month} slot={editor.slot} position={editor.position} />
      <p className="modal-copy">{editor.assignment ? `Substitui ${editor.assignment.rank} ${editor.assignment.operationalName}.` : 'Escolha um militar ativo e autorizado para confirmar nesta vaga.'}</p>
      <div className="schedule-editor-fields"><label>Militar<select autoFocus value={selectedMemberId} onChange={(event) => setSelectedMemberId(event.target.value)}><option value="">Selecione um militar</option>{eligibleMembers.map((member) => <option value={member.id} key={member.id}>{fullName(member)} · {member.monthly_hours || 0}h</option>)}</select></label><label>Tipo do serviço<select value={selectedServiceType} onChange={(event) => setSelectedServiceType(event.target.value)}><option value="ORDINARY">Ordinário</option><option value="EXTRAORDINARY">Extra</option></select></label></div>
      {editor.assignment && editor.assignment.serviceType !== selectedServiceType && <p className="service-type-warning" role="status">Você escolheu mudar de {serviceTypeLabel(editor.assignment.serviceType)} para {serviceTypeLabel(selectedServiceType)}. Isso altera a cor e a contagem de horas extras.</p>}
      <div className="form-actions"><button type="button" className="secondary-button" onClick={() => setEditor(null)}>Cancelar</button><button type="button" disabled={!selectedMemberId || savePosition.isPending} onClick={submitEditor}>Revisar alteração</button></div>
    </section></div>}

    {moving && <div className="modal-backdrop" role="presentation"><section className="edit-modal schedule-action-modal" role="dialog" aria-modal="true" aria-label="Mover ou trocar coluna"><div className="modal-header"><div><span className="eyebrow">MOVER OU TROCAR POSIÇÃO</span><h2>{moving.assignment.rank} {moving.assignment.operationalName}</h2></div><button className="close-button" onClick={() => setMoving(null)} aria-label="Fechar">×</button></div>
      <ScheduleChangeNotice month={moving.month} slot={moving.slot} position={moving.position}><p>Origem · {serviceTypeLabel(moving.assignment.serviceType)}</p></ScheduleChangeNotice>
      <p className="modal-copy">Se o destino estiver ocupado, os dois militares trocarão de coluna. O tipo de cada serviço será preservado.</p>
      <label>Coluna de destino<select autoFocus value={target} onChange={(event) => setTarget(event.target.value)}><option value="">Selecione uma coluna</option>{destinations.filter(({ slot, position }) => slot.id !== moving.slot.id || position !== moving.position).map(({ slot, position, assignment }) => <option value={`${slot.id}:${position}`} key={`${slot.id}:${position}`}>{dateLabel(slot.service_date)} · {periodLabel(slot.period)} · coluna {position} · {assignment ? `trocar com ${assignment.rank} ${assignment.operationalName}` : 'vaga livre'}</option>)}</select></label>
      <div className="form-actions"><button type="button" className="secondary-button" onClick={() => setMoving(null)}>Cancelar</button><button type="button" disabled={!target || moveAssignment.isPending} onClick={() => {
        if (!selectedDestination) return;
        const [targetSlotId, targetPosition] = target.split(':').map(Number);
        setReview({ ...moving, kind: 'MOVE', destination: selectedDestination, payload: { assignmentId: moving.assignment.id, targetSlotId, targetPosition } });
      }}>Revisar alteração</button></div>
    </section></div>}
    {review && <ConfirmationDialog title={review.kind === 'TYPE' ? 'Confirmar mudança de tipo?' : review.kind === 'MOVE' ? 'Confirmar remanejamento?' : 'Confirmar alteração da escala?'}
      destructive={false} pending={reviewMutation.isPending} pendingLabel="Salvando…" confirmLabel="Confirmar alteração" onClose={() => setReview(null)}
      onConfirm={() => reviewMutation.mutate({ ...review.payload, context: review })} error={reviewMutation.error?.response?.data?.message || (reviewMutation.error ? 'Não foi possível salvar a alteração.' : '')}>
      <ScheduleChangeNotice month={review.month} slot={review.slot} position={review.position} />
      <p><strong>{review.kind === 'SAVE' ? `${review.member.rank} ${review.member.operational_name}` : `${review.assignment.rank} ${review.assignment.operationalName}`}</strong></p>
      {review.kind === 'SAVE' && <p>{review.assignment ? `Substitui ${review.assignment.rank} ${review.assignment.operationalName}.` : 'Nova marcação.'}<br />Tipo escolhido: <strong>{serviceTypeLabel(review.payload.serviceType)}</strong>.</p>}
      {review.kind === 'MOVE' && <><p>Destino:</p><ScheduleChangeNotice month={review.month} slot={review.destination.slot} position={review.destination.position} />
        <p>{review.destination.assignment ? `Trocará de lugar com ${review.destination.assignment.rank} ${review.destination.assignment.operationalName}.` : 'O destino está vago.'} Os tipos de serviço permanecem iguais.</p></>}
      {(review.kind === 'TYPE' || (review.kind === 'SAVE' && review.assignment && review.assignment.serviceType !== review.payload.serviceType)) && <p className="service-type-warning">
        <strong>{serviceTypeLabel(review.assignment.serviceType)} → {serviceTypeLabel(review.payload.serviceType)}</strong><br />
        {review.payload.serviceType === 'EXTRAORDINARY' ? 'Este turno passará a contar 12 horas extras.' : 'Este turno deixará de contar como extra.'}
      </p>}
      <p>Confira o mês e a data acima. A alteração vale somente para os serviços informados.</p>
    </ConfirmationDialog>}
  </>;
}

function ScheduleCell({ slot, position, assignment, locked, editable, canOpen, onOpen, onClose, onAdd, onReplace, onMove, onRemove, onToggleType, onObservation, typePending, actionPending }) {
  if (locked) return <div className="roster-position is-locked"><strong>Trancada</strong>{editable && canOpen && <button type="button" className="roster-action roster-open" disabled={actionPending} onClick={onOpen}
    aria-label={`Abrir vaga da ${position}ª coluna, ${periodLabel(slot.period)}, ${dateLabel(slot.service_date)}`}>Abrir vaga</button>}</div>;
  if (!assignment) return <div className="roster-position is-vacant"><strong>Vaga livre</strong>{editable && <div className="roster-vacancy-actions">
    <button type="button" className="roster-action roster-add" disabled={actionPending} onClick={onAdd}>+ Adicionar</button>
    {canOpen && position >= 3 && <button type="button" className="roster-action roster-close" disabled={actionPending} onClick={onClose}
      aria-label={`Fechar vaga da ${position}ª coluna, ${periodLabel(slot.period)}, ${dateLabel(slot.service_date)}`}>Fechar vaga</button>}
  </div>}</div>;
  const extraAssignment = assignment.serviceType === 'EXTRAORDINARY';
  const colonelExtra = isColonelAssignment(assignment.serviceType, assignment.displayPrefix);
  const style = colonelExtra ? 'is-colonel-extra' : extraAssignment ? 'is-extra' : '';
  const observation = colonelExtra ? edenioAssignmentSuffix : assignment.displayPrefix ? ` (${assignment.displayPrefix})` : '';
  return <div className={`roster-position is-occupied ${style}`}>
    <div className="roster-position-heading"><span className={`roster-service-type ${style}`}>{extraAssignment ? 'Extra' : 'Ordinário'}</span></div>
    <strong className="roster-member-name">{assignment.rank} {assignment.operationalName}{observation}</strong>
    {editable && <div className="roster-actions">
      <button type="button" className="roster-action roster-replace" disabled={actionPending} aria-label={`Trocar militar da ${position}ª coluna, ${periodLabel(slot.period)}, ${dateLabel(slot.service_date)}`} onClick={onReplace}>Trocar</button>
      <button type="button" className="roster-action" disabled={actionPending} onClick={onMove}>Mover</button>
      <button type="button" className="roster-action" disabled={typePending || actionPending} onClick={onToggleType}>Mudar tipo</button>
      <button type="button" className="roster-action roster-remove" disabled={actionPending} aria-label={`Retirar ${assignment.rank} ${assignment.operationalName} da ${position}ª coluna de ${dateLabel(slot.service_date)}, ${slot.period === 'DIURNO' ? 'dia' : 'noite'}`} onClick={onRemove}>Retirar</button>
      <button type="button" className="roster-action roster-observation" disabled={actionPending || slot.status !== 'OPEN' || Boolean(slot.homologated_at)} onClick={onObservation} aria-label={`Observação de ${assignment.rank} ${assignment.operationalName}, ${position}ª coluna, ${periodLabel(slot.period)}, ${dateLabel(slot.service_date)}`}>Observação</button>
    </div>}
  </div>;
}
