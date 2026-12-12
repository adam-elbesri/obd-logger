import type { AppController, Phase } from '../app/controller';
import { PID, PID_BY_NUM, PSEUDO_PIDS, estimateMaf, fuelRateLph, instantL100 } from '../elm327/pids';
import { loadVehicle, saveVehicle, vehicleChanged } from '../app/vehicle';
import { isWebBluetoothAvailable } from '../transport/BleTransport';
import { h } from './dom';
import { bytes, clock, num } from './format';
import { storageInfo } from './storage';
import { diagnosticCard } from './diagnosticCard';
import { odorCard } from './odorCard';
import { dtcCard } from './dtcCard';

const PHASE_LABEL: Record<Phase, string> = {
  idle: 'Déconnecté',
  connecting: 'Connexion…',
  initializing: 'Initialisation de l’ELM327…',
  ready: 'Connecté',
  reconnecting: 'Lien perdu — reconnexion…',
  error: 'Erreur',
};

const SECONDARY = [
  PID.LOAD, PID.THROTTLE, PID.MAP, PID.MAF, PID.IAT, PID.FUEL, PID.BATTERY, PID.VOLTAGE, PID.AMBIENT,
  PID.STFT, PID.LTFT, PID.ADVANCE, PID.O2_S1, PID.O2_S2, PID.DTC,
];

/** Encadré affiché si Web Bluetooth est absent, avec la marche à suivre sous Ubuntu. */
export function bluetoothHelp(): HTMLElement {
  return h(
    'div',
    { class: 'notice warn' },
    h('strong', null, 'Web Bluetooth n’est pas disponible dans ce navigateur.'),
    !window.isSecureContext &&
      h('p', null, 'La page n’est pas dans un contexte sécurisé : ouvrez-la via http://localhost ou en HTTPS.'),
    h('p', null, 'Sur Ubuntu avec Chrome ou Chromium :'),
    h(
      'ol',
      null,
      h('li', null, 'Ouvrez ', h('code', null, 'chrome://flags/#enable-experimental-web-platform-features'), ', passez l’option à « Enabled » puis relancez le navigateur.'),
      h('li', null, 'Chromium installé en snap : autorisez l’accès au Bluetooth avec ', h('code', null, 'sudo snap connect chromium:bluez'), '.'),
      h('li', null, 'Vérifiez que le Bluetooth est allumé : ', h('code', null, 'bluetoothctl show'), ' doit indiquer ', h('code', null, 'Powered: yes'), '.'),
      h('li', null, 'Firefox ne gère pas Web Bluetooth.'),
    ),
    h('p', null, 'Le mode Simulateur fonctionne sans Bluetooth.'),
  );
}

export function mountLive(root: HTMLElement, app: AppController): () => void {
  const hasBt = isWebBluetoothAvailable();

  // --- Connexion
  const statusPill = h('span', { class: 'pill' });
  const statusDetail = h('div', { class: 'muted small' });
  const errorBox = h('div', { class: 'notice error', hidden: true });
  const acceptAll = h('input', { type: 'checkbox', id: 'accept-all' });
  const btnBle = h('button', { class: 'btn primary', disabled: !hasBt, onclick: () => void app.connect('ble', acceptAll.checked) }, 'Connecter le dongle');
  const klineSim = h('input', { type: 'checkbox', id: 'kline-sim' });
  const btnSim = h('button', { class: 'btn', onclick: () => void app.connect('simulator', klineSim.checked) }, 'Simulateur');
  const btnDisc = h('button', { class: 'btn danger', onclick: () => void disconnect() }, 'Déconnecter');

  async function disconnect() {
    if (app.recorder.recording && !confirm('Un enregistrement est en cours. Arrêter et se déconnecter ?')) return;
    await app.disconnect();
  }

  const btHelp = hasBt ? null : bluetoothHelp();
  const connCard = h(
    'section',
    { class: 'card' },
    h('div', { class: 'row space' }, h('div', null, statusPill, statusDetail)),
    btHelp,
    errorBox,
    h(
      'div',
      { class: 'row wrap gap' },
      btnBle,
      btnSim,
      btnDisc,
      hasBt && h('label', { class: 'check small', for: 'accept-all' }, acceptAll, ' Afficher tous les appareils BLE'),
      h('label', { class: 'check small', for: 'kline-sim' }, klineSim, ' Simulateur lent K-line (profil Peugeot 107)'),
    ),
  );

  // --- Compteurs
  const big = (label: string, unit: string) => {
    const value = h('div', { class: 'gauge-value' }, '—');
    const unitEl = h('div', { class: 'gauge-unit' }, unit);
    const el = h('div', { class: 'gauge' }, h('div', { class: 'gauge-label' }, label), value, unitEl);
    return { el, value, unitEl };
  };
  const gSpeed = big('Vitesse', 'km/h');
  const gRpm = big('Régime', 'tr/min');
  const gCoolant = big('Liquide refroid.', '°C');
  const gFuel = big('Conso (estimée)', 'L/100 km');
  gFuel.el.title = 'Estimation : essence, mélange stœchiométrique (AFR 14,7), à partir du débit d’air (MAF) et de la vitesse.';

  const small = new Map<number, { tile: HTMLElement; value: HTMLElement }>();
  const secondary = h(
    'div',
    { class: 'tiles' },
    SECONDARY.map((pid) => {
      const d = PID_BY_NUM.get(pid)!;
      const value = h('span', { class: 'tile-value' }, '—');
      const tile = h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, d.name), h('div', null, value, ' ', h('span', { class: 'tile-unit' }, d.unit)));
      small.set(pid, { tile, value });
      return tile;
    }),
  );

  // --- Profil moteur (estimation de conso sans MAF)
  let vehicle = loadVehicle();
  const dispInput = h('input', { type: 'number', step: '0.001', min: '0.5', max: '8', value: String(vehicle.displacementL), class: 'num' });
  const veInput = h('input', { type: 'number', step: '0.01', min: '0.5', max: '1.1', value: String(vehicle.volumetricEfficiency), class: 'num' });
  const saveProfile = () => {
    const d = parseFloat(dispInput.value);
    const ve = parseFloat(veInput.value);
    if (d > 0 && ve > 0) saveVehicle({ displacementL: d, volumetricEfficiency: ve });
  };
  dispInput.addEventListener('change', saveProfile);
  veInput.addEventListener('change', saveProfile);
  const vehicleCard = h(
    'details',
    { class: 'card' },
    h('summary', null, 'Profil moteur (conso sans débitmètre MAF)'),
    h('p', { class: 'muted small' }, 'Si le véhicule n’a pas de MAF, la conso est estimée à partir du régime, de la pression et de la température d’admission (méthode « speed-density »). Défaut : Peugeot 107 essence, 0,998 L. Le rendement volumétrique sert à calibrer : s’il annonce 10 % de trop par rapport aux pleins, baissez-le de 10 %.'),
    h(
      'div',
      { class: 'row wrap gap' },
      h('label', { class: 'field' }, 'Cylindrée (L) ', dispInput),
      h('label', { class: 'field' }, 'Rendement volumétrique ', veInput),
    ),
  );

  // --- Enregistrement
  const btnRec = h('button', { class: 'btn record', onclick: () => void toggleRecord() });
  const recTime = h('div', { class: 'stat-value' }, '00:00:00');
  const recSamples = h('div', { class: 'stat-value' }, '0');
  const recRate = h('div', { class: 'stat-value' }, '—');
  const wake = h('div', { class: 'muted small' });
  const storageLine = h('div', { class: 'muted small' });

  async function toggleRecord() {
    btnRec.disabled = true;
    try {
      if (app.recorder.recording) await app.stopRecording();
      else await app.startRecording();
    } finally {
      btnRec.disabled = false;
      render();
    }
  }

  const recCard = h(
    'section',
    { class: 'card' },
    btnRec,
    h(
      'div',
      { class: 'stats3' },
      h('div', null, h('div', { class: 'stat-label' }, 'Durée'), recTime),
      h('div', null, h('div', { class: 'stat-label' }, 'Échantillons'), recSamples),
      h('div', null, h('div', { class: 'stat-label' }, 'Requêtes/s'), recRate),
    ),
    wake,
    storageLine,
  );

  const diag = diagnosticCard(app);
  const odorC = odorCard(app);
  const dtcC = dtcCard(app);
  root.append(
    connCard,
    h('section', { class: 'gauges' }, gSpeed.el, gRpm.el, gCoolant.el, gFuel.el),
    secondary,
    recCard,
    odorC.el,
    diag.el,
    dtcC.el,
    vehicleCard,
  );

  // --- Rendu
  function setGauge(g: { value: HTMLElement }, pid: number, decimals = 0) {
    const v = app.recorder.latest.get(pid);
    const supported = app.state.info?.supportedPids.includes(pid);
    g.value.textContent = v ? num(v.value, decimals) : '—';
    g.value.classList.toggle('stale', !v || Date.now() - v.t > 5000 || !supported);
  }

  function render() {
    const s = app.state;
    const rec = app.recorder.status;
    statusPill.textContent = PHASE_LABEL[s.phase] + (s.phase === 'ready' && s.kind === 'simulator' ? ' (simulateur)' : '');
    statusPill.className = `pill ${s.phase}`;
    const details: string[] = [];
    if (s.deviceName) details.push(s.deviceName);
    if (s.info?.version) details.push(s.info.version);
    if (s.info?.protocol) details.push(s.info.protocol);
    if (s.info) details.push(`VIN : ${s.info.vin ?? 'non disponible'}`);
    statusDetail.textContent = details.join(' · ');
    errorBox.hidden = !s.error;
    errorBox.textContent = s.error ?? '';

    const busy = s.phase === 'connecting' || s.phase === 'initializing';
    const connected = s.phase !== 'idle' && s.phase !== 'error';
    btnBle.disabled = !hasBt || busy || connected;
    btnSim.disabled = busy || connected;
    btnDisc.hidden = !connected;
    if (btHelp) btHelp.hidden = connected;

    setGauge(gSpeed, PID.SPEED);
    setGauge(gRpm, PID.RPM);
    setGauge(gCoolant, PID.COOLANT);
    // Tuiles : masquées quand le véhicule ne supporte pas le PID (une fois connu).
    for (const [pid, { tile, value }] of small) {
      const v = app.recorder.latest.get(pid);
      const supported = PSEUDO_PIDS.includes(pid) || !s.info || s.info.supportedPids.includes(pid);
      tile.hidden = !supported || (!s.info && !v);
      value.textContent = v ? num(v.value, PID_BY_NUM.get(pid)!.decimals) : '—';
      value.classList.toggle('stale', !v || Date.now() - v.t > 15000);
    }

    // Conso : MAF si présent, sinon speed-density. L/100 km en roulant, L/h à l'arrêt.
    const latest = (pid: number) => app.recorder.latest.get(pid)?.value;
    const hasMaf = !s.info || s.info.supportedPids.includes(PID.MAF);
    const est = estimateMaf(
      { maf: hasMaf ? latest(PID.MAF) : undefined, rpm: latest(PID.RPM), map: latest(PID.MAP), iat: latest(PID.IAT) },
      vehicle,
    );
    const speed = latest(PID.SPEED);
    const tag = est?.method === 'speed-density' ? ' (est. sans MAF)' : ' (est.)';
    if (est && speed !== undefined) {
      const l100 = instantL100(est.maf, speed);
      if (l100 !== null) {
        gFuel.value.textContent = num(Math.min(l100, 99.9), 1);
        gFuel.unitEl.textContent = 'L/100 km' + tag;
      } else {
        gFuel.value.textContent = num(fuelRateLph(est.maf), 1);
        gFuel.unitEl.textContent = 'L/h' + tag;
      }
      gFuel.value.classList.remove('stale');
    } else {
      gFuel.value.textContent = '—';
      gFuel.unitEl.textContent = 'L/100 km (est.)';
      gFuel.value.classList.add('stale');
    }

    const recording = app.recorder.recording;
    btnRec.textContent = recording ? '■ Arrêter l’enregistrement' : '● Démarrer l’enregistrement';
    btnRec.classList.toggle('on', recording);
    if (!recording) btnRec.disabled = s.phase !== 'ready' && s.phase !== 'reconnecting' && s.phase !== 'initializing';
    recTime.textContent = rec.sessionStart ? clock(Date.now() - rec.sessionStart) : '00:00:00';
    recSamples.textContent = num(rec.samples);
    recRate.textContent = rec.polling ? num(rec.rate, 1) : '—';
    wake.textContent = recording
      ? app.wakeLock.active
        ? 'Écran maintenu allumé pendant l’enregistrement.'
        : app.wakeLock.supported ? 'Wake lock inactif (onglet en arrière-plan ?).' : 'Wake Lock API non supportée : désactivez la mise en veille.'
      : '';
  }

  // Les valeurs arrivent ~10-20 fois/s : on regroupe les rendus via requestAnimationFrame.
  let raf = 0;
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); });
  };
  const offs = [
    app.changed.on(schedule),
    app.recorder.values.on(schedule),
    app.recorder.statusChanged.on(schedule),
    vehicleChanged.on((v) => { vehicle = v; schedule(); }),
  ];
  const tick = setInterval(schedule, 1000);

  const refreshStorage = async () => {
    const info = await storageInfo();
    storageLine.textContent =
      info.usage !== null
        ? `Stockage : ${bytes(info.usage)} utilisés${info.quota ? ` sur ${bytes(info.quota)}` : ''}` +
          (info.persisted === null ? '' : info.persisted ? ' · persistant' : ' · non persistant')
        : '';
  };
  void refreshStorage();
  const storageTick = setInterval(() => void refreshStorage(), 15000);
  render();

  return () => {
    offs.forEach((o) => o());
    clearInterval(tick);
    clearInterval(storageTick);
    diag.dispose();
    odorC.dispose();
    dtcC.dispose();
    cancelAnimationFrame(raf);
  };
}
