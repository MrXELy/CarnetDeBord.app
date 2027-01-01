// Limites de lecture (garde-fou de dépense) : règle pure, testée avec vitest (limits.test.ts).
export const LIMIT_PER_PHOTO = 2;
export const LIMIT_PER_DAY = 30;
export const LIMIT_PER_MONTH = 300;

/** Débuts du jour et du mois en cours (UTC, ISO) : les lectures comptées depuis ces dates. */
export function periodStarts(now: Date): { dayStart: string; monthStart: string } {
  return {
    dayStart: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString(),
    monthStart: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString(),
  };
}

/** Message de refus si une limite est atteinte (lectures déjà faites), sinon null : la lecture peut avoir lieu. */
export function limitError(used: { photo: number; day: number; month: number }): string | null {
  if (used.photo >= LIMIT_PER_PHOTO) return `Cette photo a déjà été lue ${LIMIT_PER_PHOTO} fois.`;
  if (used.day >= LIMIT_PER_DAY) return `Limite de ${LIMIT_PER_DAY} lectures par jour atteinte.`;
  if (used.month >= LIMIT_PER_MONTH) return `Limite de ${LIMIT_PER_MONTH} lectures par mois atteinte.`;
  return null;
}
