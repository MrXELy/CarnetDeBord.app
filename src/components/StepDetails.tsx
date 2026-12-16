import { ArrowRight, Factory, MapPin, MessageSquare } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import { format, parseISO } from 'date-fns';
import { fr } from 'date-fns/locale';
import { durationLabel, timeLabel } from '../lib/dates';
import {
  averageRate,
  formatRate,
  intervalRate,
  isFullTank,
  recentIntervals,
  sinceLastFull,
  type FuelInterval,
} from '../lib/fuel';
import { formatPlace } from '../lib/geo';
import { hasEnd, noStay, onSiteMinutes, usualOnSite } from '../lib/onSite';
import { useEvents } from '../lib/useEvents';
import { namesOf } from '../lib/waybills';
import { plateKey, type TripEvent, type Waybill } from '../types';

const kmText = (km: number | null | undefined) => (km == null ? '—' : `${km.toLocaleString('fr-FR')} km`);
const litres = (n: number) => `${n.toLocaleString('fr-FR')} L`;

/** Changement de camion : un camion (rendu ou pris) sur toute la largeur, plaques puis compteur. */
const truckTile = (label: string, tractor?: string | null, trailer?: string | null, km?: number | null) => (
  <div className="step-tile step-wide">
    <div>
      <small>{label}</small>
      <b>
        <span className="plate">{tractor || '—'}</span>
        {trailer && <> · {trailer}</>}
      </b>
      <span>{kmText(km)}</span>
    </div>
  </div>
);

/**
 * Fiche d'une étape en lecture seule (maquette « Tuiles ») : heures en grand, client et lieu, compteur, camion,
 * lettres de voiture et remarque. Tout doit tenir sur un écran de téléphone.
 * `waybills` : LV chargées ou livrées ici ; `lvTile` : tuile d'une LV (ouvre sa fiche) ; `rest` : avis de repos.
 */
export default function StepDetails({
  event: e,
  waybills,
  lvTile,
  rest,
}: {
  event: TripEvent;
  waybills: Waybill[];
  lvTile: (w: Waybill) => ReactNode;
  rest?: ReactNode;
}) {
  const withEnd = hasEnd(e.type);
  const onSite = onSiteMinutes(e);
  // Fin = arrivée : « Pas de temps sur place », sans heure de fin répétée.
  const skipped = noStay(e);
  const clients = withEnd ? namesOf(waybills, e.type === 'chargement' ? 'shipper' : 'consignee') : '';
  const place = formatPlace(e) || 'Lieu non renseigné';
  const { events, waybills: allWaybills, store } = useEvents();
  const fuel = e.type === 'carburant' ? fuelInfo(events, store.fuelIntervals(), e) : null;
  // Plusieurs clients : on compare au premier.
  const client = clients.split(', ')[0];
  const usual = client ? usualOnSite(events, allWaybills, e, client) : null;
  const note = [
    skipped ? 'Pas de temps sur place' : onSite ? `${durationLabel(onSite)} sur place` : 'Fin pas encore notée',
  ];
  if (usual) note.push(`${durationLabel(usual)} d’habitude chez ce client`);

  return (
    <>
      <div className={`step-hero tone-${e.type}`}>
        {withEnd ? (
          <>
            <div className="step-times">
              <span>
                <small>Arrivée</small>
                <b>{timeLabel(e.occurred_at)}</b>
              </span>
              <ArrowRight size={30} aria-hidden />
              <span className="step-end">
                <small>Fin</small>
                <b>{e.finished_at && !skipped ? timeLabel(e.finished_at) : '—'}</b>
              </span>
            </div>
            <span className="step-hero-note">{note.join(' · ')}</span>
          </>
        ) : fuel ? (
          <>
            <div className="step-times">
              <span>
                <small>Gasoil</small>
                <b>{e.diesel_l != null ? litres(e.diesel_l) : '—'}</b>
              </span>
              <span className="step-end">
                {fuel.full ? (
                  <>
                    <small>Conso</small>
                    <b>
                      {fuel.rate != null ? formatRate(fuel.rate) : '—'}
                      {fuel.rate != null && <small> L/100</small>}
                    </b>
                  </>
                ) : (
                  <>
                    <small>Depuis le plein</small>
                    <b>{kmText(fuel.km)}</b>
                  </>
                )}
              </span>
            </div>
            <span className="step-hero-note">{fuel.note.join(' · ')}</span>
          </>
        ) : (
          <div className="step-times">
            <span>
              <small>Heure</small>
              <b>{timeLabel(e.occurred_at)}</b>
            </span>
          </div>
        )}
      </div>

      <div className="step-grid">
        {/* Carburant avec frise : le lieu est sur la dernière ligne de la frise. */}
        {!fuel?.trail.length && (
          <div className="step-tile step-wide">
            <span className={`step-place-icon tone-${e.type}`} aria-hidden>
              {clients ? <Factory size={20} /> : <MapPin size={20} />}
            </span>
            <div>
              <b>{clients || place}</b>
              {clients && <span>{place}</span>}
            </div>
          </div>
        )}

        {fuel && fuel.trail.length > 0 && <FuelTrail fuel={fuel} />}

        {e.type === 'changement_camion' ? (
          <>
            {truckTile('Camion rendu', e.prev_tractor_plate, e.prev_trailer_plate, e.prev_odometer_km)}
            {truckTile('Camion pris', e.tractor_plate, e.trailer_plate, e.odometer_km)}
          </>
        ) : (
          <>
            <div className="step-tile">
              <small>Compteur</small>
              <b>{kmText(e.odometer_km)}</b>
            </div>
            <div className="step-tile">
              <small>Camion</small>
              <b className="plate">{e.tractor_plate || '—'}</b>
              {e.trailer_plate && <span className="plate">{e.trailer_plate}</span>}
            </div>
          </>
        )}
      </div>

      {rest}

      {withEnd && waybills.length > 0 && (
        <div className="lv-group">
          <span className="field-name">{e.type === 'chargement' ? 'Lettres chargées' : 'Lettres livrées'}</span>
          {waybills.map(lvTile)}
        </div>
      )}

      {e.notes && (
        <p className="step-notes">
          <MessageSquare size={18} aria-hidden />
          {e.notes}
        </p>
      )}
    </>
  );
}

type FuelInfo = ReturnType<typeof fuelInfo>;

/** Fiche carburant : passages depuis le dernier plein, conso (plein complet) comparée à l'habitude. */
function fuelInfo(events: TripEvent[], intervals: FuelInterval[], e: TripEvent) {
  const full = isFullTank(e);
  const trail = sinceLastFull(events, e);
  const first = trail[0];
  const km = first?.odometer_km != null && e.odometer_km != null ? e.odometer_km - first.odometer_km : null;
  const interval = full ? intervals.find((i) => i.toId === e.id) : undefined;
  const rate = interval && !interval.problem ? intervalRate(interval) : null;
  // Habitude : les pleins d'avant celui-ci (jamais lui-même).
  const before = new Date(Date.parse(e.occurred_at) - 1);
  const others = intervals.filter((i) => i.toId !== e.id);
  const usual = rate != null ? averageRate(recentIntervals(others, before, plateKey(e.tractor_plate))) : null;

  const note = [timeLabel(e.occurred_at), `${e.station ?? 'Station ?'} · ${full ? 'plein complet' : 'complément'}`];
  if (e.adblue_l != null) note.push(`AdBlue ${litres(e.adblue_l)}`);
  if (rate != null && usual != null) {
    const d = rate - usual;
    note.push(
      Math.abs(d) < 0.05
        ? 'comme d’habitude'
        : `${formatRate(Math.abs(d))} L/100 de ${d > 0 ? 'plus' : 'moins'} que d’habitude (${formatRate(usual)})`,
    );
  } else if (interval?.problem) note.push(`conso non calculée : ${interval.problem}`);
  return { full, trail, km, rate, note, liters: trail.slice(1).reduce((n, f) => n + (f.diesel_l ?? 0), 0) };
}

/** Frise du dernier plein à cette étape : chaque passage à la pompe et les km entre deux. */
function FuelTrail({ fuel }: { fuel: FuelInfo }) {
  const { trail, full, rate } = fuel;
  return (
    <div className="step-tile fuel-trail tone-carburant">
      <small>Depuis le dernier plein</small>
      <ol>
        {/* Le plus récent en premier, comme partout dans l'appli. */}
        {[...trail].reverse().map((f, i, rows) => {
          const newerKm = rows[i - 1]?.odometer_km;
          const title =
            i === 0
              ? full
                ? 'Ce plein'
                : 'Ce complément'
              : `${isFullTank(f) ? 'Plein' : 'Complément'}${f.station ? ` ${f.station}` : ''}`;
          return (
            <Fragment key={f.id}>
              {i > 0 && (
                <li className="fuel-gap">
                  {newerKm != null && f.odometer_km != null ? kmText(newerKm - f.odometer_km) : '? km'}
                </li>
              )}
              <li className={`${isFullTank(f) ? '' : 'fuel-topup'}${i === 0 ? ' fuel-current' : ''}`}>
                <div>
                  <b>{title}</b>
                  <span>
                    {[format(parseISO(f.occurred_at), 'EEE d', { locale: fr }), f.city, kmText(f.odometer_km)]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </div>
                <b>{f.diesel_l != null ? litres(f.diesel_l) : '—'}</b>
              </li>
            </Fragment>
          );
        })}
      </ol>
      <div className="fuel-total">
        <span>
          {kmText(fuel.km)} · {litres(fuel.liters)}
        </span>
        <b>{rate != null ? `${formatRate(rate)} L/100` : full ? '—' : 'conso au prochain plein'}</b>
      </div>
    </div>
  );
}
