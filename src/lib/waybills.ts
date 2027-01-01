import type { Waybill } from '../types';

/** LV encore vide : créée automatiquement au chargement, sans rien de saisi ni de photo. */
export function isBlankWaybill(w: Waybill): boolean {
  return (
    !w.number?.trim() &&
    !w.shipper?.trim() &&
    !w.consignee?.trim() &&
    !w.planned_city?.trim() &&
    !w.goods?.trim() &&
    w.weight_kg == null &&
    !w.notes?.trim() &&
    w.photo_paths.length === 0
  );
}

/** Noms des LV d'une étape, sans doublon (« Placoplâtre, Knauf ») : chargeurs ou destinataires. */
export function namesOf(waybills: Waybill[], side: 'shipper' | 'consignee'): string {
  return [...new Set(waybills.map((w) => w[side]?.trim()).filter(Boolean))].join(', ');
}

/** Contenu d'une LV : « 26 pal bouteilles (18,7t) », poids en tonnes à 0,1 près ; vide si rien n'est saisi. */
export function waybillContent(w: Waybill): string {
  const tonnes = w.weight_kg ? `${(w.weight_kg / 1000).toLocaleString('fr-FR', { maximumFractionDigits: 1 })}t` : '';
  const goods = w.goods?.trim();
  return goods && tonnes ? `${goods} (${tonnes})` : goods || tonnes;
}
