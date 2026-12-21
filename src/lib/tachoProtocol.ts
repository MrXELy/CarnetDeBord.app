// Protocole de l'interface ITS du chronotachygraphe (smart V2), sans Bluetooth : calculs purs et testés.
// Transport : spécification CORTE « Transport protocol for ITS » (paquets avec en-tête de 2 octets).
// Au-dessus : diagnostic UDS (ISO 14229), lecture par identifiant (service 0x22).
// Détails : .claude/rules/chrono-bluetooth.md

// Services et caractéristiques BLE (spécification CORTE, identiques sur tous les chronos smart V2).
export const TACHO_UUID = {
  downloadService: 'eef90782-55dd-4388-b80b-695aba7a69b5',
  downloadFifo: '29d3a479-1592-47df-80a4-afa742d369bb',
  downloadCredits: 'db9c4128-bff3-41fe-a306-fb6f9a8aeb2d',
  diagService: 'fa213def-aef4-475c-bcea-0a8d69073efc',
  diagFifo: 'e413960c-75ba-4ca9-8a67-99bc052a1b13',
  diagCredits: 'e168d1a6-304f-42b4-ab96-4cd1d4efebd9',
} as const;

// Valeur de crédits qui ferme (ou refuse) la connexion série.
export const CREDITS_CLOSE = 0xff;

export function toHex(bytes: Uint8Array | number[]): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
}

// « 22 F9 05 », « 22f905 » ou « 22-F9-05 » → octets ; null si ce n'est pas de l'hexadécimal valide.
export function parseHex(text: string): Uint8Array | null {
  const clean = text.replace(/[\s:,-]/g, '');
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

// Découpe un message en paquets : le 1er commence par [nombre total de paquets, 1],
// les suivants par [0, numéro du paquet]. maxPayload = place pour les données dans un paquet (sans l'en-tête).
export function splitMessage(data: Uint8Array, maxPayload: number): Uint8Array[] {
  const count = Math.max(1, Math.ceil(data.length / maxPayload));
  if (count > 255) throw new Error('Message trop long pour le transport ITS');
  const packets: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const part = data.subarray(i * maxPayload, (i + 1) * maxPayload);
    const packet = new Uint8Array(part.length + 2);
    packet[0] = i === 0 ? count : 0;
    packet[1] = i + 1;
    packet.set(part, 2);
    packets.push(packet);
  }
  return packets;
}

// Reconstitue les messages à partir des paquets reçus, dans l'ordre d'arrivée.
export class PacketAssembler {
  private expected = 0;
  private next = 0;
  private parts: Uint8Array[] = [];

  // Renvoie le message complet quand le dernier paquet arrive, sinon null.
  // Lève une erreur si un paquet manque ou arrive dans le désordre (le message en cours est alors abandonné).
  push(packet: Uint8Array): Uint8Array | null {
    if (packet.length < 2) throw new Error('Paquet trop court');
    const [total, index] = packet;
    if (index === 1) {
      if (total === 0) throw new Error('Premier paquet sans nombre de paquets');
      this.expected = total;
      this.next = 1;
      this.parts = [];
    } else if (this.expected === 0 || index !== this.next) {
      const expected = this.next;
      this.reset();
      throw new Error(`Paquet ${index} reçu, attendu ${expected || 1}`);
    }
    this.parts.push(packet.subarray(2));
    this.next++;
    if (this.next <= this.expected) return null;
    const message = concat(this.parts);
    this.reset();
    return message;
  }

  reset() {
    this.expected = 0;
    this.next = 0;
    this.parts = [];
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// Requête UDS « ReadDataByIdentifier » : 22 hh ll.
export function readDidRequest(did: number): Uint8Array {
  return new Uint8Array([0x22, (did >> 8) & 0xff, did & 0xff]);
}

export type UdsResponse =
  | { kind: 'positive'; service: number; data: Uint8Array }
  | { kind: 'negative'; service: number; code: number }
  | { kind: 'pending'; service: number };

// Réponse UDS : positive = service + 0x40, négative = 7F service code (code 0x78 : « patientez »).
export function parseUdsResponse(message: Uint8Array): UdsResponse | null {
  if (message.length === 0) return null;
  if (message[0] === 0x7f) {
    if (message.length < 3) return null;
    if (message[2] === 0x78) return { kind: 'pending', service: message[1] };
    return { kind: 'negative', service: message[1], code: message[2] };
  }
  if (message[0] < 0x40) return null;
  return { kind: 'positive', service: message[0] - 0x40, data: message.subarray(1) };
}

// Réponse positive à une lecture : 62 hh ll données → les données, si l'identifiant est bien celui demandé.
export function readDidData(response: UdsResponse | null, did: number): Uint8Array | null {
  if (!response || response.kind !== 'positive' || response.service !== 0x22) return null;
  const d = response.data;
  if (d.length < 2 || d[0] !== ((did >> 8) & 0xff) || d[1] !== (did & 0xff)) return null;
  return d.subarray(2);
}

const NRC: Record<number, string> = {
  0x10: 'refus général',
  0x11: 'service non pris en charge',
  0x12: 'sous-fonction non prise en charge',
  0x13: 'longueur de message incorrecte',
  0x14: 'réponse trop longue',
  0x21: 'occupé, réessayer',
  0x22: 'conditions non remplies',
  0x31: 'identifiant hors plage (inconnu)',
  0x33: 'accès refusé (sécurité)',
  0x7e: 'sous-fonction non disponible dans cette session',
  0x7f: 'service non disponible dans cette session',
};

export function nrcLabel(code: number): string {
  return `${NRC[code] ?? 'code inconnu'} (0x${code.toString(16).padStart(2, '0').toUpperCase()})`;
}

// Texte lisible si les octets sont surtout des caractères imprimables (VIN, numéros…).
export function asciiOrNull(bytes: Uint8Array): string | null {
  if (bytes.length === 0) return null;
  const printable = Array.from(bytes).filter((b) => b >= 0x20 && b < 0x7f).length;
  if (printable < bytes.length * 0.8) return null;
  return String.fromCharCode(...Array.from(bytes, (b) => (b >= 0x20 && b < 0x7f ? b : 0x2e))).trim();
}

// Identifiant du kilométrage (HighResolutionTotalVehicleDistance), trouvé sur un DTCO 4.1.
export const DID_ODOMETER = 0xf912;

// Kilométrage : 4 octets gros-boutistes, par pas de 5 m. null si la longueur ne convient pas.
export function decodeOdometer(bytes: Uint8Array): number | null {
  if (bytes.length !== 4) return null;
  const raw = ((bytes[0] << 24) >>> 0) + (bytes[1] << 16) + (bytes[2] << 8) + bytes[3];
  return (raw * 5) / 1000;
}

// Pistes pour reconnaître le kilométrage : entier non signé (gros-boutiste) avec plusieurs échelles.
// HighResolutionTotalVehicleDistance est en général compté par pas de 5 m (comme en J1939).
export function odometerGuesses(bytes: Uint8Array): { label: string; km: number }[] {
  if (bytes.length < 2 || bytes.length > 4) return [];
  let raw = 0;
  for (const b of bytes) raw = raw * 256 + b;
  return [
    { label: 'pas de 5 m', km: (raw * 5) / 1000 },
    { label: 'mètres', km: raw / 1000 },
    { label: 'hectomètres', km: raw / 10 },
    { label: 'km', km: raw },
  ];
}

// Le kilométrage semble plausible pour un camion (entre 1 000 et 5 000 000 km).
export function plausibleKm(km: number): boolean {
  return km >= 1000 && km <= 5_000_000;
}

// Temps du conducteur 1 (ISO 16844-7) repérés sur un DTCO 4.1 en comparant avec son écran, en minutes.
export const DRIVER_TIMES: { did: number; label: string }[] = [
  { did: 0xf923, label: 'Conduite continue' },
  { did: 0xf925, label: 'Pause cumulée' },
  { did: 0xf927, label: 'Durée de l’activité en cours' },
  { did: 0xf928, label: 'F928 (à identifier)' },
  { did: 0xf99b, label: 'Conduite du jour (probable)' },
  { did: 0xf99a, label: 'Conduite de la semaine' },
  { did: 0xf938, label: 'Conduite sur deux semaines' },
];

// Durée : 2 octets gros-boutistes en minutes ; 0xFAxx et plus = indisponible (convention J1939).
export function decodeMinutes(bytes: Uint8Array): number | null {
  if (bytes.length !== 2) return null;
  const raw = (bytes[0] << 8) | bytes[1];
  return raw >= 0xfa00 ? null : raw;
}

export function formatMinutes(minutes: number): string {
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}`;
}
