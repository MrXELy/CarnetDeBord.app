import { describe, expect, it } from 'vitest';
import { limitError, periodStarts } from './limits';

describe('limitError', () => {
  it('laisse lire sous les limites', () => {
    expect(limitError({ photo: 1, day: 29, month: 299 })).toBeNull();
  });

  it('refuse dès qu une limite est atteinte', () => {
    expect(limitError({ photo: 2, day: 0, month: 0 })).toMatch(/photo a déjà été lue 2 fois/);
    expect(limitError({ photo: 0, day: 30, month: 30 })).toMatch(/30 lectures par jour/);
    expect(limitError({ photo: 0, day: 0, month: 300 })).toMatch(/300 lectures par mois/);
  });
});

describe('periodStarts', () => {
  it('compte depuis minuit UTC et le 1er du mois', () => {
    expect(periodStarts(new Date('2026-10-14T23:30:00Z'))).toEqual({
      dayStart: '2026-10-14T00:00:00.000Z',
      monthStart: '2026-10-01T00:00:00.000Z',
    });
  });
});
