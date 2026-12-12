# OBD Logger — enregistreur OBD-II hors ligne (Vgate iCar Pro BLE 4.0)

PWA qui se connecte à un dongle **ELM327 Bluetooth Low Energy** (Vgate iCar Pro BLE 4.0 et clones) via **Web Bluetooth**, affiche les données moteur en direct, enregistre les trajets dans le navigateur (IndexedDB) et les exporte en CSV/JSON.
Fonctionne **100 % hors ligne** : pas de backend, pas de CDN, aucune donnée envoyée sur le réseau.

## Installation et lancement

Prérequis : Node.js ≥ 20.19 et Chrome/Chromium récent.

```bash
npm install
npm run dev                      # développement : http://localhost:5173
npm run build && npm run preview # version de production : http://localhost:4173
npm test                         # tests unitaires (Vitest)
```

Web Bluetooth exige un contexte sécurisé : `http://localhost` (ou `http://127.0.0.1`) suffit, pas besoin d'HTTPS en local.

## Version en ligne (Android)

L'app est publiée automatiquement sur **https://adam-elbesri.github.io/obd-logger/** à chaque push sur `main` (GitHub Actions → GitHub Pages, build avec `npm run build:pages`).
Sur Android : ouvrir l'URL dans **Chrome**, menu ⋮ → *Installer l'application*. Autoriser « Appareils à proximité » (et activer la localisation si le dongle n'apparaît pas). Garder l'app au premier plan pendant l'enregistrement.
**iOS n'est pas pris en charge** : Safari (et tous les navigateurs iOS) n'implémentent pas Web Bluetooth. Le navigateur tiers Bluefy peut dépanner, sans garantie.

## Activer Web Bluetooth sous Ubuntu

1. **Flag Chrome** : ouvrir `chrome://flags/#enable-experimental-web-platform-features`, le passer à **Enabled**, relancer le navigateur.
2. **Chromium en snap** (le Chromium par défaut d'Ubuntu) : il faut autoriser l'accès à BlueZ :
   ```bash
   sudo snap connect chromium:bluez
   ```
   puis relancer Chromium. (Google Chrome en `.deb` n'a pas besoin de cette étape.)
3. Vérifier que le Bluetooth est allumé : `bluetoothctl show` doit afficher `Powered: yes`
   (sinon `bluetoothctl power on`, ou `rfkill unblock bluetooth`).
4. Contrôle : dans la console DevTools, `navigator.bluetooth` doit exister. L'app affiche un encadré d'aide sinon.

Firefox ne prend pas en charge Web Bluetooth.

## Installer la PWA

Après un premier chargement (en `npm run preview` de préférence), cliquer sur l'icône **Installer** dans la barre d'adresse de Chrome (ou menu ⋮ → *Installer OBD Logger*). L'app s'ouvre alors dans sa propre fenêtre et démarre sans réseau : le service worker précache tous les fichiers.
L'installation aide aussi Chrome à accorder le **stockage persistant** (demandé au premier lancement ; l'espace utilisé est affiché en bas de l'écran Live).

Les mises à jour ne s'appliquent jamais d'elles-mêmes : une bannière « Nouvelle version disponible » propose de recharger (refusé pendant un enregistrement).

## Test sans voiture : le simulateur

Bouton **Simulateur** sur l'écran Live : un faux ELM327 répond comme un vrai (latence 30–80 ms, réponses fragmentées en paquets ≤ 20 octets, `SEARCHING...`, PIDs supportés par bitmask avec deux ECU, VIN multi-trames, montée en température, arrêts/accélérations/croisière avec passages de rapports).
Case **Simulateur lent K-line (profil Peugeot 107)** : reproduit la voiture de référence (ISO 9141-2, 180–260 ms par requête, mêmes PIDs supportés, ni MAF ni VIN).
Dans **Debug**, le bouton *Simuler une coupure* teste la reprise après perte du lien (la session continue, la coupure est comptée).

## Procédure de test en voiture

1. Brancher le dongle sur la prise OBD (sous le volant), **mettre le contact** (ou démarrer le moteur). La LED du dongle s'allume.
2. **Ne pas appairer le dongle dans les réglages Bluetooth d'Ubuntu.** Le BLE n'a pas besoin d'appairage ; un appairage système peut même empêcher Chrome de s'y connecter. S'il a déjà été appairé : `bluetoothctl remove <adresse>`.
3. Ouvrir l'app → **Connecter le dongle** → le sélecteur de Chrome s'ouvre, choisir l'appareil (souvent `IOS-Vlink`, `V-LINK` ou `OBDII`).
   S'il n'apparaît pas, cocher **Afficher tous les appareils BLE** et réessayer.
4. L'état passe par *Connexion… → Initialisation de l'ELM327…* (la première requête peut prendre jusqu'à ~10 s : recherche du protocole) → *Connecté*, avec protocole et VIN si disponible.
5. **Démarrer l'enregistrement**. L'écran reste allumé (Wake Lock) ; garder l'onglet au premier plan et le portable branché sur secteur.
6. À l'arrivée : **Arrêter**, puis écran **Trajets** → **Détail** pour les graphiques et les exports.

## Fonctionnement

| Élément | Détail |
|---|---|
| BLE | `requestDevice` avec filtres `namePrefix` (ou `acceptAllDevices`) et `optionalServices` FFF0, FFE0, E7810A71…, 18F0. Les caractéristiques sont choisies **par leurs propriétés** (une `write`/`writeWithoutResponse`, une `notify`, éventuellement la même). Tout est journalisé dans Debug. Écriture ASCII terminée par `\r`, découpée en paquets de 20 octets. |
| Reconnexion | Sur `gattserverdisconnected` : reconnexion automatique au même appareil avec backoff (1, 2, 4, 8, 15, 30 s…), réinitialisation de l'ELM puis reprise du polling ; la session d'enregistrement reste ouverte. |
| ELM327 | File stricte (une commande en vol, attente du `>`), timeout 2 s (5 s pour `ATZ`, 15 s pour la première requête OBD). Init : `ATZ ATE0 ATL0 ATS0 ATH0 ATAT1 ATSP0`, puis `0100`/`0120`/`0140`, `ATDPN`, `0902` (VIN, optionnel). Gestion de `NO DATA`, `?`, `STOPPED`, `UNABLE TO CONNECT`, `CAN ERROR`, `BUS INIT...`, réponses multi-ECU, avec ou sans espaces. |
| PIDs | Mode 01 : 01 (nb de codes défaut), 04, 05, 06/07 (corrections carburant), 0B, 0C, 0D, 0E (avance), 0F, 10, 11, 14/15 (sondes lambda), 2F, 42, 46 ; plus la tension batterie lue par l'ELM (`ATRV`), toujours disponible. |
| Polling | Seuls les PIDs supportés. **Lien rapide (CAN)** : charge, MAP, régime, vitesse, MAF, papillon en boucle, un PID lent au plus entre deux rapides (températures, tension : 5 s ; carburant, ambiante : 10 s…). **Lien lent (K-line ISO 9141 / KWP, J1850, ~4 req/s)** : seuls régime et vitesse restent prioritaires (~0,75 s), MAP 1,5 s, papillon 2 s, charge 3 s, diagnostic 10 s et plus ; 40 % des requêtes au maximum pour les PIDs lents, répartis selon leur retard relatif. Un PID qui répond 15 fois `NO DATA` d'affilée est retiré. |
| Conso | **Estimation**, essence (AFR 14,7, 745 g/L). Avec MAF : débit mesuré. **Sans MAF** (ex. Peugeot 107) : méthode *speed-density*, débit d'air = régime/120 × cylindrée × rendement volumétrique × ρ(MAP, IAT). Profil réglable dans l'écran Live (*Profil moteur*), par défaut 0,998 L et 0,85. Pour calibrer, comparer avec des pleins et ajuster le rendement volumétrique. L/100 km au-dessus de 5 km/h, L/h en dessous. Fausse en coupure d'injection ou à pleine charge. |
| Stockage | Dexie/IndexedDB : `sessions` et `samples {sessionId, t, pid, value}` indexés sur `[sessionId+t]`. Écriture par lots toutes les secondes (et à la mise en arrière-plan) : un onglet tué perd au pire le dernier lot ; la session est récupérée et clôturée au lancement suivant. |
| Export | CSV « large » : une ligne par horodatage arrondi à 100 ms, une colonne par PID (cellule vide si non lu dans ce pas), plus une colonne de conso estimée. JSON : session + échantillons bruts. |

Arborescence :

```
src/
  transport/  Transport.ts, BleTransport.ts, SimulatorTransport.ts
  elm327/     Elm327.ts (file + init), parser.ts (fonctions pures), pids.ts (formules)
  recorder/   Recorder.ts (polling, sessions, écriture par lots), stats.ts
  db/         db.ts (schéma Dexie)
  export/     csv.ts, json.ts
  app/        controller.ts (orchestration, reprise après coupure)
  ui/         écrans Live, Trajets, Détail, Debug ; graphiques uPlot
tests/        Vitest
```

## Mode diagnostic

Carte **Mode diagnostic** de l'écran Live : l'app ne lit plus qu'un petit groupe de mesures, environ 1 fois par seconde chacune même en K-line, et les analyse en direct. Le mode reste actif après une reconnexion. S'il est utilisé pendant un enregistrement, le rapport apparaît aussi dans le détail du trajet.

- **Échappement et sondes lambda** (sondes amont et aval, correction court terme, régime ; liquide de refroidissement, vitesse et tension de temps en temps). Moteur chaud (≥ 75 °C), à l'arrêt, 3 minutes sans toucher l'accélérateur. Le ralenti n'est compté qu'après 10 s sans montée en régime. Si la sonde aval reste majoritairement sous 0,2 V alors que la régulation est active, c'est compatible avec une prise d'air à l'échappement entre les deux sondes (ou une sonde aval défaillante).
- **Admission (filtre à air)** (régime, pression d'admission, papillon). Moteur coupé contact mis quelques secondes pour mesurer la pression atmosphérique, puis accélérations pied au plancher en 2e jusqu'à environ 5 000 tr/min, sur route dégagée et sans dépasser les limitations. Repères indicatifs pour l'écart entre atmosphère et pression d'admission maximale : ≤ 7 kPa normal, 7–12 kPa léger, > 12 kPa restriction nette. Comparer avant et après le changement de filtre.

- **Odeur d'essence** (carte dédiée sur l'écran Live, active pendant un enregistrement) : boutons *Pas d'odeur / Odeur légère / Odeur forte* et *Air extérieur / Recyclage*, enregistrés comme événements horodatés (export CSV/JSON, graphique). Le détail du trajet donne, pour chaque condition (moteur froid ou chaud, arrêt ou roulage, moteur coupé, recyclage), la part du temps avec odeur, puis des pistes sur la source dès qu'on a au moins 1 min dans chacune des deux conditions comparées. Le conducteur n'appuie qu'à l'arrêt ; idéalement, un passager s'en charge.

Ces analyses donnent des pistes, pas un diagnostic garage.

## Dépannage

| Symptôme | Piste |
|---|---|
| « Web Bluetooth n'est pas disponible » | Flag Chrome non activé, Chromium snap sans `snap connect chromium:bluez`, ou page pas sur localhost/HTTPS. |
| Le dongle n'apparaît pas dans le sélecteur | Contact mis ? Cocher *Afficher tous les appareils BLE*. Vérifier qu'aucun téléphone n'y est déjà connecté (un dongle BLE n'accepte qu'une connexion). Désappairer d'Ubuntu. `sudo systemctl restart bluetooth`. |
| « Aucun service GATT connu » / pas de caractéristique | Variante non prévue : ouvrir **Debug** et regarder les services listés. Ajouter l'UUID du service dans `KNOWN_SERVICE_UUIDS` (`src/transport/BleTransport.ts`). Pour voir tous les services exposés : `bluetoothctl` → `connect <adresse>` → `menu gatt` → `list-attributes`. |
| `UNABLE TO CONNECT` / `NO DATA` à l'initialisation | Contact coupé ou dongle mal enfoncé. Certains véhicules ne répondent que moteur tournant. |
| Valeurs figées / timeouts répétés | Lien BLE faible : rapprocher le portable. Essayer une commande manuelle dans Debug (`ATRV` doit renvoyer la tension batterie). |
| Connexion GATT qui échoue en boucle | `bluetoothctl remove <adresse>`, puis redémarrer le Bluetooth et Chrome. |
| Conso « est. sans MAF » qui semble fausse | Vérifier la cylindrée dans *Profil moteur* et ajuster le rendement volumétrique d'après la conso réelle (pleins). |
| Peu de mesures par seconde | Normal en K-line (ISO 9141-2) : environ 4 requêtes/s au total, imposées par le protocole. |
| Écran qui se met en veille | Wake Lock refusé si l'onglet est en arrière-plan ; vérifier aussi les réglages d'économie d'énergie d'Ubuntu. |
| Données perdues ? | Les trajets sont dans IndexedDB du navigateur, pour cette origine (`localhost:4173` ≠ `localhost:5173`). Ne pas effacer les données du site. Exporter régulièrement. |
