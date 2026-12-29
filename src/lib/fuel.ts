import { addDays } from 'date-fns';
import { odometerReadings, plateKey, type TripEvent } from '../types';
import { weekStart } from './dates';

/**
 * Consommation de gasoil.
 *
 * Seul un intervalle entre deux pleins complets donne une mesure juste : le réservoir est plein au départ
 * et à l'arrivée, donc tout ce qui a été mis entre les deux (compléments compris) a été consommé.
 * Les compléments AS24 ou DKV ne faussent rien, ils sont comptés au plein suivant.
 */

/** Plein complet : choisi à la saisie ; pour les anciennes étapes, toujours chez Doumen, jamais ailleurs. */
export const isFullTank = (e: TripEvent) => e.full_tank ?? e.station === 'Doumen';

/** Sans accents, majuscules ni tirets, pour comparer des noms de villes. */
export const plainCity = (s: string) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[-'’]/g, ' ').replace(/\s+/g, ' ').trim();

/** Villes des stations Doumen : un plein noté là y est fait d'office (station choisie à la saisie). */
const DOUMEN_CITIES = ['Saint-Loubès', 'Aimargues', 'Villeneuve-sur-Lot', 'Monteux', 'Boulazac-Isle-Manoire'].map(
  plainCity,
);
export const isDoumenCity = (city: string) => DOUMEN_CITIES.includes(plainCity(city));

/** Conso crédible d'un poids lourd (L/100 km) : en dehors, l'intervalle est écarté. */
export const MIN_RATE = 15;
export const MAX_RATE = 50;

/** Nombre de pleins récents utilisés pour la moyenne (le pistolet ne coupe jamais au même niveau). */
export const AVERAGE_COUNT = 4;

/** Trajet d'un tracteur entre deux pleins complets. */
export interface FuelInterval {
  tractor: string;
  /** Plein complet de départ, puis d'arrivée. */
  fromId: string;
  toId: string;
  start: string;
  end: string;
  fromKm: number | null;
  toKm: number | null;
  /** Litres mis après le plein de départ, plein d'arrivée compris. */
  liters: number;
  /** Raison pour laquelle l'intervalle est écarté, ou null s'il est fiable. */
  problem: string | null;
}

/** Km parcourus (0 si inconnus). */
export const intervalKm = (i: FuelInterval) => (i.fromKm != null && i.toKm != null ? i.toKm - i.fromKm : 0);

/** Conso de l'intervalle en L/100 km, ou null si les km manquent. */
export function intervalRate(i: FuelInterval): number | null {
  const km = intervalKm(i);
  return km > 0 ? (i.liters / km) * 100 : null;
}

const fuelLog = (events: TripEvent[]) =>
  events
    .filter((e) => !e.deleted_at && e.type === 'carburant')
    .sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));

/**
 * Passages à la pompe du même tracteur, du dernier plein complet avant `e` jusqu'à `e` compris
 * (frise de la fiche carburant). Vide s'il n'y a aucun plein complet avant.
 */
export function sinceLastFull(events: TripEvent[], e: TripEvent): TripEvent[] {
  const log = fuelLog(events).filter((f) => plateKey(f.tractor_plate) === plateKey(e.tractor_plate));
  const end = log.findIndex((f) => f.id === e.id);
  for (let i = end - 1; i >= 0; i--) if (isFullTank(log[i])) return log.slice(i, end + 1);
  return [];
}

/** Intervalles entre pleins complets, tracteur par tracteur, du plus ancien au plus récent. */
export function fuelIntervals(events: TripEvent[]): FuelInterval[] {
  const byTractor = new Map<string, TripEvent[]>();
  for (const e of fuelLog(events)) {
    const tractor = plateKey(e.tractor_plate);
    byTractor.set(tractor, [...(byTractor.get(tractor) ?? []), e]);
  }

  // Relevés de tous les tracteurs dans l'ordre : on voit quand j'ai quitté un camion et à quel km je l'ai retrouvé.
  const readings: Reading[] = [];
  for (const e of [...events].sort((a, b) => a.occurred_at.localeCompare(b.occurred_at))) {
    if (e.deleted_at) continue;
    if (e.type === 'changement_camion') {
      readings.push({ at: e.occurred_at, tractor: plateKey(e.prev_tractor_plate), km: e.prev_odometer_km ?? null });
    }
    readings.push({ at: e.occurred_at, tractor: plateKey(e.tractor_plate), km: e.odometer_km });
  }

  const intervals: FuelInterval[] = [];
  byTractor.forEach((list, tractor) => {
    let from: TripEvent | null = null;
    let liters = 0;
    let missingLiters = false;
    for (const e of list) {
      if (from) {
        if (e.diesel_l == null) missingLiters = true;
        else liters += e.diesel_l;
      }
      if (!isFullTank(e)) continue;
      if (from) {
        const interval: FuelInterval = {
          tractor,
          fromId: from.id,
          toId: e.id,
          start: from.occurred_at,
          end: e.occurred_at,
          fromKm: from.odometer_km,
          toKm: e.odometer_km,
          liters,
          problem: null,
        };
        const inside = readings.filter((r) => r.at >= interval.start && r.at <= interval.end);
        interval.problem = droveByOthers(tractor, inside)
          ? 'camion changé entre les deux pleins'
          : problemOf(interval, missingLiters);
        intervals.push(interval);
      }
      from = e;
      liters = 0;
      missingLiters = false;
    }
  });
  return intervals.sort((a, b) => a.end.localeCompare(b.end));
}

/** Relevé de compteur d'une étape (km inconnu : null). */
interface Reading {
  at: string;
  tractor: string;
  km: number | null;
}

/** Écart de compteur toléré entre le camion quitté et retrouvé (déplacé sur le parc, par exemple). */
export const HANDOVER_TOLERANCE_KM = 5;

/**
 * Le camion a-t-il pu rouler sans moi ? Chaque fois que je passe sur un autre tracteur
 * (étape de changement ou simple début de journée), le km en le quittant et en le retrouvant
 * doivent être connus et presque égaux ; sinon on ne peut pas savoir.
 */
function droveByOthers(tractor: string, readings: Reading[]): boolean {
  let lastKm: number | null = null;
  let away = false;
  for (const r of readings) {
    if (!r.tractor) continue; // étape sans plaque : ne dit rien
    if (r.tractor !== tractor) {
      away = true;
      continue;
    }
    if (away) {
      if (lastKm == null || r.km == null || Math.abs(r.km - lastKm) > HANDOVER_TOLERANCE_KM) return true;
      away = false;
    }
    lastKm = r.km;
  }
  return false;
}

function problemOf(i: FuelInterval, missingLiters: boolean): string | null {
  if (i.fromKm == null || i.toKm == null) return 'kilométrage manquant';
  if (i.toKm <= i.fromKm) return 'kilométrage incohérent';
  if (missingLiters) return 'litres manquants';
  const rate = intervalRate(i)!;
  if (rate < MIN_RATE || rate > MAX_RATE) return `conso improbable (${formatRate(rate)} L/100)`;
  return null;
}

/** Moyenne pondérée par les km : total des litres ÷ total des km. */
export function averageRate(intervals: FuelInterval[]): number | null {
  let liters = 0;
  let km = 0;
  for (const i of intervals) {
    if (i.problem) continue;
    liters += i.liters;
    km += intervalKm(i);
  }
  return km > 0 ? (liters / km) * 100 : null;
}

/**
 * Conso habituelle à une date : les derniers pleins fiables avant cette date, ceux d'après si aucun,
 * d'abord pour ce tracteur, sinon tous tracteurs confondus.
 */
export function recentIntervals(
  intervals: FuelInterval[],
  at: Date,
  tractor?: string,
  count = AVERAGE_COUNT,
): FuelInterval[] {
  const iso = at.toISOString();
  const pick = (list: FuelInterval[]) => {
    const before = list.filter((i) => i.end <= iso);
    return before.length ? before.slice(-count) : list.slice(0, count);
  };
  const valid = intervals.filter((i) => !i.problem);
  const own = tractor == null ? [] : pick(valid.filter((i) => i.tractor === tractor));
  return own.length ? own : pick(valid);
}

/** Bilan du gasoil sur une période (jour, semaine, mois…). */
export interface FuelReport {
  /** Litres mis dans le réservoir pendant la période. */
  bought: number;
  /** Km parcourus pendant la période. */
  km: number;
  /** Litres consommés : mesurés entre deux pleins, ou estimés avec la conso habituelle. */
  used: number | null;
  /** Km dont la consommation est mesurée ; le reste est estimé. */
  measuredKm: number;
  /** Conso de la période en L/100 km. */
  rate: number | null;
}

/**
 * Bilan sur [from, to[ : une semaine sans plein a quand même consommé.
 * Chaque km parcouru prend la conso de l'intervalle entre pleins qui le contient ;
 * les km hors intervalle fiable (depuis le dernier plein, par exemple) prennent la conso habituelle.
 */
export function fuelReport(
  events: TripEvent[],
  from: Date,
  to: Date,
  intervals: FuelInterval[] = fuelIntervals(events),
): FuelReport {
  const start = from.toISOString();
  const end = to.toISOString();
  const inPeriod = events.filter((e) => !e.deleted_at && e.occurred_at >= start && e.occurred_at < end);

  const report: FuelReport = { bought: 0, km: 0, used: 0, measuredKm: 0, rate: null };
  for (const e of inPeriod) if (e.type === 'carburant' && e.diesel_l != null) report.bought += e.diesel_l;

  // Km de la période, tracteur par tracteur : du plus petit au plus grand relevé.
  const ranges = new Map<string, [number, number]>();
  for (const { plate, km } of inPeriod.flatMap(odometerReadings)) {
    const tractor = plateKey(plate);
    const [lo, hi] = ranges.get(tractor) ?? [km, km];
    ranges.set(tractor, [Math.min(lo, km), Math.max(hi, km)]);
  }

  ranges.forEach(([lo, hi], tractor) => {
    report.km += hi - lo;
    let measured = 0;
    for (const i of intervals) {
      if (i.problem || i.tractor !== tractor) continue;
      const overlap = Math.min(hi, i.toKm!) - Math.max(lo, i.fromKm!);
      if (overlap <= 0) continue;
      measured += overlap;
      report.used! += (i.liters * overlap) / intervalKm(i);
    }
    report.measuredKm += measured;
    const rest = hi - lo - measured;
    if (rest <= 0 || report.used == null) return;
    const usual = averageRate(recentIntervals(intervals, to, tractor));
    report.used = usual == null ? null : report.used + (rest * usual) / 100;
  });

  if (report.used != null) report.used = Math.round(report.used);
  report.rate = report.used != null && report.km > 0 ? (report.used / report.km) * 100 : null;
  return report;
}

/**
 * Bilan sur tout l'historique : somme des semaines. Calculé d'un coup, il compterait du premier au dernier relevé d'un
 * tracteur, y compris les km faits par un autre chauffeur entre deux périodes où je l'ai eu.
 */
export function fuelReportByWeek(events: TripEvent[], intervals: FuelInterval[] = fuelIntervals(events)): FuelReport {
  const weeks = new Map<number, TripEvent[]>();
  for (const e of events) {
    if (e.deleted_at) continue;
    const key = weekStart(new Date(e.occurred_at)).getTime();
    const list = weeks.get(key);
    if (list) list.push(e);
    else weeks.set(key, [e]);
  }
  const total: FuelReport = { bought: 0, km: 0, used: 0, measuredKm: 0, rate: null };
  for (const [key, list] of weeks) {
    const start = new Date(key);
    const week = fuelReport(list, start, addDays(start, 7), intervals);
    total.bought += week.bought;
    total.km += week.km;
    total.measuredKm += week.measuredKm;
    total.used = total.used == null || week.used == null ? null : total.used + week.used;
  }
  total.rate = total.used != null && total.km > 0 ? (total.used / total.km) * 100 : null;
  return total;
}

export const formatRate = (rate: number) =>
  rate.toLocaleString('fr-FR', { maximumFractionDigits: 1, minimumFractionDigits: 1 });
