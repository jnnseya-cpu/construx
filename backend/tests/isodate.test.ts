import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isoDate } from '../src/domain/commercialrisk/common.ts';

/**
 * The shared date check. `Date.parse` accepts 30 February and rolls it into
 * March, so a date is accepted only when it comes back as itself.
 */
describe('isoDate', () => {
  const refused = (value: unknown) => assert.throws(() => isoDate(value, 'on'), (error: { code?: string; message?: string }) => error.code === 'FIELD_INVALID' && /on: A real date/.test(error.message ?? ''));

  it('accepts a date that exists, including 29 February in a leap year', () => {
    assert.equal(isoDate('2026-12-31', 'on'), '2026-12-31');
    assert.equal(isoDate('2028-02-29', 'on'), '2028-02-29');
  });

  it('refuses a date that does not exist, rather than rolling it into the next month', () => {
    for (const value of ['2026-02-30', '2026-02-29', '2026-04-31', '2026-13-01', '2026-00-10', '2026-06-00']) refused(value);
  });

  it('refuses anything that is not YYYY-MM-DD', () => {
    for (const value of ['31/12/2026', '2026-12-31T00:00', '2026-1-5', '', undefined, null, 20261231]) refused(value);
  });
});
