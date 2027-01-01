export const edenioAssignmentLabel = 'Escalado pelo TC Edênio';
export const edenioAssignmentSuffix = ' (escalado pelo TC Edênio)';

export function isColonelAssignment(serviceType, observation) {
  if (serviceType !== 'EXTRAORDINARY') return false;
  const note = String(observation ?? '').normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase().trim().replace(/\s+/g, ' ');
  return note === 'escalado pelo coronel' || note === 'escalado pelo tc edenio';
}
