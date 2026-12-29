import { describe, expect, it } from 'vitest';
import type { MapLeg, TripEvent, WeekMap } from '../types';
import { weekStart } from './dates';
import { daysLabel, daysOf, generationTime, periodMap, presetDays } from './periodMap';
import { periodAt } from './stats';
import { buildReplay, replayFrame } from './weekReplay';
import { buildStops, segmentKey, stopSegments, stopsHash } from './weekStops';

// Centres de villes publiques.
const NARBONNE: [number, number] = [43.184, 3.004];
const TOULOUSE: [number, number] = [43.605, 1.444];
// Même endroit que Toulouse, à 300 m : la position GPS de la reprise n'est jamais exactement la même.
const TOULOUSE_BIS: [number, number] = [43.6075, 1.445];
const PERIGUEUX: [number, number] = [45.185, 0.721];

function ev(occurred: string, at: [number, number] | null, km: number, type: TripEvent['type'] = 'livraison'): TripEvent {
  return {
    id: occurred, type, occurred_at: new Date(occurred).toISOString(), tractor_plate: 'AB-123-CD', trailer_plate: '',
    odometer_km: km, notes: null, station: null, diesel_l: null, adblue_l: null, city: 'Ville', postcode: null,
    department: null, country_code: 'FR', lat: at?.[0] ?? null, lon: at?.[1] ?? null, updated_at: '', deleted_at: null,
  };
}

/** Carte enregistrée d'une semaine : chaque tronçon passe par un point repère, pour le distinguer d'une ligne droite. */
function saved(events: TripEvent[]): WeekMap {
  const { stops } = buildStops(events);
  const legs: MapLeg[] = stopSegments(stops).map((s) => ({
    day: s.day, key: segmentKey(s), km: 100, odo: s.odometerKm,
    coords: [[s.from.lat, s.from.lon], [44, 2], [s.to.lat, s.to.lon]],
  }));
  const start = weekStart(new Date(events[0].occurred_at)).toISOString();
  return { id: start, week_start: start, stops_hash: stopsHash(stops), legs, generated_at: '', updated_at: '', deleted_at: null };
}
const store = (...maps: WeekMap[]) => (start: Date) => maps.find((m) => m.week_start === start.toISOString()) ?? null;

const week1 = [
  ev('2026-02-02T08:00', NARBONNE, 1000, 'debut_journee'),
  ev('2026-02-03T12:00', PERIGUEUX, 1400),
  ev('2026-02-06T16:00', TOULOUSE, 1650, 'fin_journee'),
];
const week2 = [
  ev('2026-02-09T06:00', TOULOUSE_BIS, 1650, 'debut_journee'),
  ev('2026-02-10T12:00', NARBONNE, 1800),
  ev('2026-02-11T12:00', PERIGUEUX, 2200),
];
const february = { from: '2026-02-01', to: '2026-02-28' };

describe('jours d’une période', () => {
  const now = new Date('2026-02-12T10:00');

  it('prend les semaines entières d’un mois ou d’une année', () => {
    expect(daysOf(periodAt('mois', now))).toEqual({ from: '2026-02-02', to: '2026-03-01' });
    expect(daysOf(periodAt('annee', now))).toEqual({ from: '2026-01-05', to: '2027-01-03' });
  });

  it('calcule les raccourcis jusqu’à aujourd’hui', () => {
    expect(presetDays('30j', week1, now)).toEqual({ from: '2026-01-14', to: '2026-02-12' });
    expect(presetDays('3mois', week1, now)).toEqual({ from: '2025-11-13', to: '2026-02-12' });
    expect(presetDays('annee', week1, now)).toEqual({ from: '2026-01-05', to: '2026-02-12' });
    expect(presetDays('tout', week1, now)).toEqual({ from: '2026-02-02', to: '2026-02-12' });
    expect(presetDays('tout', [], now)).toEqual({ from: '2026-02-12', to: '2026-02-12' });
  });

  it('écrit les dates sans répéter le mois ni l’année', () => {
    expect(daysLabel({ from: '2026-10-12', to: '2026-10-20' })).toBe('12 – 20 oct. 2026');
    expect(daysLabel({ from: '2026-09-28', to: '2026-10-03' })).toBe('28 sept. – 3 oct. 2026');
    expect(daysLabel({ from: '2025-12-20', to: '2026-01-04' })).toBe('20 déc. 2025 – 4 janv. 2026');
    expect(daysLabel({ from: '2026-10-12', to: '2026-10-12' })).toBe('12 oct. 2026');
  });
});

describe('periodMap', () => {
  const all = [...week1, ...week2];

  it('une couleur par semaine, km de la période, itinéraires enregistrés', () => {
    const m = periodMap(all, february, store(saved(week1), saved(week2)));
    expect(m.scale).toBe('jours');
    expect(m.groups.map((g) => [g.short, g.km, g.outdated])).toEqual([['Sem. 6', 650, 0], ['Sem. 7', 550, 0]]);
    expect(m.groups[0].color).not.toBe(m.groups[1].color);
    expect(m.km).toBe(1200);
    expect(m.routes).toHaveLength(4);
    expect(m.toGenerate).toEqual([]);
  });

  it('garde les jours exacts, avec leurs itinéraires seulement', () => {
    const m = periodMap(all, { from: '2026-02-03', to: '2026-02-10' }, store(saved(week1), saved(week2)));
    expect(m.stops.map((s) => s.day)).toEqual(['2026-02-03', '2026-02-06', '2026-02-09', '2026-02-10']);
    expect(m.routes).toHaveLength(2); // Périgueux → Toulouse, Toulouse → Narbonne
    expect(m.routes.every((r) => r.coords.length === 3)).toBe(true);
    expect(m.km).toBe(400);
  });

  it('rattache le premier trajet d’une semaine au lieu où finit la précédente (pas de ligne droite)', () => {
    const { replay } = periodMap(all, february, store(saved(week1), saved(week2)));
    expect(replay.stops).toHaveLength(5); // Toulouse une seule fois
    expect(replay.stops.map((s) => s.number)).toEqual([1, 2, 3, 4, 5]);
    // Tous les trajets passent par le point repère des itinéraires enregistrés.
    for (const d of buildReplay(replay.stops, replay.legs).drives) expect(d.coords).toContainEqual([44, 2]);
  });

  it('demande les semaines sans carte à jour, entières, avec le nombre de trajets à calculer', () => {
    const m = periodMap(all, { from: '2026-02-10', to: '2026-02-10' }, store(saved(week1)));
    expect(m.toGenerate.map((w) => w.events.length)).toEqual([3]);
    expect(m.segments).toBe(2);
    expect(m.routed).toBe(false);
    // Carte faite avant l'ajout de la dernière étape : un seul trajet à calculer.
    expect(periodMap(all, february, store(saved(week1), saved(week2.slice(0, 2)))).segments).toBe(1);
  });

  it('au-delà de 2 mois : une couleur et une ligne par mois', () => {
    const m = periodMap([...all, ev('2026-05-05T08:00', NARBONNE, 9000)], { from: '2026-01-01', to: '2026-12-31' }, store());
    expect(m.scale).toBe('mois');
    expect(m.groups.map((g) => [g.short, g.outdated])).toEqual([['févr. 26', 2], ['mai 26', 1]]);
  });

  it('garde la semaine du dimanche 22h, ignore les étapes supprimées, signale celles sans position', () => {
    const events = [
      ev('2026-02-08T22:30', TOULOUSE, 1650, 'debut_journee'),
      ev('2026-02-09T10:00', null, 1700),
      { ...ev('2026-02-09T11:00', NARBONNE, 1800), deleted_at: '2026-02-09T12:00:00Z' },
    ];
    const m = periodMap(events, { from: '2026-02-09', to: '2026-02-09' }, store());
    expect(m.stops).toHaveLength(1);
    expect(m.missing.map((e) => e.id)).toEqual(['2026-02-09T10:00']);
    expect(periodMap(events, { from: '2026-02-08', to: '2026-02-08' }, store()).groups).toEqual([]);
  });

  it('à l’envers ou vide : rien', () => {
    expect(periodMap(all, { from: '2026-02-10', to: '2026-02-01' }, store()).groups).toEqual([]);
  });
});

describe('animation de plus de 7 jours', () => {
  const { replay } = periodMap([...week1, ...week2], february, store());
  const long = buildReplay(replay.stops, [], 30);

  it('ne garde que les trajets, sans arrêt ni repos', () => {
    expect(long.phases.every((p) => p.kind === 'drive')).toBe(true);
    expect(long.total).toBeCloseTo(30);
    expect(long.readableDuration).toBe(0);
    expect(replayFrame(long, 1)).toMatchObject({ kind: 'drive', km: 1200, stopsReached: 5 });
  });

  it('prend la couleur de la semaine', () => {
    expect(replayFrame(long, 0)!.color).not.toBe(replayFrame(long, 1)!.color);
    expect(replayFrame(long, 1)!.color).toBe(replay.stops.at(-1)!.color);
  });

  it('7 jours au plus : arrêts et repos gardés', () => {
    const short = periodMap([...week1, ...week2], { from: '2026-02-04', to: '2026-02-10' }, store()).replay;
    expect(buildReplay(short.stops).phases.some((p) => p.kind === 'rest')).toBe(true);
  });
});

describe('generationTime', () => {
  it('annonce la durée du calcul', () => {
    expect(generationTime(20)).toBe('moins d’une minute');
    expect(generationTime(780)).toBe('environ 14 min');
  });
});
