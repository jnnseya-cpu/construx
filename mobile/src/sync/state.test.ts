import { atRisk, canTransition, LEGAL_TRANSITIONS, STATE_RULES, SYNC_STATE, worstState } from './state';

describe('the sync states', () => {
  test('a synced record is final, and only a synced one is safe to wipe', () => {
    expect(LEGAL_TRANSITIONS.SYNCED).toEqual([]);
    for (const state of SYNC_STATE) expect(STATE_RULES[state].durableOnServer).toBe(state === 'SYNCED');
  });

  test('a timeout is not a refusal: awaiting a receipt goes back to the queue, never to a draft', () => {
    expect(canTransition('AWAITING_RECEIPT', 'QUEUED')).toBe(true);
    expect(canTransition('AWAITING_RECEIPT', 'DRAFT')).toBe(false);
    expect(canTransition('UPLOADING', 'SYNCED')).toBe(false);
  });

  test('every transition names a state that exists, and every state says what a person may do', () => {
    for (const state of SYNC_STATE) {
      for (const next of LEGAL_TRANSITIONS[state]) expect(SYNC_STATE).toContain(next);
      expect(STATE_RULES[state].label.length).toBeGreaterThan(0);
    }
    for (const state of SYNC_STATE.filter((entry) => entry !== 'SYNCED')) {
      expect(STATE_RULES[state].commands.length).toBeGreaterThan(0);
    }
  });

  test('the worst state leads, and everything not on the server is counted at risk', () => {
    expect(worstState(['SYNCED', 'QUEUED', 'CONFLICT'])).toBe('CONFLICT');
    expect(worstState(['SYNCED', 'QUARANTINED', 'CONFLICT'])).toBe('QUARANTINED');
    expect(worstState([])).toBeUndefined();
    expect(atRisk(['SYNCED', 'QUEUED', 'AWAITING_RECEIPT', 'SYNCED'])).toBe(2);
  });
});
