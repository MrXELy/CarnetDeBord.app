import type { MapLeg, MapWaypoint, Place, TripEvent, WeekMap } from '../types';
import { resolveCity } from './geo';
import { orderWaypoints, routeOptions, routeVia, simplify, type RouteOption } from './route';
import type { EventStore } from './sync';
import {
  buildStops,
  closestRoute,
  distanceKm,
  segmentKey,
  stopSegments,
  stopsHash,
  type StopSegment,
} from './weekStops';

type Point = [number, number];

/** Trajet habituel : départ et arrivée à moins de 500 m de ceux d'un trajet corrigé à la main. */
const HABIT_PLACE_KM = 0.5;
/** Écart toléré entre les km au compteur d'un trajet habituel et ceux du trajet : 3 km, ou 5 % sur les longs trajets. */
const habitTolerance = (odo: number) => Math.max(3, odo * 0.05);
/** Passage habituel : point à moins de 10 km de l'itinéraire normal (et à 10 km de deux passages concurrents). */
const PASS_NEAR_KM = 10;
/** Passage habituel ignoré s'il est collé au départ ou à l'arrivée. */
const PASS_END_KM = 5;
/** Itinéraire par les passages habituels refusé s'il dépasse de plus de 10 % le plus rapide (zigzag, demi-tour). */
const PASS_MAX_DETOUR = 1.1;

/** Identifiant fixe de la carte d'une semaine : une seule carte par semaine, même sur deux appareils. */
export function weekMapId(userId: string, start: Date): string {
  const text = `${userId}|${start.toISOString()}`;
  let hex = '';
  for (let seed = 1; hex.length < 32; seed++) {
    let h = 2166136261 ^ seed;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    hex += (h >>> 0).toString(16).padStart(8, '0');
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Calcule et enregistre la carte d'une semaine :
 * 1. ville retrouvée pour les étapes sans position (centre de la commune) ;
 * 2. itinéraires, tronçon par tronçon : parmi ceux proposés, le plus proche des km relevés au compteur
 *    (un itinéraire choisi à la main est gardé, sans nouveau calcul) ;
 * 3. enregistrement : la carte s'affichera ensuite sans aucun calcul, sur tous les appareils.
 * `onlyChanged` : seuls les tronçons nouveaux ou modifiés sont recalculés (voir `keptLeg`).
 * `found` est complétée avec les villes retrouvées. Lève une erreur si un itinéraire est indisponible,
 * ou si `signal` est annulé (fenêtre fermée : plus de demandes aux serveurs publics).
 */
export async function generateWeekMap(
  store: EventStore,
  start: Date,
  events: TripEvent[],
  found: Map<string, Place>,
  onProgress: (message: string) => void,
  signal?: AbortSignal,
  onlyChanged = false,
): Promise<void> {
  const { missing } = buildStops(events, found);
  const toFind = missing.filter((e) => e.city.trim() && !found.has(e.id));
  for (const [i, e] of toFind.entries()) {
    signal?.throwIfAborted();
    onProgress(`Recherche des villes sans position (${i + 1}/${toFind.length})…`);
    const place = await resolveCity(e.city, e.department);
    if (place?.lat != null && place.lon != null) {
      found.set(e.id, place);
      store.completePlace(e.id, place); // enregistrée : pas de nouvelle recherche la prochaine fois
    }
  }

  const stops = buildStops(events, found).stops;
  const segments = stopSegments(stops);
  const previous = store.weekMap(start);
  const byKey = legsByKey(previous);
  const maps = store.allWeekMaps();
  const legs: MapLeg[] = [];
  for (const [i, segment] of segments.entries()) {
    const key = segmentKey(segment);
    const kept = keptLeg(byKey, segment, onlyChanged);
    if (kept) {
      legs.push({ ...kept, day: segment.day });
      continue;
    }
    const from: Point = [segment.from.lat, segment.from.lon];
    const to: Point = [segment.to.lat, segment.to.lon];
    const habit = habitualTrip(maps, from, to, segment.odometerKm);
    if (habit) {
      legs.push(habitLegOf(segment.day, key, segment.odometerKm, habit, from, to));
      continue;
    }
    onProgress(`Calcul des itinéraires (${i + 1}/${segments.length})…`);
    const options = await routeOptions(from, to, signal);
    if (!options) throw new Error('Itinéraire indisponible');
    legs.push(await withPassages(maps, segment, key, options, signal));
  }

  store.saveWeekMap({
    id: previous?.id ?? weekMapId(store.userId, start),
    week_start: start.toISOString(),
    stops_hash: stopsHash(stops),
    legs,
    generated_at: new Date().toISOString(),
    updated_at: '',
    deleted_at: null,
  });
}

/**
 * Tronçon calculé : l'itinéraire le plus proche du compteur, parmi ceux proposés et celui qui passe par les
 * passages habituels proches de la route (une demande de plus, seulement s'il y en a). Sans relevé du compteur,
 * les passages habituels l'emportent.
 */
async function withPassages(
  maps: WeekMap[],
  segment: StopSegment,
  key: string,
  options: RouteOption[],
  signal?: AbortSignal,
): Promise<MapLeg> {
  const from: Point = [segment.from.lat, segment.from.lon];
  const to: Point = [segment.to.lat, segment.to.lon];
  const odo = segment.odometerKm;
  const passes = habitualPasses(maps, from, to, options[0]);
  const found = passes.length
    ? await routeVia(
        from,
        to,
        passes.map((w) => ({ at: [w.lat, w.lon], radius: w.radius })),
        'centre',
        signal,
      )
    : null;
  if (found && found.km <= options[0].km * PASS_MAX_DETOUR) {
    const best = odo == null ? found : closestRoute([...options, found], odo);
    if (best === found) return { ...routeLegOf(segment.day, key, found, odo), habit: 'pass', waypoints: passes };
  }
  return routeLegOf(segment.day, key, closestRoute(options, odo), odo);
}

/** Cartes de la plus récente à la plus ancienne. */
const byRecency = (maps: WeekMap[]) => [...maps].sort((a, b) => Date.parse(b.week_start) - Date.parse(a.week_start));

/** Départ et arrivée d'un tronçon enregistré, lus dans sa clé (voir `segmentKey`). */
function keyEnds(key: string): [Point, Point] {
  const [from, to] = key.split('>').map((p) => p.split(',').map(Number) as Point);
  return [from, to];
}

/** Même trajet, dans le même sens : départ et arrivée à moins de 500 m. */
function sameEnds(key: string, from: Point, to: Point): boolean {
  const [a, b] = keyEnds(key);
  return distanceKm(a, from) <= HABIT_PLACE_KM && distanceKm(b, to) <= HABIT_PLACE_KM;
}

/**
 * Trajet habituel : un itinéraire choisi à la main (toutes semaines) aux mêmes lieux, dans le même sens, dont les
 * km au compteur (sinon la longueur) sont proches de ceux de ce trajet. Le plus proche du compteur, sinon le plus
 * récent. Un détour du jour (compteur trop différent) n'en trouve pas : l'itinéraire est alors calculé.
 */
export function habitualTrip(maps: WeekMap[], from: Point, to: Point, odo: number | null): MapLeg | undefined {
  let best: MapLeg | undefined;
  let bestGap = Infinity;
  for (const map of byRecency(maps)) {
    for (const leg of [...map.legs].reverse()) {
      if (!leg.manual || !leg.key || leg.km == null || !sameEnds(leg.key, from, to)) continue;
      // Compteur contre compteur (km relevés quand il a été choisi) : Valhalla s'écarte souvent de 5 à 8 % d'un camion.
      const gap = odo == null ? 0 : Math.abs((leg.odo ?? leg.km) - odo);
      if (odo != null && gap > habitTolerance(odo)) continue;
      if (gap < bestGap) [best, bestGap] = [leg, gap];
    }
  }
  return best;
}

/** Tronçon repris d'un trajet habituel : son tracé, recollé aux lieux de ce trajet (à 500 m près). */
function habitLegOf(day: string, key: string, odo: number | null, habit: MapLeg, from: Point, to: Point): MapLeg {
  return {
    day,
    key,
    km: habit.km,
    odo,
    coords: [from, ...habit.coords.slice(1, -1), to],
    habit: 'trip',
    ...(habit.via && { via: habit.via }),
    ...(habit.waypoints?.length && { waypoints: habit.waypoints }),
  };
}

/**
 * Passages habituels d'un trajet : points placés à la main sur d'autres trajets (toutes semaines), à moins de
 * 10 km de l'itinéraire normal et pas collés au départ ou à l'arrivée, rangés du départ vers l'arrivée.
 * Deux passages concurrents (à moins de 10 km, venus de trajets différents) : le plus récent l'emporte.
 */
export function habitualPasses(maps: WeekMap[], from: Point, to: Point, route: RouteOption): MapWaypoint[] {
  const kept: { w: MapWaypoint; leg: MapLeg; at: Point }[] = [];
  for (const map of byRecency(maps)) {
    for (const leg of [...map.legs].reverse()) {
      if (!leg.manual) continue;
      for (const w of leg.waypoints ?? []) {
        // shortcut: les villes de passage sont ignorées (par le centre ou la grande route : mode non enregistré),
        // à reprendre si l'utilisateur corrige un jour par des villes.
        if (w.kind !== 'point') continue;
        const at: Point = [w.lat, w.lon];
        const [d1, d2] = [distanceKm(from, at), distanceKm(at, to)];
        // Plus de 10 km de tout point de la route est sûr au-delà de cette somme (inégalité triangulaire) : rapide.
        if (d1 < PASS_END_KM || d2 < PASS_END_KM || d1 + d2 > route.km + 2 * PASS_NEAR_KM) continue;
        if (!route.coords.some((p) => distanceKm(p, at) <= PASS_NEAR_KM)) continue;
        if (kept.some((k) => k.leg !== leg && distanceKm(k.at, at) < PASS_NEAR_KM)) continue;
        kept.push({ w, leg, at });
      }
    }
  }
  return orderWaypoints(from, to, kept).map((k) => k.w);
}

/** Tronçons enregistrés d'une carte, par clé (anciennes cartes par jour, sans clé : aucun). */
export function legsByKey(map: WeekMap | null | undefined): Map<string, MapLeg> {
  return new Map(map?.legs.filter((l) => l.key).map((l) => [l.key!, l]));
}

/**
 * Tronçon déjà calculé à garder sans nouveau calcul : choisi à la main, ou (avec `onlyChanged`) aux mêmes lieux
 * et aux mêmes km au compteur. Anciennes cartes, sans km noté : gardé si les lieux n'ont pas bougé.
 */
export function keptLeg(byKey: Map<string, MapLeg>, segment: StopSegment, onlyChanged: boolean): MapLeg | undefined {
  const leg = byKey.get(segmentKey(segment));
  if (!leg || leg.manual) return leg;
  if (!onlyChanged || (leg.odo !== undefined && leg.odo !== segment.odometerKm)) return undefined;
  return leg;
}

/** Tronçon enregistré : tracé simplifié et longueur arrondie à 100 m (et villes de passage, s'il y en a). */
function routeLegOf(day: string, key: string, option: RouteOption, odo: number | null, manual = false): MapLeg {
  return {
    day,
    key,
    km: Math.round(option.km * 10) / 10,
    odo,
    coords: simplify(option.coords),
    ...(manual && { manual }),
    ...(manual && option.label && { via: option.label }),
    ...(manual && option.waypoints?.length && { waypoints: option.waypoints }),
  };
}

/**
 * Carte où le tronçon `key` prend l'itinéraire choisi à la main (gardé ensuite à la régénération).
 * Les mêmes trajets de la semaine (voir `habitualTrip`), non choisis à la main, le reprennent aussi.
 */
export function withChosenRoute(map: WeekMap, key: string, option: RouteOption): WeekMap {
  const chosen = map.legs.find((l) => l.key === key);
  const manual = chosen && routeLegOf(chosen.day, key, option, chosen.odo ?? null, true);
  return {
    ...map,
    legs: map.legs.map((l) => {
      if (l.key === key) return routeLegOf(l.day, key, option, l.odo ?? null, true);
      if (!manual || l.manual || !l.key) return l;
      const [from, to] = keyEnds(l.key);
      const odo = l.odo ?? null;
      if (!habitualTrip([{ ...map, legs: [manual] }], from, to, odo)) return l;
      return habitLegOf(l.day, l.key, odo, manual, from, to);
    }),
  };
}
