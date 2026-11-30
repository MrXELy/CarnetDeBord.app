import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MapLeg, MapWaypoint, TripEvent, WeekMap } from '../types';
import { routing } from './route';
import type { EventStore } from './sync';
import { generateWeekMap, habitualPasses, habitualTrip, withChosenRoute } from './weekMapGen';
import { buildStops, joinDayLegs, segmentKey, stopSegments } from './weekStops';

// Centres de villes publiques.
const NARBONNE: [number, number] = [43.184, 3.004];
const CARCASSONNE: [number, number] = [43.213, 2.349];
const TOULOUSE: [number, number] = [43.605, 1.444];

function ev(id: string, occurred: string, at: [number, number], km: number, type: TripEvent['type']): TripEvent {
  return {
    id,
    type,
    occurred_at: new Date(occurred).toISOString(),
    tractor_plate: 'AB-123-CD',
    trailer_plate: '',
    odometer_km: km,
    notes: null,
    station: null,
    diesel_l: null,
    adblue_l: null,
    city: 'Ville',
    postcode: null,
    department: null,
    country_code: 'FR',
    lat: at[0],
    lon: at[1],
    updated_at: '',
    deleted_at: null,
  };
}

// Mardi 3 février 2026 : Narbonne → Carcassonne (62 km au compteur) → Toulouse (98 km).
const events = [
  ev('deb', '2026-02-03T06:00', NARBONNE, 1000, 'debut_journee'),
  ev('cha', '2026-02-03T08:00', CARCASSONNE, 1062, 'chargement'),
  ev('liv', '2026-02-03T11:00', TOULOUSE, 1160, 'livraison'),
];
const start = new Date('2026-02-01T22:00');

// Narbonne → Carcassonne en polyline à 6 décimales, en ligne droite puis par un détour.
const direct = '_wvjqA_ejvDosw@nh~f@';
const detour = '_wvjqA_ejvD~`cD~lmKou{EnzoZ';

/** Valhalla répond toujours : un itinéraire de 60 km, un autre de 100 km. */
function stubRoutes() {
  let calls = 0;
  vi.stubGlobal('fetch', async () => {
    calls++;
    return {
      ok: true,
      json: async () => ({
        trip: { legs: [{ shape: direct }], summary: { length: 60, time: 3000 } },
        alternates: [{ trip: { legs: [{ shape: detour }], summary: { length: 100, time: 4000 } } }],
      }),
    };
  });
  return () => calls;
}

function fakeStore(previous: WeekMap | null = null, others: WeekMap[] = []) {
  const store = {
    userId: 'utilisateur',
    saved: previous,
    weekMap: () => store.saved,
    allWeekMaps: () => [...others, ...(store.saved ? [store.saved] : [])],
    saveWeekMap: (map: WeekMap) => (store.saved = map),
    completePlace: () => {},
  };
  return store;
}

describe('generateWeekMap', () => {
  beforeEach(() => {
    routing.gapMs = 0;
  });
  afterEach(() => vi.unstubAllGlobals());

  it('enregistre un tronçon par trajet, l’itinéraire le plus proche des km au compteur', async () => {
    stubRoutes();
    const store = fakeStore();
    await generateWeekMap(store as unknown as EventStore, start, events, new Map(), () => {});
    const legs = store.saved!.legs;
    expect(legs.map((l) => [l.day, l.km, l.manual])).toEqual([
      ['2026-02-03', 60, undefined], // 62 km au compteur
      ['2026-02-03', 100, undefined], // 98 km au compteur
    ]);
    const segments = stopSegments(buildStops(events).stops);
    expect(legs.map((l) => l.key)).toEqual(segments.map(segmentKey));
  });

  it('garde un itinéraire choisi à la main, sans le recalculer', async () => {
    const calls = stubRoutes();
    const store = fakeStore();
    await generateWeekMap(store as unknown as EventStore, start, events, new Map(), () => {});
    const key = store.saved!.legs[0].key!;
    store.saved = withChosenRoute(store.saved!, key, {
      coords: [NARBONNE, [43.3, 2.7], CARCASSONNE],
      km: 71.26,
      minutes: 60,
    });
    expect(store.saved.legs[0]).toMatchObject({
      key,
      km: 71.3,
      manual: true,
      coords: [NARBONNE, [43.3, 2.7], CARCASSONNE],
    });
    expect(store.saved.legs[0].via).toBeUndefined();
    expect(store.saved.legs[1].manual).toBeUndefined();
    // Itinéraire imposé par une ville : la ville est gardée avec le tronçon.
    const via = withChosenRoute(store.saved, key, {
      coords: [NARBONNE, CARCASSONNE],
      km: 80,
      minutes: 70,
      label: 'par le centre de Lézignan',
    });
    expect(via.legs[0]).toMatchObject({ km: 80, manual: true, via: 'par le centre de Lézignan' });

    const before = calls();
    await generateWeekMap(store as unknown as EventStore, start, events, new Map(), () => {});
    expect(calls() - before).toBe(1); // seul le second tronçon est recalculé
    expect(store.saved!.legs[0]).toMatchObject({ km: 71.3, manual: true });
    // Points de passage gardés avec l'itinéraire choisi, et à la régénération.
    const waypoints = [{ kind: 'point' as const, lat: 43.2, lon: 2.8, name: 'Lézignan', radius: 60 }];
    store.saved = withChosenRoute(store.saved!, key, {
      coords: [NARBONNE, CARCASSONNE],
      km: 81,
      minutes: 70,
      waypoints,
    });
    await generateWeekMap(store as unknown as EventStore, start, events, new Map(), () => {});
    expect(store.saved!.legs[0]).toMatchObject({ km: 81, manual: true, waypoints });
    // Itinéraire proposé choisi ensuite : plus de points de passage.
    store.saved = withChosenRoute(store.saved!, key, { coords: [NARBONNE, CARCASSONNE], km: 60, minutes: 50 });
    expect(store.saved.legs[0].waypoints).toBeUndefined();
  });

  it('mise à jour : ne recalcule que les tronçons dont les lieux ou les km ont changé', async () => {
    const calls = stubRoutes();
    const store = fakeStore();
    await generateWeekMap(store as unknown as EventStore, start, events, new Map(), () => {});
    expect(store.saved!.legs[0].odo).toBe(62);

    let before = calls();
    await generateWeekMap(store as unknown as EventStore, start, events, new Map(), () => {}, undefined, true);
    expect(calls() - before).toBe(0);

    // Km de la livraison corrigé : seul le second tronçon change.
    const edited = [events[0], events[1], { ...events[2], odometer_km: 1170 }];
    before = calls();
    await generateWeekMap(store as unknown as EventStore, start, edited, new Map(), () => {}, undefined, true);
    expect(calls() - before).toBe(1);
    expect(store.saved!.legs[1].odo).toBe(108);

    // Ancienne carte, sans km noté : gardée tant que les lieux n'ont pas bougé.
    store.saved = { ...store.saved!, legs: store.saved!.legs.map(({ odo: _, ...l }) => l) };
    before = calls();
    await generateWeekMap(store as unknown as EventStore, start, events, new Map(), () => {}, undefined, true);
    expect(calls() - before).toBe(0);

    // Régénérer une carte à jour : tout est recalculé.
    before = calls();
    await generateWeekMap(store as unknown as EventStore, start, events, new Map(), () => {});
    expect(calls() - before).toBe(2);
  });
});

describe('joinDayLegs', () => {
  it('met bout à bout les tronçons d’un même jour', () => {
    expect(
      joinDayLegs([
        { day: '2026-02-03', coords: [NARBONNE, CARCASSONNE] },
        { day: '2026-02-03', coords: [CARCASSONNE, TOULOUSE] },
        { day: '2026-02-04', coords: [TOULOUSE, NARBONNE] },
      ]),
    ).toEqual([
      { day: '2026-02-03', coords: [NARBONNE, CARCASSONNE, TOULOUSE] },
      { day: '2026-02-04', coords: [TOULOUSE, NARBONNE] },
    ]);
  });
});

type Point = [number, number];
const PERPIGNAN: Point = [42.699, 2.895];
const keyOf = (a: Point, b: Point) =>
  segmentKey({ from: { lat: a[0], lon: a[1] }, to: { lat: b[0], lon: b[1] } } as never);

/** Carte d'une autre semaine (plus ancienne de `weeksAgo` semaines). */
function otherWeek(legs: MapLeg[], weeksAgo = 1): WeekMap {
  const weekStart = new Date(start.getTime() - weeksAgo * 7 * 86400000).toISOString();
  return {
    id: `s${weeksAgo}`,
    week_start: weekStart,
    stops_hash: '',
    legs,
    generated_at: '',
    updated_at: '',
    deleted_at: null,
  };
}

/** Trajet Narbonne → Carcassonne corrigé à la main, noté à 200 m des centres. */
const NARBONNE_2: Point = [43.186, 3.003];
const CARCASSONNE_2: Point = [43.214, 2.352];
const habit = (km: number, via: Point): MapLeg => ({
  day: '2026-01-27',
  key: keyOf(NARBONNE_2, CARCASSONNE_2),
  km,
  coords: [NARBONNE_2, via, CARCASSONNE_2],
  manual: true,
});

describe('trajets habituels', () => {
  beforeEach(() => {
    routing.gapMs = 0;
  });
  afterEach(() => vi.unstubAllGlobals());

  it('reprend le tracé d’un trajet corrigé une autre semaine, recollé aux lieux, sans calcul', async () => {
    const calls = stubRoutes();
    const store = fakeStore(null, [otherWeek([habit(63, [43.3, 2.7])])]);
    await generateWeekMap(store as unknown as EventStore, start, events, new Map(), () => {});
    expect(calls()).toBe(1); // seul Carcassonne → Toulouse est calculé
    expect(store.saved!.legs[0]).toMatchObject({
      km: 63,
      odo: 62,
      habit: 'trip',
      coords: [NARBONNE, [43.3, 2.7], CARCASSONNE],
    });
    expect(store.saved!.legs[0].manual).toBeUndefined();
    expect(store.saved!.legs[1].habit).toBeUndefined();
  });

  it('mêmes lieux à 500 m, même sens, km proches du compteur ; le plus proche du compteur, sinon le plus récent', () => {
    const older = otherWeek([habit(63, [43.3, 2.7])], 2);
    const recent = otherWeek([habit(70, [43.1, 2.7])], 1);
    expect(habitualTrip([older, recent], NARBONNE, CARCASSONNE, null)?.km).toBe(70);
    expect(habitualTrip([older, recent], NARBONNE, CARCASSONNE, 62)?.km).toBe(63);
    expect(habitualTrip([older, recent], NARBONNE, CARCASSONNE, 69)?.km).toBe(70);
    // Compteur contre compteur : itinéraire de 154 km choisi pour 158 km au compteur, trajet refait en 163 km.
    expect(habitualTrip([otherWeek([{ ...habit(154, [43.3, 2.7]), odo: 158 }])], NARBONNE, CARCASSONNE, 163)?.km).toBe(
      154,
    );
    expect(
      habitualTrip([otherWeek([{ ...habit(154, [43.3, 2.7]), odo: 158 }])], NARBONNE, CARCASSONNE, 170),
    ).toBeUndefined();
    // Détour du jour : compteur trop loin des deux.
    expect(habitualTrip([older, recent], NARBONNE, CARCASSONNE, 80)).toBeUndefined();
    // Autre sens, ou lieu à plus de 500 m.
    expect(habitualTrip([older], CARCASSONNE, NARBONNE, null)).toBeUndefined();
    expect(habitualTrip([older], [43.192, 3.003], CARCASSONNE, null)).toBeUndefined();
    // Un itinéraire non choisi à la main n'est pas un trajet habituel.
    expect(
      habitualTrip([otherWeek([{ ...habit(63, [43.3, 2.7]), manual: undefined }])], NARBONNE, CARCASSONNE, null),
    ).toBeUndefined();
  });

  it('un choix à la main est repris par les mêmes trajets de la semaine, pas par le retour', async () => {
    stubRoutes();
    // Deux allers-retours Narbonne ↔ Carcassonne (62 km au compteur), notés à 200 m près.
    const trips = [
      ev('a', '2026-02-03T06:00', NARBONNE, 1000, 'debut_journee'),
      ev('b', '2026-02-03T08:00', CARCASSONNE, 1062, 'chargement'),
      ev('c', '2026-02-03T10:00', NARBONNE_2, 1124, 'livraison'),
      ev('d', '2026-02-03T12:00', CARCASSONNE_2, 1186, 'chargement'),
    ];
    const store = fakeStore();
    await generateWeekMap(store as unknown as EventStore, start, trips, new Map(), () => {});
    const map = withChosenRoute(store.saved!, store.saved!.legs[0].key!, {
      coords: [NARBONNE, [43.3, 2.7], CARCASSONNE],
      km: 63,
      minutes: 60,
    });
    expect(map.legs.map((l) => [l.km, l.manual, l.habit])).toEqual([
      [63, true, undefined],
      [60, undefined, undefined], // retour : autre sens
      [63, undefined, 'trip'],
    ]);
    expect(map.legs[2].coords).toEqual([NARBONNE_2, [43.3, 2.7], CARCASSONNE_2]);
    expect(map.legs[1]).toBe(store.saved!.legs[1]);
  });
});

describe('passages habituels', () => {
  beforeEach(() => {
    routing.gapMs = 0;
  });
  afterEach(() => vi.unstubAllGlobals());

  const point = (lat: number, lon: number): MapWaypoint => ({ kind: 'point', lat, lon, name: 'Ville', radius: 60 });
  // Point placé à 7 km de Narbonne, sur la route de Carcassonne, pour un trajet Perpignan → Toulouse.
  const PASS = point(43.19, 2.92);
  const corrected = (waypoints: MapWaypoint[]): MapLeg => ({
    day: '2026-01-27',
    key: keyOf(PERPIGNAN, TOULOUSE),
    km: 210,
    coords: [PERPIGNAN, TOULOUSE],
    manual: true,
    waypoints,
  });
  // Route Narbonne → Carcassonne, un point tous les 3 km environ.
  const coords = Array.from({ length: 21 }, (_, i): Point => [
    NARBONNE[0] + ((CARCASSONNE[0] - NARBONNE[0]) * i) / 20,
    NARBONNE[1] + ((CARCASSONNE[1] - NARBONNE[1]) * i) / 20,
  ]);
  const route = { coords, km: 60, minutes: 50 };

  it('garde les points proches de la route, rangés du départ vers l’arrivée ; pas ceux loin ou collés aux lieux', () => {
    const far = point(43.6, 2.9); // 45 km au nord
    const nearEnd = point(43.185, 2.99); // 1 km de Narbonne
    const city = { ...point(43.2, 2.8), kind: 'city' as const };
    const second = point(43.2, 2.8); // même trajet corrigé : gardé même à moins de 10 km du premier
    const maps = [otherWeek([corrected([second, far, nearEnd, city, PASS])])];
    expect(habitualPasses(maps, NARBONNE, CARCASSONNE, route)).toEqual([PASS, second]);
    expect(
      habitualPasses([otherWeek([{ ...corrected([PASS]), manual: undefined }])], NARBONNE, CARCASSONNE, route),
    ).toEqual([]);
  });

  it('deux passages concurrents venus de trajets différents : le plus récent', () => {
    const recent = point(43.2, 2.9);
    const maps = [otherWeek([corrected([PASS])], 2), otherWeek([corrected([recent])], 1)];
    expect(habitualPasses(maps, NARBONNE, CARCASSONNE, route)).toEqual([recent]);
  });

  /** Valhalla : 60 et 100 km sans passage, `viaKm` par les passages. */
  function stubVia(viaKm: number) {
    let calls = 0;
    vi.stubGlobal('fetch', async (url: string) => {
      calls++;
      const via = decodeURIComponent(url).includes('through');
      return {
        ok: true,
        json: async () =>
          via
            ? { trip: { legs: [{ shape: direct }], summary: { length: viaKm, time: 3200 } } }
            : {
                trip: { legs: [{ shape: direct }], summary: { length: 60, time: 3000 } },
                alternates: [{ trip: { legs: [{ shape: detour }], summary: { length: 100, time: 4000 } } }],
              },
      };
    });
    return () => calls;
  }

  // Narbonne → Carcassonne : 65 km au compteur.
  const trip = [
    ev('a', '2026-02-03T06:00', NARBONNE, 1000, 'debut_journee'),
    ev('b', '2026-02-03T08:00', CARCASSONNE, 1065, 'chargement'),
  ];

  it('calcule aussi l’itinéraire par les passages habituels, gardé s’il est le plus proche du compteur', async () => {
    const calls = stubVia(64);
    const store = fakeStore(null, [otherWeek([corrected([PASS])])]);
    await generateWeekMap(store as unknown as EventStore, start, trip, new Map(), () => {});
    expect(calls()).toBe(2);
    expect(store.saved!.legs[0]).toMatchObject({ km: 64, habit: 'pass', waypoints: [PASS] });
    expect(store.saved!.legs[0].manual).toBeUndefined();
  });

  it('refuse l’itinéraire par les passages s’il est trop long, ou si le compteur en préfère un autre', async () => {
    stubVia(67); // plus de 10 % au-delà des 60 km du plus rapide
    let store = fakeStore(null, [otherWeek([corrected([PASS])])]);
    await generateWeekMap(store as unknown as EventStore, start, trip, new Map(), () => {});
    expect(store.saved!.legs[0]).toMatchObject({ km: 60 });
    expect(store.saved!.legs[0].habit).toBeUndefined();

    stubVia(52); // 13 km du compteur, contre 5 pour le plus rapide
    store = fakeStore(null, [otherWeek([corrected([PASS])])]);
    await generateWeekMap(store as unknown as EventStore, start, trip, new Map(), () => {});
    expect(store.saved!.legs[0].habit).toBeUndefined();
  });

  it('aucune demande de plus sans passage habituel près de la route', async () => {
    const calls = stubVia(64);
    const store = fakeStore(null, [otherWeek([corrected([point(43.6, 2.9)])])]);
    await generateWeekMap(store as unknown as EventStore, start, trip, new Map(), () => {});
    expect(calls()).toBe(1);
  });
});
