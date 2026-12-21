---
paths: ["src/lib/tacho*.ts", "src/tacho/**", "tacho.html", "src/lib/odometer.ts", "src/components/Tacho*.tsx"]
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

## Premier test avec nRF Connect (21/12/2026)

- Le DTCO 4.1 de l'utilisateur **a bien l'interface ITS** : « LE only », visible (LE General Discoverable), les deux services et leurs 4 caractéristiques exactement comme dans la spec, propriétés **Indicate + Write Without Response** seulement.
- Appairage lancé par le chrono dès l'activation des indications : Android demande d'abord « Associer ? » puis le code à 6 chiffres. Côté téléphone l'appairage réussit (BONDED, chiffrement AES), mais **le chrono affiche « échec »** et coupe la liaison environ 1 s après (status 19, coupé par le chrono). À la reconnexion suivante, le chiffrement repart avec la clé enregistrée, puis nouvelle coupure environ 1 s après.
- Hypothèse : nRF Connect n'écrit pas les descripteurs d'indication et n'envoie pas de crédits ; le chrono attend peut-être l'ouverture du port série (indications + crédits) juste après l'appairage. À vérifier avec la page de test, qui le fait tout de suite. Autres pistes : carte conducteur insérée, accord ITS dans le menu du chrono.

## Premier test avec la page de test, Chrome sur Mac (21/12/2026)

- **Ça marche** : après quelques essais (les premiers échouent pendant l'appairage avec « GATT operation failed »), indications actives, 1 crédit envoyé, le chrono accorde **2 crédits** et répond aux requêtes UDS.
- Le chrono rend 1 crédit à chaque paquet reçu, avant sa réponse, puis envoie parfois une indication Credits `00` juste après.
- `22 F9 05` → `62 F9 05 00` : sur ce DTCO 4.1, `F905` n'est **pas** le VIN (1 octet). `22 F9 00` → `7F 22 31` (identifiant inconnu).
- **Le chrono coupe la liaison si la requête suivante arrive tout de suite** (envoyée 2 ms après sa réponse : coupure 150 ms plus tard). Des requêtes espacées de plusieurs secondes passent. → pause `QUIET_MS` (400 ms sans échange) avant chaque requête.

## Identifiants lus sur le DTCO 4.1 (recherche F900–F9BB, 21/12/2026)

- **`F912` = kilométrage** (`HighResolutionTotalVehicleDistance`) : 4 octets, entier gros-boutiste, **pas de 5 m** → km = valeur × 5 / 1000. Vérifié : valeur identique au km affiché par le chrono (au mètre près). `F913` renvoie la même valeur.
- `F90B` = date et heure (format J1939) : secondes × 4, minutes, heures, mois, jour × 4 (0,25 jour par pas), année − 1985, décalage local en minutes + 125, en heures + 125. Concorde avec l'heure de la lecture.
- `F918` et `F91D` : coefficient k (impulsions/km) probable ; `F91C` : circonférence des pneus en 1/8 mm ; `F921` : dimension des pneus (texte) ; `F92C` : vitesse autorisée en 1/256 km/h (90).
- **Données personnelles** renvoyées sans accord particulier : `F916` (numéro de carte conducteur), `F931` (nom et prénom du titulaire de la carte), `F97E` (immatriculation). Ne jamais les recopier dans le dépôt (tests compris) ni les enregistrer sans besoin.
- `F917` et `F932` : refus « conditions non remplies » (0x22).
- La liaison a été coupée par le chrono après environ 4 min 30 de lectures continues (à `F9BC`) : pour l'appli, se connecter, lire `F912`, se déconnecter.

## Reconnexion d'un appareil déjà appairé

- Constaté : après une coupure par le chrono, impossible de se reconnecter sans dissocier puis réassocier l'appareil.
- Spec CORTE, schéma « bonded » (figure 4) : appareil déjà appairé → **aucune découverte ni écriture d'indications côté chrono : la centrale écrit tout de suite ses crédits** après la connexion. nRF Connect (journal du 21/12) : connexion chiffrée avec la clé enregistrée, puis coupure par le chrono 0,8 s plus tard sans rien recevoir.
- Hypothèse : le chrono coupe s'il ne reçoit pas de crédits dans la seconde. → la page envoie ses crédits dès que les indications sont actives (plus de pause de 1,5 s) et les renvoie toutes les 0,7 s (4 essais) ; le journal affiche le temps écoulé depuis la connexion à chaque étape. À vérifier.
- Test du 21/12 (Chrome Mac) : 1re connexion après appairage neuf OK (appairage ≈ 13 s, km lu). « Déconnecter » envoyait `0xFF` et coupait dans la même milliseconde. Reconnexion sans dissocier : indications actives à +1,6 s (abonnement ≈ 660 ms), crédits envoyés, **coupure par le chrono 62 ms après les crédits**.
- 2e test (21/12, Chrome Mac) : à la fermeture, le chrono ne répond pas `0xFF` mais **coupe lui-même la liaison ~80 ms après** notre `0xFF` (c'est sa confirmation). Reconnexion ensuite : bloquée à la recherche du service (le chrono se dit connecté). → chaque étape de l'ouverture a maintenant une limite de temps, et le journal donne l'identifiant Chrome de l'appareil.
- **Deux entrées `DTCO-…` dans la fenêtre de choix de Chrome**, avec deux adresses différentes, dont une marquée « associé ». Le chrono utilise probablement une adresse pour les nouveaux appairages et une autre (adresse privée/aléatoire) pour les appareils déjà appairés. Piste : pour se reconnecter, choisir l'entrée « associé ». D'autres chronos voisins peuvent aussi apparaître (autres camions).
- 3e test (21/12, Chrome Mac, une seule entrée `DTCO-…` visible) : reconnexion normale → coupure 64 ms après nos crédits. Avec « crédits avant l'abonnement » → **le chrono répond 2 crédits** (session acceptée), puis coupe 63 ms après la fin de l'abonnement FIFO. Conclusion : pas un problème de délai ; **le chrono ouvre la session puis la referme volontairement** pour un appareil qui revient, alors qu'il accepte celui qui vient d'être appairé.
- Hypothèses : liste blanche du chrono liée à l'adresse Bluetooth (le Mac et Android changent d'adresse privée), effet de notre `0xFF` de fermeture, ou limite du logiciel DTCO 4.1 (VDO exige 4.1a pour son appli). Essais : option « Déconnecter sans envoyer FF », attendre plusieurs minutes ou couper le contact avant de se reconnecter, regarder l'écran du chrono pendant la reconnexion, essayer depuis Chrome Android.
- 4e test (21/12, Chrome Mac) : déconnexion **sans** `0xFF` → même refus à la reconnexion (crédits 2 accordés puis coupure 66 ms après l'abonnement FIFO). **Le `0xFF` n'est pas en cause.** L'écran du chrono n'affiche rien ; ses réglages montrent l'appareil toujours associé.
- Reste à essayer : attendre 5–10 min, couper/remettre le contact, Chrome Android. EUR-Lex (texte officiel de l'appendice 13) refuse les téléchargements automatiques (réponse 202 vide).
- Pistes en test : (1) fermeture propre : envoyer `0xFF` puis **attendre la réponse `0xFF` du chrono** (2 s au plus) avant de couper le Bluetooth ; (2) case « Crédits avant l'abonnement » : crédits écrits dès les caractéristiques trouvées, comme dans le schéma « bonded ».
- `navigator.bluetooth.getDevices()` (si Chrome garde les autorisations) : retrouve le chrono déjà autorisé sans la fenêtre de choix.

## Page de test (développement seulement)

`tacho.html` à la racine (absente du build, qui ne prend que `index.html`) : `https://<adresse>:5173/CarnetDeBord.app/tacho.html` avec `npx vite --host`, dans Chrome. Code : `src/tacho/` (liaison Web Bluetooth `tachoLink.ts`, types `webBluetooth.d.ts`), calculs purs testés dans `src/lib/tachoProtocol.ts`. Boutons : connecter (le chrono déjà choisi ou autorisé, sinon la fenêtre de choix ; indications Credits puis FIFO, crédits aussitôt), choisir l'appareil (force la fenêtre), lire le km (`22 F9 12`), chercher le km (lit `F900` à `F9FF` et repère les valeurs qui ressemblent à un kilométrage), requête libre en hexa, copier le journal. La recherche reprend là où elle s'est arrêtée après une coupure (un identifiant qui fait couper deux fois est sauté).
