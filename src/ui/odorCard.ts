import type { AppController } from '../app/controller';
import { PID } from '../elm327/pids';
import { BUCKET_LABEL, type OdorReport } from '../recorder/odor';
import { h } from './dom';
import { clock, duration, num } from './format';

/**
 * Boutons de signalement de l'odeur d'essence et de l'état du recyclage d'air.
 * Les choix sont enregistrés comme événements horodatés dans la session en cours.
 */
export function odorCard(app: AppController): { el: HTMLElement; dispose: () => void } {
  let odor: number | null = null;
  let recirc: number | null = null;
  let wasRecording = app.recorder.recording;

  const btn = (label: string, cls: string, onclick: () => void) => h('button', { class: `btn big-choice ${cls}`, onclick }, label);
  const odorBtns = [
    btn('Pas d’odeur', 'ok', () => setOdor(0)),
    btn('Odeur légère', 'warn', () => setOdor(1)),
    btn('Odeur forte', 'bad', () => setOdor(2)),
  ];
  const recircBtns = [
    btn('Air extérieur', '', () => setRecirc(0)),
    btn('Recyclage', '', () => setRecirc(1)),
  ];
  const info = h('p', { class: 'muted small' });

  function setOdor(v: number) {
    odor = v;
    app.recorder.addEvent(PID.ODOR, v);
    render();
  }
  function setRecirc(v: number) {
    recirc = v;
    app.recorder.addEvent(PID.RECIRC, v);
    render();
  }

  function render() {
    const rec = app.recorder.recording;
    // Au démarrage d'un enregistrement, on y reporte l'état courant comme point de départ.
    if (rec && !wasRecording) {
      app.recorder.addEvent(PID.ODOR, odor ?? 0);
      if (recirc !== null) app.recorder.addEvent(PID.RECIRC, recirc);
    }
    wasRecording = rec;
    odorBtns.forEach((b, i) => { b.disabled = !rec; b.classList.toggle('selected', odor === i); });
    recircBtns.forEach((b, i) => { b.disabled = !rec; b.classList.toggle('selected', recirc === i); });
    info.textContent = rec
      ? 'Appuyez à chaque changement (apparition, disparition, intensité) et quand vous changez la ventilation.'
      : 'Démarrez un enregistrement pour signaler l’odeur.';
  }

  const el = h(
    'section',
    { class: 'card' },
    h('h3', null, 'Odeur d’essence'),
    h('p', { class: 'muted small' }, '⚠ Conducteur : n’appuyez qu’à l’arrêt. Idéalement, un passager s’en charge.'),
    h('div', { class: 'choice-row' }, odorBtns),
    h('div', { class: 'choice-row' }, recircBtns),
    info,
  );
  const offs = [app.recorder.statusChanged.on(render)];
  render();
  return { el, dispose: () => offs.forEach((o) => o()) };
}

const LEVEL = ['aucune', 'légère', 'forte'];

/** Rapport affiché dans le détail du trajet. */
export function odorReportCard(r: OdorReport, start: number): HTMLElement {
  return h(
    'section',
    { class: 'card' },
    h('h3', null, 'Odeur d’essence'),
    h(
      'table',
      { class: 'table' },
      h('thead', null, h('tr', null, h('th', null, 'Condition'), h('th', null, 'Durée observée'), h('th', null, 'Avec odeur'), h('th', null, 'Dont forte'))),
      h(
        'tbody',
        null,
        r.buckets.map((b) =>
          h(
            'tr',
            null,
            h('td', null, BUCKET_LABEL[b.bucket]),
            h('td', null, duration(b.exposureMs)),
            h('td', null, b.odorPct === null ? `${duration(b.odorMs)} (trop court)` : `${num(b.odorPct, 0)} %`),
            h('td', null, b.exposureMs ? `${num((b.strongMs * 100) / b.exposureMs, 0)} %` : '—'),
          ),
        ),
      ),
    ),
    r.hints.length
      ? h('div', null, h('strong', null, 'Pistes'), h('ul', { class: 'small' }, r.hints.map((t) => h('li', null, t))))
      : h('p', { class: 'muted small' }, 'Pas assez de contraste entre conditions (≥ 1 min chacune) pour conclure.'),
    h(
      'details',
      null,
      h('summary', { class: 'small' }, `Signalements (${r.events.length})`),
      h(
        'ul',
        { class: 'small' },
        r.events.map((e) =>
          h(
            'li',
            null,
            `${clock(e.t - start)} — odeur ${LEVEL[e.level] ?? e.level}` +
              ` · ${e.coolant === null ? '? °C' : e.coolant + ' °C'}` +
              ` · ${e.rpm === null ? '?' : num(e.rpm)} tr/min · ${e.speed === null ? '?' : e.speed} km/h` +
              ` · ${e.recirc === null ? 'ventilation ?' : e.recirc ? 'recyclage' : 'air extérieur'}`,
          ),
        ),
      ),
    ),
  );
}
