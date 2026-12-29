import { addHours, getISOWeek, isSameDay } from 'date-fns';
import { CalendarDays, CalendarCheck, Map as MapIcon, X } from 'lucide-react';
import { useEffect, useMemo, useRef } from 'react';
import { listWeeks, monthLabel, weekLabel, weekStart } from '../lib/dates';
import { periodAt, type Period } from '../lib/stats';
import { useEvents } from '../lib/useEvents';
import { useSheet } from '../lib/useSheet';

interface Props {
  /** Semaine affichée actuellement (mise en évidence dans la liste). */
  current: Date;
  onPick: (start: Date) => void;
  /** Ouvre la carte d'un mois, ou sans période, celle de dates à choisir. */
  onPeriodMap: (month?: Period) => void;
  /** Ouvre la carte d'une semaine. */
  onWeekMap: (start: Date) => void;
  onClose: () => void;
}

/** Liste des semaines travaillées, groupées par mois, et saut à une date. */
export default function WeekPicker({ current, onPick, onPeriodMap, onWeekMap, onClose }: Props) {
  const { events } = useEvents();
  const weeks = useMemo(() => listWeeks(events), [events]);
  const selected = useRef<HTMLButtonElement>(null);
  const datePicker = useRef<HTMLInputElement>(null);

  const sheet = useSheet(onClose);
  const thisWeek = weekStart(new Date());
  // Km du mois : somme des semaines qui ont des km (null si aucune).
  const monthKm = (list: typeof weeks) =>
    list.some((w) => w.km != null) ? list.reduce((sum, w) => sum + (w.km ?? 0), 0) : null;

  // La semaine affichée est visible dès l'ouverture, même loin dans la liste.
  useEffect(() => {
    selected.current?.scrollIntoView({ block: 'center', inline: 'nearest' });
  }, []);

  function pick(start: Date) {
    onPick(start);
    sheet.close();
  }

  // Regroupe les semaines par mois, dans l'ordre de la liste.
  const months: { label: string; weeks: typeof weeks }[] = [];
  for (const w of weeks) {
    const label = monthLabel(w.start);
    if (months.at(-1)?.label === label) months.at(-1)!.weeks.push(w);
    else months.push({ label, weeks: [w] });
  }

  return (
    <div className="modal-backdrop" ref={sheet.ref} onClick={sheet.close}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <header className="modal-header" {...sheet.handle}>
          <button type="button" className="icon-btn" onClick={sheet.close} aria-label="Fermer">
            <X size={22} />
          </button>
          <h2>Choisir une semaine</h2>
        </header>

        <div className="modal-body">
          <div className="row">
            <button type="button" className="btn-secondary btn-icon lv-add" onClick={() => pick(weekStart(new Date()))}>
              <CalendarCheck size={18} />
              Cette semaine
            </button>
            <button
              type="button"
              className="btn-secondary btn-icon lv-add"
              onClick={() => {
                const input = datePicker.current;
                if (!input) return;
                // Ouvre directement le calendrier du téléphone ; à défaut, simple clic sur le champ.
                if (typeof input.showPicker === 'function') input.showPicker();
                else input.click();
              }}
            >
              <CalendarDays size={18} />
              Aller à une date
            </button>
            <input
              ref={datePicker}
              type="date"
              className="date-jump"
              aria-label="Aller à une date"
              tabIndex={-1}
              onChange={(e) => {
                if (e.target.value) pick(weekStart(new Date(`${e.target.value}T12:00`)));
              }}
            />
          </div>
          {months.length > 0 && (
            <button type="button" className="btn-secondary btn-icon lv-add" onClick={() => onPeriodMap()}>
              <MapIcon size={18} />
              Carte d’une période
            </button>
          )}

          {months.length === 0 ? (
            <p className="empty muted">Aucune semaine enregistrée.</p>
          ) : (
            months.map((m) => (
              <section key={m.label} className="settings-group">
                <div className="month-head">
                  <h3>
                    {m.label}
                    {monthKm(m.weeks) != null && ` · ${monthKm(m.weeks)!.toLocaleString('fr-FR')} km`}
                  </h3>
                  <button
                    type="button"
                    className="btn-link btn-icon month-map-btn"
                    onClick={() => onPeriodMap(periodAt('mois', m.weeks[0].start))}
                    aria-label={`Carte de ${m.label.toLowerCase()}`}
                  >
                    <MapIcon size={16} />
                    Carte du mois
                  </button>
                </div>
                {m.weeks.map((w) => {
                  const isCurrent = isSameDay(w.start, current);
                  return (
                    <div className="week-line" key={w.start.getTime()}>
                      <button
                        type="button"
                        ref={isCurrent ? selected : undefined}
                        className={`week-row${isCurrent ? ' selected' : ''}`}
                        onClick={() => pick(w.start)}
                      >
                        <span className="week-row-number">S{getISOWeek(addHours(w.start, 2))}</span>
                        <span className="week-row-title">
                          {weekLabel(w.start).split(' · ')[1]}
                          {isSameDay(w.start, thisWeek) && ' · en cours'}
                        </span>
                        {/* Une seule ligne sur téléphone : les km, ou à défaut le nombre d'étapes. */}
                        <span className="week-row-meta">
                          {w.km != null
                            ? `${w.km.toLocaleString('fr-FR')} km`
                            : `${w.count} étape${w.count > 1 ? 's' : ''}`}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="icon-btn week-map-btn"
                        onClick={() => onWeekMap(w.start)}
                        title="Carte de la semaine"
                        aria-label={`Carte de la ${weekLabel(w.start).toLowerCase()}`}
                      >
                        <MapIcon size={18} />
                      </button>
                    </div>
                  );
                })}
              </section>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
