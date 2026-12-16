import { addDays, getISOWeekYear, parseISO } from 'date-fns';
import { Search, X } from 'lucide-react';
import { useState } from 'react';
import { weekLabel, weekStart } from '../lib/dates';
import { applyStepChanges, placeOf } from '../lib/places';
import { normalize } from '../lib/search';
import { useSheet } from '../lib/useSheet';
import { swipeStep, useSwipe } from '../lib/useSwipe';
import { useEvents } from '../lib/useEvents';
import { isInTruck, waybillStatus, type Waybill } from '../types';
import WaybillForm from './WaybillForm';
import WaybillLine from './WaybillLine';

export type WaybillFilter = 'a_completer' | 'dans_camion' | 'toutes';

const FILTERS: { value: WaybillFilter; label: string }[] = [
  { value: 'a_completer', label: 'À compléter' },
  { value: 'dans_camion', label: 'Dans le camion' },
  { value: 'toutes', label: 'Toutes' },
];

const WEEKS_STEP = 2;

interface Props {
  initialFilter: WaybillFilter;
  onClose: () => void;
}

export default function WaybillsPage({ initialFilter, onClose }: Props) {
  const { waybills, store } = useEvents();
  const [filter, setFilter] = useState(initialFilter);
  // Sens de l'animation au changement d'onglet : la liste glisse dans le sens du geste.
  const [slide, setSlide] = useState<'next' | 'prev' | 'fade'>('fade');
  const [query, setQuery] = useState('');
  // « Toutes » : semaines affichées, 2 par 2 pour garder la liste courte (la recherche, elle, voit tout).
  const [shownWeeks, setShownWeeks] = useState(WEEKS_STEP);
  const [editing, setEditing] = useState<Waybill | null>(null);

  const sheet = useSheet(onClose);

  const order = FILTERS.map((f) => f.value);

  function showFilter(next: WaybillFilter) {
    if (next === filter) return;
    setSlide(order.indexOf(next) > order.indexOf(filter) ? 'next' : 'prev');
    setFilter(next);
  }

  // Glisser vers la gauche → onglet suivant, vers la droite → précédent (rien au bout).
  const swipe = useSwipe((direction) => showFilter(swipeStep(order, filter, direction)));

  // Date de référence d'une LV : son chargement, sinon sa livraison.
  const dateOf = (w: Waybill) =>
    store.event(w.loading_event_id)?.occurred_at ?? store.event(w.delivery_event_id)?.occurred_at ?? w.updated_at;

  const q = normalize(query.trim());
  const list = waybills
    .filter((w) => {
      if (filter === 'a_completer' && waybillStatus(w) !== 'a_completer') return false;
      if (filter === 'dans_camion' && !isInTruck(w)) return false;
      if (!q) return true;
      return [w.number, w.consignee, w.shipper, w.planned_city, w.goods].some((v) => v && normalize(v).includes(q));
    })
    .sort((a, b) => dateOf(b).localeCompare(dateOf(a)));

  // Regroupées par semaine (celle de leur chargement), la plus récente en premier comme la liste.
  const thisWeek = weekStart(new Date()).getTime();
  // Année de la semaine (celle de son numéro), ajoutée au titre quand ce n'est pas l'année en cours.
  const yearOf = (start: Date) => getISOWeekYear(addDays(start, 1));
  const thisYear = yearOf(new Date(thisWeek));
  const weeks: [string, Waybill[]][] = [];
  for (const w of list) {
    const start = weekStart(parseISO(dateOf(w)));
    const label =
      start.getTime() === thisWeek
        ? 'Cette semaine'
        : weekLabel(start) + (yearOf(start) !== thisYear ? ` ${yearOf(start)}` : '');
    const last = weeks[weeks.length - 1];
    if (last?.[0] === label) last[1].push(w);
    else weeks.push([label, [w]]);
  }

  const visibleWeeks = filter === 'toutes' && !q ? weeks.slice(0, shownWeeks) : weeks;

  const count = (f: WaybillFilter) =>
    f === 'a_completer'
      ? waybills.filter((w) => waybillStatus(w) === 'a_completer').length
      : f === 'dans_camion'
        ? waybills.filter(isInTruck).length
        : waybills.length;

  const editingLoading = editing ? store.event(editing.loading_event_id) : null;
  const editingDelivery = editing ? store.event(editing.delivery_event_id) : null;

  return (
    <>
      <div className="modal-backdrop" ref={sheet.ref} onClick={sheet.close}>
        <div className="modal" onClick={(e) => e.stopPropagation()}>
          <header className="modal-header" {...sheet.handle}>
            <button type="button" className="icon-btn" onClick={sheet.close} aria-label="Fermer">
              <X size={22} />
            </button>
            <h2>Lettres de voiture</h2>
          </header>

          <div className="modal-body" {...swipe}>
            <div className="segmented stacked">
              {FILTERS.map((f) => (
                <button
                  type="button"
                  key={f.value}
                  className={filter === f.value ? 'selected' : ''}
                  onClick={() => showFilter(f.value)}
                >
                  <span className="segmented-count">{count(f.value)}</span>
                  <span className="segmented-label">{f.label}</span>
                </button>
              ))}
            </div>

            <label className="search">
              <Search size={18} aria-hidden />
              <input
                type="search"
                placeholder="N°, client, expéditeur…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Rechercher une lettre de voiture"
              />
            </label>

            {list.length === 0 ? (
              <p className={`empty muted slide-${slide}`} key={filter}>
                {filter === 'a_completer' && !q
                  ? 'Toutes les lettres de voiture sont complètes.'
                  : 'Aucune lettre de voiture.'}
              </p>
            ) : (
              <div className={`lv-list slide-${slide}`} key={filter}>
                {visibleWeeks.map(([label, items]) => (
                  <section key={label} className="lv-week">
                    <h3 className="lv-week-title">{label}</h3>
                    {items.map((w) => (
                      <WaybillLine key={w.id} waybill={w} onClick={() => setEditing(w)} showStatus />
                    ))}
                  </section>
                ))}
                {visibleWeeks.length < weeks.length && (
                  <button type="button" className="btn-secondary" onClick={() => setShownWeeks((n) => n + WEEKS_STEP)}>
                    Afficher 2 semaines de plus
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {editing && (
        <WaybillForm
          waybill={editing}
          isNew={false}
          steps={{
            loading: editingLoading ? { place: placeOf(editingLoading), at: editingLoading.occurred_at } : undefined,
            delivery: editingDelivery ? { at: editingDelivery.occurred_at } : undefined,
          }}
          onSave={(w, changes) => {
            // Lieu ou dates changés depuis la fiche : les étapes, et leurs autres LV, suivent.
            // Avant la LV : un chargement à créer doit exister avant qu'elle y fasse référence.
            const plates = editingDelivery
              ? { tractor: editingDelivery.tractor_plate, trailer: editingDelivery.trailer_plate }
              : undefined;
            applyStepChanges(store, editingLoading?.id, editingDelivery?.id, changes, plates);
            store.saveWaybill(w);
          }}
          onDelete={(w) => store.removeWaybill(w)}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}
