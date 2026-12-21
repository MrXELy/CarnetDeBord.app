// Page de test « chrono Bluetooth » (tacho.html, serveur de développement seulement).
// Connexion au service Diagnostics de l'interface ITS, lecture d'identifiants UDS, recherche du kilométrage.

import {
  DID_ODOMETER,
  DRIVER_TIMES,
  asciiOrNull,
  decodeMinutes,
  decodeOdometer,
  formatMinutes,
  nrcLabel,
  odometerGuesses,
  parseHex,
  parseUdsResponse,
  plausibleKm,
  readDidData,
  readDidRequest,
  toHex,
} from '../lib/tachoProtocol';
import { TachoLink } from './tachoLink';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const logBox = $<HTMLDivElement>('log');
const status = $<HTMLDivElement>('status');
const results = $<HTMLDivElement>('results');
const actionButtons = ['disconnect', 'km', 'scan', 'send'].map((id) => $<HTMLButtonElement>(id));
const connectButton = $<HTMLButtonElement>('connect');
const pickButton = $<HTMLButtonElement>('pick');
const scanButton = $<HTMLButtonElement>('scan');

let link: TachoLink | null = null;
let busy = false;
let scanning = false;
let stopScan = false;
// Prochain identifiant à lire : la recherche reprend là où elle s'est arrêtée (coupure, arrêt).
let nextDid = 0xf900;
// Identifiant pendant lequel la liaison a été perdue : s'il coupe une 2e fois, on le saute à la reprise.
let lostAt = -1;

function connectionLost(): never {
  if (lostAt === nextDid) {
    log(`${nextDid.toString(16).toUpperCase()} : 2e coupure sur cet identifiant, il sera sauté`);
    nextDid++;
  } else lostAt = nextDid;
  throw new Error('Connexion perdue : reconnecter puis relancer, la recherche reprendra ici');
}

function log(text: string) {
  const t = new Date().toLocaleTimeString('fr-FR', { hour12: false });
  const ms = String(new Date().getMilliseconds()).padStart(3, '0');
  logBox.textContent += `${t}.${ms}  ${text}\n`;
  logBox.scrollTop = logBox.scrollHeight;
}

function setStatus(text: string) {
  status.textContent = text;
}

function refresh() {
  const ready = !!link?.connected;
  connectButton.disabled = busy;
  pickButton.disabled = busy;
  for (const b of actionButtons) b.disabled = !ready || (busy && !(b === scanButton && scanning));
  scanButton.textContent = scanning ? 'Arrêter la recherche' : 'Chercher (F900–F9FF)';
}

// Lance une action en bloquant les boutons, et écrit l'erreur éventuelle dans le journal.
async function run(action: () => Promise<void>) {
  if (busy) return;
  busy = true;
  refresh();
  try {
    await action();
  } catch (err) {
    log(`❌ ${(err as Error).message ?? String(err)}`);
    setStatus(`Erreur : ${(err as Error).message ?? String(err)}`);
  } finally {
    busy = false;
    scanning = false;
    refresh();
  }
}

// Une lecture d'identifiant, avec le résultat expliqué.
async function readDid(did: number, timeoutMs = 4000): Promise<{ data: Uint8Array | null; text: string }> {
  const answer = await link!.request(readDidRequest(did), timeoutMs);
  const name = did.toString(16).toUpperCase();
  if (!answer) return { data: null, text: `${name} : pas de réponse` };
  const response = parseUdsResponse(answer);
  const data = readDidData(response, did);
  if (data) return { data, text: `${name} : ${toHex(data)}` };
  if (response?.kind === 'negative') return { data: null, text: `${name} : refus, ${nrcLabel(response.code)}` };
  return { data: null, text: `${name} : réponse inattendue ${toHex(answer)}` };
}

function addResult(did: number, data: Uint8Array) {
  const div = document.createElement('div');
  const ascii = asciiOrNull(data);
  const guesses = odometerGuesses(data).filter((g) => plausibleKm(g.km));
  const km = guesses.map((g) => `${g.km.toLocaleString('fr-FR', { maximumFractionDigits: 3 })} km (${g.label})`);
  // Temps de conduite et de pause (ISO 16844-7) : sans doute 2 octets en minutes, à comparer avec l'écran du chrono.
  const n = data.length === 2 ? (data[0] << 8) | data[1] : -1;
  const duration =
    n >= 0 && n < 0xfa00 ? `  ≈ ${Math.floor(n / 60)} h ${String(n % 60).padStart(2, '0')} si minutes` : '';
  div.textContent = `${did.toString(16).toUpperCase()} : ${toHex(data)}${ascii ? `  « ${ascii} »` : ''}${km.length ? `  → ${km.join(' ou ')}` : ''}${duration}`;
  if (km.length) div.className = 'km';
  results.append(div);
}

// Ouvre la liaison avec le chrono donné (ou déjà connu), en suivant ses déconnexions.
async function openLink(next: TachoLink) {
  if (link !== next) {
    if (link?.connected) await link.close();
    link = next;
    next.device.addEventListener('gattserverdisconnected', () => {
      setStatus('Déconnecté');
      refresh();
    });
  }
  setStatus('Connexion en cours… (accepter le code à 6 chiffres s’il apparaît)');
  try {
    await next.open(
      $<HTMLInputElement>('creditsFirst').checked,
      $<HTMLSelectElement>('subs').value.split(',').filter(Boolean) as ('credits' | 'fifo')[],
      $<HTMLInputElement>('creditsEarly').checked,
    );
  } catch (err) {
    // Ouverture ratée ou bloquée : couper la liaison Bluetooth pour pouvoir réessayer proprement.
    if (next.connected) next.device.gatt?.disconnect();
    throw err;
  }
  setStatus(`Connecté à ${next.device.name ?? 'chrono'}`);
  // Le chrono a coupé une session restée ~13 s sans requête : lire le km tout de suite.
  if ($<HTMLInputElement>('kmAtOnce').checked) {
    await readKm();
    await readTimes();
  }
  // Le chrono coupe si la requête suivante arrive après quelques secondes sans échange : enchaîner aussitôt.
  if ($<HTMLInputElement>('scanAtOnce').checked) await scan();
}

// « Connecter » : le chrono déjà choisi (ou autorisé lors d'une visite précédente), sinon la fenêtre de choix.
connectButton.onclick = () =>
  run(async () => {
    if (link?.connected) await link.close();
    await openLink(link ?? (await TachoLink.remembered(log)) ?? (await TachoLink.pick(log)));
  });

pickButton.onclick = () => run(async () => openLink(await TachoLink.pick(log)));

$<HTMLButtonElement>('disconnect').onclick = () =>
  run(async () => {
    await link?.close(!$<HTMLInputElement>('noClose').checked);
    setStatus('Déconnecté');
  });

async function readKm() {
  const { data, text } = await readDid(DID_ODOMETER);
  const km = data && decodeOdometer(data);
  const shown = km != null ? `Kilométrage : ${km.toLocaleString('fr-FR', { maximumFractionDigits: 3 })} km` : text;
  log(shown);
  setStatus(shown);
}

async function readTimes() {
  const shown: string[] = [];
  for (const { did, label } of DRIVER_TIMES) {
    const { data, text } = await readDid(did);
    const minutes = data && decodeMinutes(data);
    const line = minutes != null ? `${label} : ${formatMinutes(minutes)}` : `${label} : ${text}`;
    log(line);
    shown.push(line);
  }
  setStatus(shown.join(' · '));
}

$<HTMLButtonElement>('km').onclick = () =>
  run(async () => {
    await readKm();
    await readTimes();
  });

scanButton.onclick = () => {
  if (scanning) {
    stopScan = true;
    log('Arrêt demandé…');
    return;
  }
  run(scan);
};

// Recherche F900–F9FF, reprise là où elle s'était arrêtée.
async function scan() {
  scanning = true;
  stopScan = false;
  refresh();
  if (nextDid > 0xf9ff) {
    nextDid = 0xf900;
    results.textContent = '';
  }
  if (nextDid === 0xf900) log('Recherche depuis F900');
  else log(`Reprise de la recherche à ${nextDid.toString(16).toUpperCase()}`);
  let found = results.childElementCount;
  for (; nextDid <= 0xf9ff && !stopScan; nextDid++) {
    if (!link?.connected) connectionLost();
    setStatus(`Recherche… ${nextDid.toString(16).toUpperCase()} (${found} trouvé(s))`);
    const { data, text } = await readDid(nextDid, 3000).catch(() => connectionLost());
    log(text);
    if (!data && !link.connected) connectionLost();
    if (data) {
      found++;
      addResult(nextDid, data);
    }
  }
  if (stopScan) {
    setStatus(`Recherche arrêtée à ${nextDid.toString(16).toUpperCase()} : relancer pour reprendre.`);
    return;
  }
  setStatus(`Recherche terminée : ${found} identifiant(s) lu(s). Les lignes vertes ressemblent à un kilométrage.`);
}

$<HTMLButtonElement>('send').onclick = () =>
  run(async () => {
    const bytes = parseHex($<HTMLInputElement>('raw').value);
    if (!bytes) throw new Error('Requête invalide : écrire des octets en hexadécimal, ex. 22 F9 05');
    const answer = await link!.request(bytes);
    const text = answer ? `Réponse : ${toHex(answer)}` : 'Pas de réponse';
    log(text);
    setStatus(text);
  });

$<HTMLButtonElement>('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(logBox.textContent ?? '');
    setStatus('Journal copié');
  } catch {
    setStatus('Copie impossible : sélectionner le texte à la main');
  }
};

$<HTMLButtonElement>('clear').onclick = () => {
  logBox.textContent = '';
  results.textContent = '';
};

if (!navigator.bluetooth) {
  setStatus('Web Bluetooth indisponible : ouvrir cette page dans Chrome (Android ou Mac), en https.');
  connectButton.disabled = true;
  pickButton.disabled = true;
}
log(`Page prête. ${navigator.userAgent}`);
