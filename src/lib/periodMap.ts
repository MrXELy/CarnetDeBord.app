import { addDays, addHours, format, getISOWeek, isSameYear, parseISO, subDays, subMonths } from 'date-fns';
import { fr } from 'date-fns/locale';
import type { Place, TripEvent, WeekMap } from '../types';
import { monthLabel, periodKm, weekStart, workDay } from './dates';
import { periodAt, periodRange, periodTitle, type Period } from './stats';
import { keptLeg, legsByKey } from './weekMapGen';
import {
  buildStops,
  chainWeeks,
  dayColor,
  dayKey,
  dayLegs,
  GROUP_COLORS,
  periodScale,
  segmentKey,
  stopsBetween,
  stopSegments,
  stopsHash,
  type PeriodScale,
  type Stop,
} from './weekStops';

type Point = [number, number];

/** Jours choisis, inclus (« 2026-10-12 »). Un jour de travail : le dimanche à partir de 22h compte comme le lundi. */
export interface DayRange {
  from: string;
  to: string;
}

const dayOf = (date: Date) => format(date, 'yyyy-MM-dd');

/** Jours d'un mois ou d'une année des statistiques (semaines entières). */
export function daysOf(period: Period): DayRange {
  const { start, end } = periodRange(period);
  return { from: dayOf(addHours(start, 2)), to: dayOf(subDays(addHours(end, 2), 1)) };
}

export type Preset = '30j' | '3mois' | 'annee' | 'tout';

/** Raccourcis de période, jusqu'à aujourd'hui. « Cette année » commence comme dans les statistiques. */
export function presetDays(preset: Preset, events: TripEvent[], now: Date): DayRange {
  const today = workDay(now);
  const to = dayOf(today);
  switch (preset) {
    case '30j':
      return { from: dayOf(subDays(today, 29)), to };
    case '3mois':
      return { from: dayOf(addDays(subMonths(today, 3), 1)), to };
    case 'annee':
      return { from: daysOf(periodAt('annee', now)).from, to };
    case 'tout': {
      const days = events.filter((e) => !e.deleted_at).map((e) => dayKey(e.occurred_at));
      return { from: days.reduce((a, b) => (b < a ? b : a), to), to };
    }
  }
}

/** « 12 – 20 oct. 2026 », « 28 sept. – 3 oct. 2026 », « 20 déc. 2025 – 4 janv. 2026 ». */
export function daysLabel({ from, to }: DayRange): string {
  const [a, b] = [parseISO(from), parseISO(to)];
  const text = (d: Date, pattern: string) => format(d, pattern, { locale: fr });
  if (from === to) return text(a, 'd MMM yyyy');
  const start = from.slice(0, 7) === to.slice(0, 7) ? 'd' : isSameYear(a, b) ? 'd MMM' : 'd MMM yyyy';
  return `${text(a, start)} – ${text(b, 'd MMM yyyy')}`;
}

/** Ligne de la liste sous la carte : une semaine, ou un mois au-delà de 2 mois environ. */
export interface PeriodGroup {
  key: string;
  color: string;
  /** Semaine (son début), ou mois. */
  period: Period;
  /** « Sem. 42 », « oct. 26 » (image de la carte). */
  short: string;
  /** Km de ses étapes comprises dans la période. */
  km: number | null;
  /** Semaines sans itinéraires à jour. */
  outdated: number;
}

export interface PeriodMapData {
  scale: PeriodScale;
  groups: PeriodGroup[];
  /** Lieux et tracés à la couleur de leur groupe ; `routed` : au moins une semaine a ses itinéraires. */
  stops: Stop[];
  routes: { color: string; coords: Point[] }[];
  straight: { color: string; coords: Point[] }[];
  routed: boolean;
  /** Semaines à générer (toutes leurs étapes : une carte est toujours celle d'une semaine entière). */
  toGenerate: { start: Date; events: TripEvent[] }[];
  /** Trajets à calculer pour ces semaines (une demande par seconde au serveur). */
  segments: number;
  /** Étapes de la période sans position. */
  missing: TripEvent[];
  km: number | null;
  /** Pour l'animation : semaines mises bout à bout. */
  replay: ReturnType<typeof chainWeeks>;
}

/**
 * Carte de jours choisis (mois, année, période libre) : elle réutilise les itinéraires enregistrés des semaines,
 * limités aux jours demandés. `savedMap` donne la carte enregistrée d'une semaine.
 */
export function periodMap(
  all: TripEvent[],
  { from, to }: DayRange,
  savedMap: (weekStart: Date) => WeekMap | null,
  found: Map<string, Place> = new Map(),
): PeriodMapData {
  const inPeriod = (e: TripEvent) => dayKey(e.occurred_at) >= from && dayKey(e.occurred_at) <= to;
  const byWeek = new Map<number, TripEvent[]>();
  for (const e of all) {
    if (e.deleted_at) continue;
    const key = weekStart(parseISO(e.occurred_at)).getTime();
    const list = byWeek.get(key);
    if (list) list.push(e);
    else byWeek.set(key, [e]);
  }
  const weeks = [...byWeek]
    .sort(([a], [b]) => a - b)
    .map(([key, events]) => ({ start: new Date(key), events, kept: events.filter(inPeriod) }))
    .filter((w) => w.kept.length)
    .map((w) => {
      const { stops, missing } = buildStops(w.events, found);
      const saved = savedMap(w.start);
      // Carte à jour : ses itinéraires sont réutilisés tels quels.
      const upToDate = saved?.stops_hash === stopsHash(stops) ? saved : null;
      const byKey = legsByKey(saved);
      return {
        ...w,
        stops: stopsBetween(stops, from, to),
        missing: missing.filter(inPeriod),
        saved: upToDate,
        toGenerate: !upToDate && stops.length + missing.length > 0,
        segments: upToDate ? 0 : stopSegments(stops).filter((s) => !keptLeg(byKey, s, true)).length,
      };
    });

  const scale = periodScale(weeks.flatMap((w) => w.stops));
  const groupPeriod = (start: Date) => periodAt(scale === 'mois' ? 'mois' : 'semaine', start);
  const keyOf = (start: Date) => String(groupPeriod(start).anchor.getTime());
  const keys = [...new Set(weeks.map((w) => keyOf(w.start)))];
  const colorOf = (start: Date) => GROUP_COLORS[keys.indexOf(keyOf(start)) % GROUP_COLORS.length];

  const routes: PeriodMapData['routes'] = [];
  const straight: PeriodMapData['straight'] = [];
  for (const w of weeks) {
    const color = colorOf(w.start);
    const lines = dayLegs(w.stops).map((l) => ({ color, coords: l.points }));
    straight.push(...lines);
    if (!w.saved) {
      routes.push(...lines);
      continue;
    }
    // Seulement les tronçons des jours choisis (anciennes cartes, sans clé : le tracé du jour).
    const wanted = new Set(stopSegments(w.stops).map((s) => segmentKey(s)));
    for (const l of w.saved.legs) {
      if (l.day < from || l.day > to || (l.key && !wanted.has(l.key))) continue;
      routes.push({ color, coords: l.coords });
    }
  }

  const colored = weeks.map((w) => ({
    legs: w.saved?.legs ?? [],
    // Jusqu'à 7 jours, l'animation garde une couleur par jour, comme la semaine rejouée.
    stops: w.stops.map((s) => ({ ...s, color: scale === 'detail' ? dayColor(s.day) : colorOf(w.start) })),
  }));

  return {
    scale,
    groups: keys.map((key) => {
      const list = weeks.filter((w) => keyOf(w.start) === key);
      const period = groupPeriod(list[0].start);
      return {
        key,
        color: colorOf(list[0].start),
        period,
        short:
          scale === 'mois'
            ? format(period.anchor, 'MMM yy', { locale: fr })
            : `Sem. ${getISOWeek(addHours(list[0].start, 2))}`,
        km: periodKm(list.flatMap((w) => w.kept)),
        outdated: list.filter((w) => w.toGenerate).length,
      };
    }),
    stops: weeks.flatMap((w) => w.stops.map((s) => ({ ...s, color: colorOf(w.start) }))),
    routes,
    straight,
    routed: weeks.some((w) => w.saved),
    toGenerate: weeks.filter((w) => w.toGenerate).map(({ start, events }) => ({ start, events })),
    segments: weeks.reduce((sum, w) => sum + (w.toGenerate ? w.segments : 0), 0),
    missing: weeks.flatMap((w) => w.missing),
    km: periodKm(weeks.flatMap((w) => w.kept)),
    replay: chainWeeks(colored),
  };
}

/** « Environ 14 min » : une demande par seconde (1,1 s), au plus une par trajet le plus souvent. */
export function generationTime(segments: number): string {
  const seconds = segments * 1.1;
  return seconds < 60 ? 'moins d’une minute' : `environ ${Math.round(seconds / 60)} min`;
}

/** « Octobre 2026 », « Année 2026 » ; période libre : ses dates. */
export const mapTitle = (period: Period | null, days: DayRange) =>
  period ? (period.kind === 'mois' ? monthLabel(periodRange(period).start) : periodTitle(period)) : daysLabel(days);
