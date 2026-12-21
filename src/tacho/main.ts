// Page de test « chrono Bluetooth » (tacho.html, serveur de développement seulement).
// Connexion au service Diagnostics de l'interface ITS, lecture d'identifiants UDS, recherche du kilométrage.

import {
  asciiOrNull,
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
const actionButtons = ['disconnect', 'vin', 'scan', 'send'].map((id) => $<HTMLButtonElement>(id));
const connectButton = $<HTMLButtonElement>('connect');
const scanButton = $<HTMLButtonElement>('scan');

let link: TachoLink | null = null;
let busy = false;
let scanning = false;
let stopScan = false;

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
  for (const b of actionButtons) b.disabled = !ready || (busy && !(b === scanButton && scanning));
  scanButton.textContent = scanning ? 'Arrêter la recherche' : 'Chercher le km (F900–F9FF)';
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
  div.textContent = `${did.toString(16).toUpperCase()} : ${toHex(data)}${ascii ? `  « ${ascii} »` : ''}${km.length ? `  → ${km.join(' ou ')}` : ''}`;
  if (km.length) div.className = 'km';
  results.append(div);
}

connectButton.onclick = () =>
  run(async () => {
    if (link?.connected) await link.close();
    link = await TachoLink.pick(log);
    link.device.addEventListener('gattserverdisconnected', () => {
      setStatus('Déconnecté');
      refresh();
    });
    setStatus('Connexion en cours… (accepter le code à 6 chiffres s’il apparaît)');
    await link.open();
    setStatus(`Connecté à ${link.device.name ?? 'chrono'}`);
  });

$<HTMLButtonElement>('disconnect').onclick = () =>
  run(async () => {
    await link?.close();
    setStatus('Déconnecté');
  });

$<HTMLButtonElement>('vin').onclick = () =>
  run(async () => {
    const { data, text } = await readDid(0xf905);
    log(text);
    setStatus(text);
    if (data) addResult(0xf905, data);
  });

scanButton.onclick = () => {
  if (scanning) {
    stopScan = true;
    log('Arrêt demandé…');
    return;
  }
  run(async () => {
    scanning = true;
    stopScan = false;
    refresh();
    results.textContent = '';
    let found = 0;
    for (let did = 0xf900; did <= 0xf9ff && !stopScan; did++) {
      if (!link?.connected) throw new Error('Connexion perdue pendant la recherche');
      setStatus(`Recherche… ${did.toString(16).toUpperCase()} (${found} trouvé(s))`);
      const { data, text } = await readDid(did, 3000);
      log(text);
      if (data) {
        found++;
        addResult(did, data);
      }
    }
    setStatus(`Recherche terminée : ${found} identifiant(s) lu(s). Les lignes vertes ressemblent à un kilométrage.`);
  });
};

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
}
log(`Page prête. ${navigator.userAgent}`);
