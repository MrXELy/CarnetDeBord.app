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
const filters = [{ namePrefix: 'DTCO' }];

// Une étape GATT qui ne répond pas fait échouer l'ouverture au lieu de bloquer la page indéfiniment.
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${what} : pas de réponse en ${ms / 1000} s`)), ms),
    ),
  ]);
}

export class TachoLink {
  private fifo?: BluetoothRemoteGATTCharacteristic;
  private credits?: BluetoothRemoteGATTCharacteristic;
  private txCredits = 0;
  // Heure du dernier échange (indication reçue ou écriture), pour laisser souffler le chrono.
  private lastActivity = 0;
  private refused = false;
  // Déconnexion demandée par nous : ne pas l'attribuer au chrono dans le journal.
  private closing = false;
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
      if (!this.closing) this.log('⛔ Déconnecté par le chrono (ou hors de portée)');
      this.notify();
    });
  }

  get connected(): boolean {
    return !!this.device.gatt?.connected;
  }

  // Choix de l'appareil : fenêtre de Chrome, filtrée sur les noms « DTCO… ».
  // Chrono déjà autorisé pour ce site (sans la fenêtre de choix) : navigator.bluetooth.getDevices(),
  // disponible seulement si Chrome garde les autorisations Bluetooth. null sinon.
  static async remembered(log: Log): Promise<TachoLink | null> {
    if (!navigator.bluetooth?.getDevices) {
      log('getDevices() indisponible dans ce Chrome : la fenêtre de choix sera nécessaire');
      return null;
    }
    const devices = await navigator.bluetooth.getDevices();
    const device = devices.find((d) => d.name?.startsWith('DTCO'));
    log(device ? `Chrono déjà autorisé : ${device.name}` : 'Aucun chrono déjà autorisé');
    return device ? new TachoLink(device, log) : null;
  }

  static async pick(log: Log): Promise<TachoLink> {
    if (!navigator.bluetooth) throw new Error('Web Bluetooth indisponible : utilise Chrome (Android ou Mac) en https.');
    const device = await navigator.bluetooth.requestDevice({
      filters: [...filters, { services: [TACHO_UUID.diagService] }],
      optionalServices: [TACHO_UUID.diagService, TACHO_UUID.downloadService],
    });
    log(`Appareil choisi : ${device.name ?? '(sans nom)'}`);
    return new TachoLink(device, log);
  }

  // Connexion, abonnement (déclenche l'appairage si besoin), puis échange des crédits.
  // Appareil déjà appairé (schéma « bonded » de la spec CORTE) : le chrono attend nos crédits juste après
  // la connexion et coupe au bout d'environ 1 s sans eux. On les envoie donc dès les indications actives,
  // sans pause, et on les renvoie si le chrono ne répond pas.
  // creditsFirst : crédits écrits dès les caractéristiques trouvées, avant l'abonnement (schéma « bonded »).
  // subs : abonnements à faire, dans l'ordre (essai : à la reconnexion le chrono coupe ~63 ms après le dernier).
  // creditsEarly : crédits écrits juste après le premier abonnement (fin de l'appairage) : sur Android le chrono
  // affiche « échec » et coupe ~0,8 s après l'appairage si la session n'est pas ouverte, l'abonnement FIFO est trop long.
  async open(
    creditsFirst = false,
    subs: ('credits' | 'fifo')[] = ['credits', 'fifo'],
    creditsEarly = false,
    initialCredits = 1,
  ): Promise<void> {
    const gatt = this.device.gatt;
    if (!gatt) throw new Error('Pas de GATT sur cet appareil');
    this.reset();
    const t0 = Date.now();
    const step = (text: string) => this.log(`[+${Date.now() - t0} ms] ${text}`);
    step(`Connexion à ${this.device.name ?? '?'} (identifiant Chrome ${this.device.id})…`);
    await within(gatt.connect(), 15000, 'Connexion');
    step('Connecté. Recherche du service Diagnostics…');
    const service = await within(gatt.getPrimaryService(TACHO_UUID.diagService), 10000, 'Recherche du service');
    this.credits = await within(service.getCharacteristic(TACHO_UUID.diagCredits), 5000, 'Caractéristique Credits');
    this.fifo = await within(service.getCharacteristic(TACHO_UUID.diagFifo), 5000, 'Caractéristique FIFO');
    step('Caractéristiques trouvées');
    // Mêmes fonctions à chaque ouverture : retirées puis remises, pour ne jamais compter deux fois.
    this.credits.removeEventListener('characteristicvaluechanged', this.onCredits);
    this.fifo.removeEventListener('characteristicvaluechanged', this.onFifo);
    this.credits.addEventListener('characteristicvaluechanged', this.onCredits);
    this.fifo.addEventListener('characteristicvaluechanged', this.onFifo);
    let sent = creditsFirst;
    if (creditsFirst) {
      step('Crédits envoyés avant l’abonnement');
      await this.grant(initialCredits);
    }
    // L'activation des indications demande une liaison chiffrée : l'appairage se lance ici si besoin
    // (code à 6 chiffres à comparer avec l'écran du chrono).
    const names = subs.map((k) => (k === 'fifo' ? 'FIFO' : 'Credits'));
    step(`Activation des indications (${names.join(' puis ') || 'aucune'})…`);
    for (const [i, k] of subs.entries()) {
      // Long délai pour le premier : l'appairage (comparaison du code à 6 chiffres) se fait pendant cette étape.
      await within(this[k]!.startNotifications(), i === 0 ? 60000 : 15000, `Abonnement ${names[i]}`);
      step(`Abonnement ${names[i]} fait`);
      if (creditsEarly && !sent) {
        sent = true;
        await this.grant(initialCredits);
      }
    }
    step('Indications actives');
    for (let attempt = 1; attempt <= 4; attempt++) {
      if (!(sent && attempt === 1)) await this.grant(initialCredits);
      if (await this.waitFor(() => this.txCredits > 0 || this.refused || !this.connected, 700)) break;
      step(`Pas de crédits du chrono (essai ${attempt})`);
    }
    if (!this.connected) throw new Error('Le chrono a coupé pendant l’ouverture');
    if (this.refused) throw new Error('Le chrono refuse la connexion (crédits 0xFF)');
    if (this.txCredits === 0) throw new Error('Le chrono n’a pas envoyé de crédits');
    step(`✅ Port série ouvert, le chrono accorde ${this.txCredits} crédit(s)`);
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

  // Fermeture propre (spec CORTE) : crédits 0xFF, attendre que le chrono réponde 0xFF, puis couper le Bluetooth.
  // sendClose = false : couper le Bluetooth sans prévenir le chrono (essai pour la reconnexion).
  async close(sendClose = true): Promise<void> {
    this.closing = true;
    try {
      if (sendClose && this.connected && this.credits) {
        this.refused = false;
        await this.write(this.credits, new Uint8Array([CREDITS_CLOSE]), 'Credits');
        const answered = await this.waitFor(() => this.refused || !this.connected, 2000);
        if (!this.connected) this.log('Le chrono a coupé de lui-même après la fermeture');
        else this.log(answered ? 'Le chrono a confirmé la fermeture (0xFF)' : 'Pas de confirmation du chrono en 2 s');
      }
    } catch (err) {
      this.log(`Fermeture : ${(err as Error).message}`);
    }
    this.device.gatt?.disconnect();
    this.log('Déconnecté');
    this.closing = false;
  }

  private async send(data: Uint8Array) {
    if (!this.fifo) throw new Error('Pas connecté');
    // Attendre QUIET_MS sans aucun échange (les crédits du chrono arrivent parfois juste après sa réponse).
    for (let quiet = QUIET_MS - (Date.now() - this.lastActivity); quiet > 0;) {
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
    this.closing = false;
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
