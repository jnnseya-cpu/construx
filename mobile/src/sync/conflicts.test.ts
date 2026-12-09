import { CONFLICT_CLASSES, conflictClass, resolvableWithoutAPerson } from './conflicts';
import { canTransition } from './state';

describe('conflict classes', () => {
  test('no machine resolves a material conflict, and none picks a winner by choice', () => {
    for (const entry of CONFLICT_CLASSES) {
      if (entry.materiality === 'MATERIAL' || entry.resolution === 'USER_CHOICE') expect(resolvableWithoutAPerson(entry)).toBe(false);
    }
    expect(resolvableWithoutAPerson(conflictClass('QUANTITY_OR_PROGRESS')!)).toBe(false);
    expect(resolvableWithoutAPerson(conflictClass('SAFETY_OR_TEST_RESULT')!)).toBe(false);
    expect(resolvableWithoutAPerson(conflictClass('APPEND_ONLY')!)).toBe(true);
  });

  test('every class lands in a state the record can reach from an answer, and says where the losing side goes', () => {
    for (const entry of CONFLICT_CLASSES) {
      const reachable = entry.nextState === 'QUEUED' || canTransition('AWAITING_RECEIPT', entry.nextState);
      expect(reachable).toBe(true);
      expect(entry.losingSide.length).toBeGreaterThan(0);
    }
    expect(new Set(CONFLICT_CLASSES.map((entry) => entry.id)).size).toBe(CONFLICT_CLASSES.length);
    expect(conflictClass('NOT_A_CLASS')).toBeUndefined();
  });

  test('a revoked project is quarantined, not uploaded', () => {
    expect(conflictClass('ACCESS_REVOKED')!.nextState).toBe('QUARANTINED');
  });
});
