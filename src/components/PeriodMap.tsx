import { format } from 'date-fns';
import { LoaderCircle, Play, Route, X } from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { timeLabel, weekLabel, workDay } from '../lib/dates';
import { daysOf, generationTime, mapTitle, periodMap, presetDays, type DayRange, type Preset } from '../lib/periodMap';
import { updateSettings, useSettings } from '../lib/settings';
import { periodTitle, type Period } from '../lib/stats';
import { useEvents } from '../lib/useEvents';
import { saveFile } from '../lib/share';
import { useSheet } from '../lib/useSheet';
import { generateWeekMap } from '../lib/weekMapGen';
import { dayKey, shortDay } from '../lib/weekStops';
import { eventTypeInfo, type Place, type TripEvent } from '../types';
import MapSvg, {
  ImageButton,
  MapCredits,
  mapUnit,
  project,
  renderImage,
  viewBox,
  type MapPin,
  type Point,
} from './MapSvg';

const WeekReplay = lazy(() => import('./WeekReplay'));

interface Props {
  /** Mois ou année des statistiques ; absent : période libre, avec le choix des dates. */
  period?: Period;
  /** Période libre : raccourci choisi à l'ouverture. */
  preset?: Preset;
  onPickWeek: (start: Date) => void;
  onEdit: (event: TripEvent) => void;
  onClose: () => void;
}

const PRESETS: { value: Preset; label: string }[] = [
  { value: '30j', label: '30 jours' },
  { value: '3mois', label: '3 mois' },
  { value: 'annee', label: 'Cette année' },
  { value: 'tout', label: 'Tout' },
];

/** Textes de l'animation selon la période. */
const REPLAY = {
  mois: { heading: 'Mois rejoué', button: 'Rejouer le mois', when: 'ce mois-ci' },
  annee: { heading: 'Année rejouée', button: 'Rejouer l’année', when: 'cette année' },
  libre: { heading: 'Période rejouée', button: 'Rejouer la période', when: 'sur cette période' },
};

type Status =
  | { state: 'idle' }
  /** `stoppable` : calcul des itinéraires, que l'on peut arrêter. */
  | { state: 'busy'; message: string; stoppable?: boolean }
  | { state: 'error'; message: string };

/** « Sem. 4 · 19 – 25 janv. » */
const shortWeek = (start: Date) => weekLabel(start).replace('Semaine', 'Sem.');

/** Points regroupés quand ils se touchent à l'écran : la couleur est celle du premier passage. */
function dots(stops: { at: Point; color: string; approximate: boolean }[], minGap: number): MapPin[] {
  const result: MapPin[] = [];
  for (const s of stops) {
    const near = result.find((p) => Math.hypot(p.at[0] - s.at[0], p.at[1] - s.at[1]) < minGap);
    if (near) near.approximate ||= s.approximate;
    else result.push({ ...s });
  }
  return result;
}

/**
 * Carte d'un mois, d'une année ou d'une période choisie : elle réutilise les itinéraires enregistrés des semaines.
 * Une couleur par semaine, ou par mois au-delà de 2 mois environ.
 */
export default function PeriodMap({ period, preset = '30j', onPickWeek, onEdit, onClose }: Props) {
  const { store, events } = useEvents();
  const { mapRoutes, mapCities, mapDepartments, mapFrame } = useSettings();
  const [found, setFound] = useState<Map<string, Place>>(() => new Map());
  const [status, setStatus] = useState<Status>({ state: 'idle' });
  const svgRef = useRef<SVGSVGElement>(null);
  const [replaying, setReplaying] = useState(false);
  // Mois ouvert depuis la liste d'une longue période.
  const [openMonth, setOpenMonth] = useState<Period | null>(null);
  const [chosen, setChosen] = useState<DayRange>(() => presetDays(preset, events, new Date()));

  const sheet = useSheet(onClose);

  const { from, to } = period ? daysOf(period) : chosen;
  const maps = store.allWeekMaps();
  // Cartes enregistrées : leur date de création dit si l'une d'elles a changé.
  const mapsKey = maps.map((m) => `${m.week_start}${m.generated_at}${m.updated_at}`).join();
  const data = useMemo(
    () => periodMap(events, { from, to }, (start) => store.weekMap(start), found),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [events, from, to, found, mapsKey, store],
  );
  const { groups, stops, missing, toGenerate, km } = data;
  const title = mapTitle(period ?? null, { from, to });
  const kind = period?.kind === 'mois' ? 'mois' : period?.kind === 'annee' ? 'annee' : 'libre';
  const fileName = kind === 'libre' ? `periode-${from}-${to}` : title.toLowerCase().replace(' ', '-');

  const showRoutes = mapRoutes && data.routed;
  const lines = showRoutes ? data.routes : data.straight;
  const box = useMemo(
    () =>
      viewBox([...stops.map((s): Point => [s.lat, s.lon]), ...lines.flatMap((l) => l.coords)], mapFrame === 'france'),
    [stops, lines, mapFrame],
  );
  const pins = useMemo(
    () =>
      dots(
        stops.map((s) => ({ at: project([s.lat, s.lon]), color: s.color, approximate: s.approximate })),
        mapUnit(box) * 6,
      ),
    [stops, box],
  );

  // Fenêtre fermée pendant le calcul, ou « Arrêter » : les demandes d'itinéraires s'arrêtent.
  const making = useRef<AbortController | null>(null);
  useEffect(() => () => making.current?.abort(), []);

  async function generate() {
    if (!navigator.onLine) return setStatus({ state: 'error', message: 'Pas de réseau : réessaie plus tard.' });
    const controller = new AbortController();
    making.current = controller;
    setStatus({ state: 'busy', message: 'Calcul des itinéraires…', stoppable: true });
    const resolved = new Map(found);
    // Plusieurs minutes de calcul : l'écran reste allumé, sinon le téléphone en veille l'interrompt.
    const awake = await navigator.wakeLock?.request('screen').catch(() => null);
    try {
      for (const [i, w] of toGenerate.entries()) {
        await generateWeekMap(
          store,
          w.start,
          w.events,
          resolved,
          (message) =>
            setStatus({
              state: 'busy',
              message: `Semaine ${i + 1}/${toGenerate.length} · ${message}`,
              stoppable: true,
            }),
          controller.signal,
          true, // semaine déjà calculée puis modifiée : seulement les tronçons concernés
        );
      }
      setStatus({ state: 'idle' });
    } catch {
      // Les semaines déjà calculées restent enregistrées.
      setStatus(
        controller.signal.aborted
          ? { state: 'idle' }
          : { state: 'error', message: 'Itinéraire indisponible : réessaie plus tard.' },
      );
    }
    awake?.release().catch(() => {});
    setFound(resolved);
  }

  async function exportImage() {
    const svg = svgRef.current;
    if (!svg) return;
    setStatus({ state: 'busy', message: 'Création de l’image…' });
    try {
      const blob = await renderImage(
        svg,
        title,
        [
          `${km != null ? `${km.toLocaleString('fr-FR')} km · ` : ''}${groups.length} ${unit}${groups.length > 1 && unit !== 'mois' ? 's' : ''}`,
          ...groups.map((g) => `${g.short} : ${g.km?.toLocaleString('fr-FR') ?? '–'} km`),
        ],
        groups.map((g) => g.color),
      );
      saveFile(blob, `carte-${fileName}.png`);
      setStatus({ state: 'idle' });
    } catch {
      setStatus({ state: 'error', message: 'Image impossible à créer.' });
    }
  }

  const unit = data.scale === 'mois' ? 'mois' : 'semaine';
  const today = format(workDay(new Date()), 'yyyy-MM-dd');
  const isPreset = (value: Preset) => {
    const p = presetDays(value, events, new Date());
    return p.from === from && p.to === to;
  };
  const busy = status.state === 'busy';

  return (
    <>
      <div className="modal-backdrop" ref={sheet.ref} onClick={sheet.close}>
        <div className="modal map-modal" onClick={(e) => e.stopPropagation()}>
          <header className="modal-header" {...sheet.handle}>
            <button type="button" className="icon-btn" onClick={sheet.close} aria-label="Fermer">
              <X size={22} />
            </button>
            <h2>{period ? `Carte · ${title}` : 'Carte d’une période'}</h2>
          </header>

          <div className="modal-body">
            {!period && (
              <fieldset className="period-choice" disabled={busy}>
                <div className="segmented" role="group" aria-label="Période">
                  {PRESETS.map((p) => (
                    <button
                      type="button"
                      key={p.value}
                      className={isPreset(p.value) ? 'selected' : ''}
                      aria-pressed={isPreset(p.value)}
                      onClick={() => setChosen(presetDays(p.value, events, new Date()))}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                <div className="field-group">
                  {(
                    [
                      ['from', 'Du'],
                      ['to', 'Au'],
                    ] as const
                  ).map(([field, label]) => (
                    <label className="field-row" key={field}>
                      <span className="field-name">{label}</span>
                      <input
                        type="date"
                        max={today}
                        value={chosen[field]}
                        onChange={(e) => e.target.value && setChosen({ ...chosen, [field]: e.target.value })}
                      />
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
            {groups.length === 0 ? (
              <p className="empty muted">
                {from > to ? 'La date de fin est avant la date de début.' : `Aucune étape ${REPLAY[kind].when}.`}
              </p>
            ) : (
              <>
                <div className="map-controls">
                  <div className="map-mode" role="radiogroup" aria-label="Tracé des trajets">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={showRoutes}
                      className={showRoutes ? 'selected' : ''}
                      disabled={!data.routed}
                      title={data.routed ? undefined : 'Génère d’abord la carte'}
                      onClick={() => updateSettings({ mapRoutes: true })}
                    >
                      Itinéraires
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={!showRoutes}
                      className={!showRoutes ? 'selected' : ''}
                      onClick={() => updateSettings({ mapRoutes: false })}
                    >
                      Lignes droites
                    </button>
                  </div>
                  <div className="map-toggles">
                    <label className="map-toggle">
                      <input
                        type="checkbox"
                        checked={mapFrame === 'france'}
                        onChange={(e) => updateSettings({ mapFrame: e.target.checked ? 'france' : 'trips' })}
                      />
                      France entière
                    </label>
                    <label className="map-toggle">
                      <input
                        type="checkbox"
                        checked={mapCities}
                        onChange={(e) => updateSettings({ mapCities: e.target.checked })}
                      />
                      Villes
                    </label>
                    <label className="map-toggle">
                      <input
                        type="checkbox"
                        checked={mapDepartments}
                        onChange={(e) => updateSettings({ mapDepartments: e.target.checked })}
                      />
                      Départements
                    </label>
                  </div>
                </div>

                <div className="map-frame">
                  <MapSvg
                    ref={svgRef}
                    box={box}
                    lines={lines}
                    pins={pins}
                    arrows={false}
                    cities={mapCities}
                    departments={mapDepartments}
                    label={`Carte des trajets : ${title}`}
                  />
                  <ImageButton onExport={exportImage} disabled={busy || stops.length === 0} />
                  {/* Mois ou période rejoués : bouton rond en bas à gauche de la carte. */}
                  <button
                    type="button"
                    className="map-image-btn map-replay-btn"
                    aria-label={REPLAY[kind].button}
                    title={REPLAY[kind].button}
                    disabled={busy || data.replay.stops.length < 2}
                    onClick={() => setReplaying(true)}
                  >
                    <Play size={18} />
                  </button>
                </div>

                {status.state !== 'idle' && (
                  <p className={`reading ${status.state === 'error' ? 'reading-error' : ''}`}>
                    {busy && <LoaderCircle size={16} className="spin" />}
                    {status.message}
                  </p>
                )}

                {status.state === 'busy' && status.stoppable ? (
                  <button type="button" className="btn-link" onClick={() => making.current?.abort()}>
                    Arrêter (les semaines déjà calculées sont gardées)
                  </button>
                ) : (
                  toGenerate.length > 0 && (
                    <>
                      <button
                        type="button"
                        className="btn-primary btn-icon lv-add map-generate"
                        onClick={generate}
                        disabled={busy}
                      >
                        <Route size={18} />
                        {data.routed
                          ? `Générer ${toGenerate.length} semaine${toGenerate.length > 1 ? 's' : ''}`
                          : 'Générer la carte'}
                      </button>
                      {/* Serveur public gratuit, une demande par seconde : la durée est annoncée avant de lancer. */}
                      <p className="hint">
                        {data.segments} trajet{data.segments > 1 ? 's' : ''} à calculer, {generationTime(data.segments)}
                        . Garde cette page ouverte ; tu peux arrêter et reprendre plus tard. En attendant, ces trajets
                        sont en lignes droites.
                      </p>
                    </>
                  )
                )}

                <div className="month-weeks">
                  {groups.map((g) => (
                    <button
                      type="button"
                      key={g.key}
                      className="week-row"
                      disabled={busy}
                      onClick={() => (g.period.kind === 'mois' ? setOpenMonth(g.period) : onPickWeek(g.period.anchor))}
                    >
                      <span className="month-week-title">
                        <i style={{ background: g.color }} />
                        {g.period.kind === 'mois' ? periodTitle(g.period) : shortWeek(g.period.anchor)}
                      </span>
                      <span className="week-row-meta">
                        {g.km != null ? `${g.km.toLocaleString('fr-FR')} km` : '– km'}
                        {g.outdated > 0 &&
                          (g.period.kind === 'mois' ? ` · ${g.outdated} à générer` : ' · lignes droites')}
                      </span>
                    </button>
                  ))}
                </div>
                <p className="hint">
                  {km != null && `${km.toLocaleString('fr-FR')} km · `}
                  {stops.length} lieu{stops.length > 1 ? 'x' : ''} · touche{' '}
                  {unit === 'mois' ? 'un mois' : 'une semaine'} pour l’ouvrir
                </p>

                {missing.length > 0 && (
                  <div className="map-missing">
                    <p className="hint hint-err">
                      {missing.length} étape{missing.length > 1 ? 's' : ''} sans position, absente
                      {missing.length > 1 ? 's' : ''} de la carte :
                    </p>
                    {missing.map((e) => (
                      <div key={e.id} className="map-missing-row">
                        <span>
                          {shortDay(dayKey(e.occurred_at))} {timeLabel(e.occurred_at)} · {eventTypeInfo(e.type).short} ·{' '}
                          {e.city ? `« ${e.city} »` : 'lieu non renseigné'}
                        </span>
                        <button type="button" className="btn-link" onClick={() => onEdit(e)}>
                          Corriger
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <MapCredits />
              </>
            )}
          </div>
        </div>
      </div>

      {replaying && (
        <Suspense fallback={null}>
          <WeekReplay
            heading={REPLAY[kind].heading}
            title={title}
            fileName={kind === 'mois' ? `mois-${fileName}` : fileName}
            when={REPLAY[kind].when}
            stops={data.replay.stops}
            legs={data.replay.legs}
            onClose={() => setReplaying(false)}
          />
        </Suspense>
      )}

      {openMonth && (
        <PeriodMap period={openMonth} onPickWeek={onPickWeek} onEdit={onEdit} onClose={() => setOpenMonth(null)} />
      )}
    </>
  );
}
