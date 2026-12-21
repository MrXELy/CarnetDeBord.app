// Liaison Bluetooth (Web Bluetooth) avec le chronotachygraphe, service « Diagnostics » de l'interface ITS.
// Port série simulé de la spécification CORTE : FIFO pour les données, Credits pour le contrôle de flux.
// Page de test seulement (développement) : tout est écrit dans le journal pour comprendre ce qui se passe.

import {
  CREDITS_CLOSE,
  PacketAssembler,
  TACHO_UUID,
  parseUdsResponse,
  splitMessage,
  toHex,
} from '../lib/tachoProtocol';

// Taille utile d'un paquet avec le MTU minimal (23 octets − 3 d'en-tête ATT − 2 d'en-tête de paquet).
// Web Bluetooth ne donne pas le MTU négocié : on reste au minimum pour nos requêtes, toujours courtes.
const MAX_PAYLOAD = 18;

// Silence demandé avant d'envoyer une requête : le chrono coupe la liaison si une requête arrive quelques
// millisecondes après sa réponse (constaté sur DTCO 4.1 : coupure 150 ms après une requête envoyée 2 ms plus tard).
export const QUIET_MS = 400;

type Log = (text: string) => void;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class TachoLink {
  private fifo?: BluetoothRemoteGATTCharacteristic;
  private credits?: BluetoothRemoteGATTCharacteristic;
  private txCredits = 0;
  // Heure du dernier échange (indication reçue ou écriture), pour laisser souffler le chrono.
  private lastActivity = 0;
  private refused = false;
  private assembler = new PacketAssembler();
  private messages: Uint8Array[] = [];
  private wake?: () => void;
  // Les opérations GATT doivent se suivre : une seule écriture à la fois.
  private writes: Promise<unknown> = Promise.resolve();

  constructor(
    readonly device: BluetoothDevice,
    private log: Log,
  ) {
    device.addEventListener('gattserverdisconnected', () => {
      this.log('⛔ Déconnecté par le chrono (ou hors de portée)');
      this.notify();
    });
  }

  get connected(): boolean {
    return !!this.device.gatt?.connected;
  }

  // Choix de l'appareil : fenêtre de Chrome, filtrée sur les noms « DTCO… ».
  static async pick(log: Log): Promise<TachoLink> {
    if (!navigator.bluetooth) throw new Error('Web Bluetooth indisponible : utilise Chrome (Android ou Mac) en https.');
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: 'DTCO' }, { services: [TACHO_UUID.diagService] }],
      optionalServices: [TACHO_UUID.diagService, TACHO_UUID.downloadService],
    });
    log(`Appareil choisi : ${device.name ?? '(sans nom)'}`);
    return new TachoLink(device, log);
  }

  // Connexion, abonnement (déclenche l'appairage si besoin), puis échange des crédits.
  async open(initialCredits = 1): Promise<void> {
    const gatt = this.device.gatt;
    if (!gatt) throw new Error('Pas de GATT sur cet appareil');
    this.reset();
    this.log('Connexion…');
    await gatt.connect();
    this.log('Connecté. Recherche du service Diagnostics…');
    const service = await gatt.getPrimaryService(TACHO_UUID.diagService);
    this.credits = await service.getCharacteristic(TACHO_UUID.diagCredits);
    this.fifo = await service.getCharacteristic(TACHO_UUID.diagFifo);
    this.credits.addEventListener('characteristicvaluechanged', this.onCredits);
    this.fifo.addEventListener('characteristicvaluechanged', this.onFifo);
    // L'activation des indications demande une liaison chiffrée : Android lance l'appairage ici si besoin
    // (code à 6 chiffres à comparer avec l'écran du chrono).
    this.log('Activation des indications (Credits puis FIFO)…');
    await this.credits.startNotifications();
    await this.fifo.startNotifications();
    this.log('Indications actives. Pause de 1,5 s…');
    await sleep(1500);
    await this.grant(initialCredits);
    this.log('En attente des crédits du chrono…');
    if (!(await this.waitFor(() => this.txCredits > 0 || this.refused, 5000))) {
      throw new Error('Le chrono n’a pas envoyé de crédits (pas de réponse en 5 s)');
    }
    if (this.refused) throw new Error('Le chrono refuse la connexion (crédits 0xFF)');
    this.log(`✅ Port série ouvert, le chrono accorde ${this.txCredits} crédit(s)`);
  }

  // Envoie une requête UDS et attend la réponse (la réponse « patientez » 0x78 prolonge l'attente jusqu'à 2 min).
  async request(data: Uint8Array, timeoutMs = 5000): Promise<Uint8Array | null> {
    this.messages = [];
    await this.send(data);
    let deadline = Date.now() + timeoutMs;
    for (;;) {
      const ok = await this.waitFor(() => this.messages.length > 0 || !this.connected, deadline - Date.now());
      if (!ok || this.messages.length === 0) return null;
      const message = this.messages.shift()!;
      if (parseUdsResponse(message)?.kind === 'pending') {
        this.log('… le chrono demande de patienter');
        deadline = Date.now() + 120_000;
        continue;
      }
      return message;
    }
  }

  // Ferme le port série (crédits 0xFF) puis la connexion Bluetooth.
  async close(): Promise<void> {
    if (this.connected && this.credits) {
      try {
        await this.write(this.credits, new Uint8Array([CREDITS_CLOSE]), 'Credits');
      } catch {
        // déjà fermé
      }
    }
    this.device.gatt?.disconnect();
    this.log('Déconnecté');
  }

  private async send(data: Uint8Array) {
    if (!this.fifo) throw new Error('Pas connecté');
    // Attendre QUIET_MS sans aucun échange (les crédits du chrono arrivent parfois juste après sa réponse).
    for (let quiet = QUIET_MS - (Date.now() - this.lastActivity); quiet > 0; ) {
      await sleep(quiet);
      quiet = QUIET_MS - (Date.now() - this.lastActivity);
    }
    for (const packet of splitMessage(data, MAX_PAYLOAD)) {
      if (!(await this.waitFor(() => this.txCredits > 0 || !this.connected, 5000)) || !this.connected) {
        throw new Error('Plus de crédits pour envoyer (le chrono n’en redonne pas)');
      }
      this.txCredits--;
      await this.write(this.fifo, packet, 'FIFO');
    }
  }

  private grant(n: number) {
    return this.write(this.credits!, new Uint8Array([n]), 'Credits');
  }

  // Écriture « sans réponse » (seule permise par le chrono), à la suite des précédentes.
  private write(char: BluetoothRemoteGATTCharacteristic, bytes: Uint8Array, label: string): Promise<void> {
    const run = async () => {
      this.log(`→ ${label} : ${toHex(bytes)}`);
      this.lastActivity = Date.now();
      await char.writeValueWithoutResponse(bytes as Uint8Array<ArrayBuffer>);
    };
    const done = this.writes.then(run, run);
    this.writes = done.catch(() => undefined);
    return done;
  }

  private onCredits = (e: Event) => {
    const bytes = valueOf(e);
    this.lastActivity = Date.now();
    this.log(`← Credits : ${toHex(bytes)}`);
    for (const b of bytes) {
      if (b === CREDITS_CLOSE) this.refused = true;
      else this.txCredits += b;
    }
    this.notify();
  };

  private onFifo = (e: Event) => {
    const packet = valueOf(e);
    this.lastActivity = Date.now();
    this.log(`← FIFO : ${toHex(packet)}`);
    // Un crédit rendu pour chaque paquet reçu : le chrono peut envoyer le suivant.
    this.grant(1).catch((err) => this.log(`Erreur en rendant un crédit : ${String(err)}`));
    try {
      const message = this.assembler.push(packet);
      if (message) {
        this.messages.push(message);
        this.notify();
      }
    } catch (err) {
      this.log(`⚠️ ${(err as Error).message}`);
    }
  };

  private reset() {
    this.txCredits = 0;
    this.refused = false;
    this.messages = [];
    this.assembler.reset();
  }

  private notify() {
    this.wake?.();
  }

  // Attend qu'une condition soit vraie (réveillé à chaque indication reçue), au plus timeoutMs.
  private async waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
    const end = Date.now() + Math.max(0, timeoutMs);
    while (!condition()) {
      const left = end - Date.now();
      if (left <= 0) return false;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, Math.min(left, 250));
        this.wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
    }
    return true;
  }
}

function valueOf(e: Event): Uint8Array {
  const v = (e.target as BluetoothRemoteGATTCharacteristic).value;
  return v ? new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)) : new Uint8Array();
}
