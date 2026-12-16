// Ajoute aux données de démo les exports CSV de l'appli (Options → étapes et lettres de voiture).
//
//   node scripts/import-csv.mjs <etapes.csv> <lettres-de-voiture.csv>
//
// Les étapes de data/demo-events.json antérieures au premier jour du CSV sont gardées, les autres
// remplacées. Le CSV n'a pas de positions GPS : elles sont cherchées sur geo.api.gouv.fr (centre de la commune).

import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

// Dates et heures du CSV à l'heure de Paris.
process.env.TZ = 'Europe/Paris';

const [eventsCsv, waybillsCsv] = process.argv.slice(2);
if (!eventsCsv || !waybillsCsv) {
  console.error('Usage : node scripts/import-csv.mjs <etapes.csv> <lettres-de-voiture.csv>');
  process.exit(1);
}
const OUT = 'data/demo-events.json';

/** Lignes d'un CSV « ; » avec guillemets, en objets par nom de colonne. */
function readCsv(path) {
  const text = readFileSync(path, 'utf8').replace(/^﻿/, '');
  const rows = [[]];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ';') rows.at(-1).push(cell), (cell = '');
    else if (c === '\n') rows.at(-1).push(cell.replace(/\r$/, '')), rows.push([]), (cell = '');
    else cell += c;
  }
  if (cell || rows.at(-1).length) rows.at(-1).push(cell);
  const [head, ...body] = rows.filter((r) => r.length > 1);
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}

const text = (v) => (v?.trim() ? v.trim() : null);
const num = (v) => (v?.trim() ? Number(v.replace(',', '.')) : null);
/** « 16/10/2026 » et « 06:30 » (Paris) → instant UTC. */
const instant = (d, h) => new Date(`${d.split('/').reverse().join('-')}T${h}:00`).toISOString();
const list = (v) => (v ? v.split(', ') : []);

const TYPES = {
  'Début de journée': 'debut_journee',
  Chargement: 'chargement',
  Livraison: 'livraison',
  Carburant: 'carburant',
  'Changement de camion': 'changement_camion',
  'Fin de journée': 'fin_journee',
};

// Centre des communes, une demande à la fois (geo.api.gouv.fr : ~50 par seconde autorisées).
const places = new Map();
async function locate(city, postcode) {
  const key = `${city}|${postcode}`;
  if (!places.has(key)) {
    const get = (q) =>
      fetch(`https://geo.api.gouv.fr/communes?${q}&fields=centre&limit=1`).then((r) => r.json());
    const name = encodeURIComponent(city);
    const found =
      (await get(`nom=${name}&codePostal=${postcode}`))[0] ??
      (await get(`codePostal=${postcode}`))[0] ??
      (await get(`nom=${name}`))[0];
    if (!found) console.warn(`Position introuvable : ${city} (${postcode})`);
    const [lon, lat] = found?.centre.coordinates ?? [null, null];
    places.set(key, { lat, lon });
  }
  return places.get(key);
}

const now = new Date().toISOString();
const events = [];
const byNumber = new Map(); // n° de LV → { loading, delivery }
for (const r of readCsv(eventsCsv)) {
  const type = TYPES[r['Type']];
  if (!type) throw new Error(`Type inconnu : ${r['Type']}`);
  const occurred_at = instant(r['Date'], r['Heure']);
  let finished_at = r['Heure de fin'] ? instant(r['Date'], r['Heure de fin']) : null;
  if (finished_at && finished_at < occurred_at) finished_at = new Date(Date.parse(finished_at) + 864e5).toISOString();
  const e = {
    id: randomUUID(),
    type,
    occurred_at,
    tractor_plate: r['Tracteur'],
    trailer_plate: r['Remorque'],
    odometer_km: num(r['Kilométrage']),
    city: r['Ville'],
    postcode: text(r['Code postal']),
    department: text(r['Département']),
    country_code: text(r['Pays']),
    ...(await locate(r['Ville'], r['Code postal'])),
    notes: text(r['Remarques']),
    station: text(r['Station']),
    diesel_l: num(r['Gasoil (L)']),
    adblue_l: num(r['AdBlue (L)']),
    full_tank: type === 'carburant' ? r['Plein complet'] === 'Oui' : null,
    finished_at,
    prev_tractor_plate: text(r['Tracteur rendu']),
    prev_trailer_plate: text(r['Remorque rendue']),
    prev_odometer_km: num(r['Kilométrage camion rendu']),
    updated_at: now,
    deleted_at: null,
  };
  events.push(e);
  for (const n of list(r['N° lettre de voiture'])) {
    const link = byNumber.get(n) ?? {};
    if (type === 'chargement') link.loading = e.id;
    if (type === 'livraison') link.delivery = e.id;
    byNumber.set(n, link);
  }
}

// LV sans numéro : reliées par la date et l'heure de leurs étapes.
const at = (type, d, h) => (d ? events.find((e) => e.type === type && e.occurred_at === instant(d, h))?.id : null);
const waybills = readCsv(waybillsCsv).map((r) => {
  const link = (r['N° lettre de voiture'] && byNumber.get(r['N° lettre de voiture'])) || {};
  const loading = link.loading ?? at('chargement', r['Date chargement'], r['Heure chargement']) ?? null;
  const delivery = link.delivery ?? at('livraison', r['Date livraison'], r['Heure livraison']) ?? null;
  if (!loading && !delivery) console.warn(`LV sans étape : ${r['N° lettre de voiture'] || '(sans n°)'}`);
  return {
    id: randomUUID(),
    loading_event_id: loading,
    delivery_event_id: delivery,
    number: text(r['N° lettre de voiture']),
    shipper: text(r['Expéditeur']),
    consignee: text(r['Client']),
    planned_city: text(r['Ville prévue']),
    goods: text(r['Marchandise']),
    weight_kg: num(r['Poids (kg)']),
    notes: text(r['Remarque']),
    photo_paths: [],
    updated_at: now,
    deleted_at: null,
  };
});

// Anciennes données de démo gardées jusqu'au premier jour du CSV.
const old = JSON.parse(readFileSync(OUT, 'utf8'));
const demo = Array.isArray(old) ? { events: old } : old;
const start = events.map((e) => e.occurred_at).sort()[0].slice(0, 10);
const kept = demo.events.filter((e) => e.occurred_at.slice(0, 10) < start);
const keptIds = new Set(kept.map((e) => e.id));
const keptWaybills = (demo.waybills ?? []).filter(
  (w) => keptIds.has(w.loading_event_id) || keptIds.has(w.delivery_event_id),
);

writeFileSync(
  OUT,
  JSON.stringify({ ...demo, events: [...kept, ...events], waybills: [...keptWaybills, ...waybills] }, null, 1),
);
console.log(
  `${OUT} : ${kept.length} anciennes étapes gardées + ${events.length} nouvelles, ${waybills.length} LV ajoutées.`,
);
