---
paths: ["src/lib/tacho*.ts", "src/lib/odometer.ts", "src/components/Tacho*.tsx"]
---

# Chronotachygraphe en Bluetooth (interface ITS) — à l'étude

Objectif : lire le kilométrage (et peut-être l'activité, les temps de conduite) directement depuis le chrono, sans photo.

## Ce qu'on sait (décembre 2026)

- Chrono de l'utilisateur : VDO **DTCO 4.1** (pas 4.1a), logiciel 04.01.26. L'appli VDO Fleet le voit mais refuse (« logiciel trop vieux » : VDO demande 4.1a pour ses fonctions Bluetooth). Inconnu : le 4.1 donne-t-il ses données ITS ? → à tester.
- Interface ITS des chronos « smart V2 » (règlement 2021/1228, annexe 1C, appendice 13) : **Bluetooth Low Energy**, pas le Bluetooth classique. Invisible dans les réglages Bluetooth du téléphone ou du Mac : normal.
- Spécification publique (groupe CORTE, JRC) : « Smart tachograph V2 — Remote HMI specification & Transport protocol for ITS » v1.0, https://dtc.jrc.ec.europa.eu/iot_doc/smart_tacho_V2_remote_HMI_transport_protocol_specifications_1.0.pdf
- **Web Bluetooth** (Chrome Android et Mac) suffit en principe : pas besoin d'appli native.

## Transport BLE (spécification CORTE)

Port série simulé (modèle u-blox) : deux services, chacun avec une caractéristique FIFO et une caractéristique Credits.

| Service | Service UUID | FIFO | Credits |
|---|---|---|---|
| Download | `eef90782-55dd-4388-b80b-695aba7a69b5` | `29d3a479-1592-47df-80a4-afa742d369bb` | `db9c4128-bff3-41fe-a306-fb6f9a8aeb2d` |
| Diagnostics | `fa213def-aef4-475c-bcea-0a8d69073efc` | `e413960c-75ba-4ca9-8a67-99bc052a1b13` | `e168d1a6-304f-42b4-ab96-4cd1d4efebd9` |

- Le téléphone écrit dans FIFO et Credits ; le chrono répond par **indications** sur les deux.
- Ordre : activer les indications (Credits puis FIFO) → **appairage obligatoire** (LE Secure Connections, comparaison numérique : un nombre à 6 chiffres sur le chrono et sur le téléphone, accepter des deux côtés ; menu Bluetooth du chrono) → le téléphone écrit un nombre de crédits (1 octet) → le chrono répond par ses crédits (`0xFF` = refus) → échange de données. Fermer : écrire `0xFF` dans Credits.
- Crédits = nombre de paquets que l'autre côté peut envoyer ; on n'écrit dans FIFO que si on a des crédits.
- Découpage d'un message : 1er paquet `AA 01` + données (AA = nombre total de paquets), suivants `00 02`, `00 03`… + données.
- Bluetooth après coupure du contact : réglable sur le chrono (éteint, ou allumé quelques heures).

## Données (service Diagnostics, UDS ISO 14229)

- Lecture : `ReadDataByIdentifier` (requête `22 hh ll`, réponse `62 hh ll …`, refus `7F 22 code`, attente `7F 22 78`).
- Le **kilométrage** fait partie des données lisibles : `HighResolutionTotalVehicleDistance` (référence ISO 16844-7, norme payante). Son identifiant exact n'est pas dans la spec publique → le trouver en lisant la plage `F9xx` et en comparant avec l'écran du chrono.
- Retour d'un développeur tiers (projet TachoTimeEU, DTCO 4.1a, non vérifié) : `F905` lu avec succès (VIN), écriture « avec réponse » refusée (utiliser *write without response*), attendre ~1,5 s après l'activation des indications, 1 crédit à l'ouverture puis 1 par paquet reçu.
- Les données personnelles (activités…) demandent l'accord du conducteur dans le menu du chrono ; les données « temps réel » non.

## Prochaines étapes

1. nRF Connect sur Android : vérifier que `DTCO-…` annonce ces deux services.
2. Page de test (développement seulement) : connexion Web Bluetooth, appairage, lecture du VIN puis recherche de l'identifiant du kilométrage.
