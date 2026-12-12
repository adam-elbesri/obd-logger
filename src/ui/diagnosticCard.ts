import type { AppController } from '../app/controller';
import { PID } from '../elm327/pids';
import {
  DIAGNOSTICS,
  DIAGNOSTIC_BY_ID,
  ExhaustAnalyzer,
  IntakeAnalyzer,
  createGuidedAnalyzer,
  isGuided,
  type DiagnosticId,
  type ExhaustReport,
  type IntakeReport,
  type Verdict,
} from '../recorder/diagnostics';
import type { GuidedAnalyzer, GuidedReport } from '../recorder/guidedTests';
import { h } from './dom';
import { num } from './format';

export const VERDICT_LABEL: Record<Verdict, string> = {
  insufficient: 'Mesure en cours / insuffisante',
  normal: 'Normal',
  unclear: 'Indéterminé',
  suspect: 'Suspect',
};

/** Lignes de résultat communes à l'écran Live et au détail de trajet. */
export function exhaustRows(r: ExhaustReport): HTMLElement[] {
  return [
    h('li', null, `Ralenti stable compté : ${Math.round(r.stableIdleMs / 1000)} s`),
    h('li', null, `Sonde aval : ${r.downstreamReadings} lectures, ${r.downstreamLeanPct === null ? '—' : num(r.downstreamLeanPct, 0) + ' % « pauvres » (< 0,2 V)'}, moyenne ${r.downstreamMean === null ? '—' : num(r.downstreamMean, 2) + ' V'}`),
    h('li', null, `Sonde amont : ${r.upstreamSwitching ? 'oscille (régulation active)' : 'pas encore vue osciller'}`),
    h('li', null, `Correction court terme au ralenti : ${r.stftMean === null ? '—' : num(r.stftMean, 1) + ' %'}`),
    h('li', null, `Liquide de refroidissement : ${r.lastCoolant === null ? '—' : r.lastCoolant + ' °C'}`),
  ];
}

export function intakeRows(r: IntakeReport): HTMLElement[] {
  return [
    h('li', null, `Pression atmosphérique : ${r.baroKpa === null ? 'non mesurée (couper le moteur contact mis)' : r.baroKpa + ' kPa'}`),
    h('li', null, `Pression d’admission max pied au plancher > 3 500 tr/min : ${r.maxMapHighLoad === null ? '—' : r.maxMapHighLoad + ' kPa'} (${r.highLoadReadings} lectures)`),
    h('li', null, `Écart : ${r.deficitKpa === null ? '—' : num(r.deficitKpa, 0) + ' kPa'}`),
  ];
}

export function guidedBlock(r: GuidedReport): HTMLElement[] {
  return [verdictBox(r.verdict, r.message), h('ul', { class: 'small' }, r.details.map((d) => h('li', null, d)))];
}

export function verdictBox(verdict: Verdict, message: string): HTMLElement {
  return h('div', { class: `verdict ${verdict}` }, h('strong', null, VERDICT_LABEL[verdict]), ' — ', message);
}

/** Carte « Mode diagnostic » de l'écran Live. Renvoie l'élément et une fonction de nettoyage. */
export function diagnosticCard(app: AppController): { el: HTMLElement; dispose: () => void } {
  let exhaust = new ExhaustAnalyzer();
  let intake = new IntakeAnalyzer();
  let guided: GuidedAnalyzer | null = null;
  const makeGuided = () => {
    const id = app.recorder.status.diagnostic;
    guided = id && isGuided(id) ? createGuidedAnalyzer(id) : null;
  };
  makeGuided();
  const reset = () => {
    exhaust = new ExhaustAnalyzer();
    intake = new IntakeAnalyzer();
    makeGuided();
    marker = null;
    render();
  };

  // Repère saisi pendant le test (moteur poussé, consommateurs allumés…).
  let marker: number | null = null;
  let wasRecording = app.recorder.recording;
  const setMarker = (v: number) => {
    const m = currentPreset()?.marker;
    if (!m || !app.recorder.addEvent(m.pid, v)) return;
    marker = v;
    render();
  };
  const markerBtns = [
    h('button', { class: 'btn big-choice', onclick: () => setMarker(0) }),
    h('button', { class: 'btn big-choice warn', onclick: () => setMarker(1) }),
  ];
  const markerRow = h('div', { class: 'choice-row' }, markerBtns);
  const markerNote = h('p', { class: 'muted small' });
  const currentPreset = () => {
    const id = app.recorder.status.diagnostic;
    return id ? DIAGNOSTIC_BY_ID.get(id) : undefined;
  };

  const select = h(
    'select',
    { class: 'select' },
    h('option', { value: '' }, 'Désactivé (enregistrement normal)'),
    DIAGNOSTICS.map((d) => h('option', { value: d.id }, d.name)),
  );
  select.value = app.recorder.status.diagnostic ?? '';
  select.addEventListener('change', async () => {
    await app.recorder.setDiagnostic((select.value || null) as DiagnosticId | null);
    reset();
  });

  const instructions = h('ol', { class: 'small' });
  const result = h('div');
  const supportNote = h('p', { class: 'muted small' });

  const el = h(
    'section',
    { class: 'card' },
    h('h3', null, 'Mode diagnostic'),
    h('p', { class: 'muted small' }, 'Ne lit qu’un petit groupe de mesures, beaucoup plus souvent (≈ 1 lecture/s chacune en K-line), et les analyse en direct. Vous pouvez enregistrer en même temps : l’analyse sera aussi visible dans le détail du trajet.'),
    h('div', { class: 'row wrap gap' }, select, h('button', { class: 'btn small', onclick: reset }, 'Réinitialiser l’analyse')),
    supportNote,
    instructions,
    markerRow,
    markerNote,
    result,
  );

  function render() {
    const id = app.recorder.status.diagnostic;
    if (select.value !== (id ?? '')) select.value = id ?? '';
    const preset = id ? DIAGNOSTIC_BY_ID.get(id) : undefined;
    instructions.replaceChildren(...(preset?.instructions.map((t) => h('li', null, t)) ?? []));
    const m = preset?.marker;
    const rec = app.recorder.recording;
    // Au démarrage d'un enregistrement, l'état « off » sert de point de départ.
    if (m && rec && !wasRecording) {
      marker ??= 0;
      app.recorder.addEvent(m.pid, marker);
    }
    wasRecording = rec;
    markerRow.hidden = !m;
    markerNote.hidden = !m;
    if (m) {
      markerBtns[0].textContent = m.off;
      markerBtns[1].textContent = m.on;
      markerBtns.forEach((b, i) => { b.disabled = !rec; b.classList.toggle('selected', marker === i); });
      markerNote.textContent = rec ? 'Appuyez à chaque changement.' : 'Démarrez l’enregistrement pour saisir les repères (ils sont nécessaires à l’analyse).';
    }
    const supported = app.state.info?.supportedPids;
    const missing = preset && supported ? preset.high.filter((p) => p < 0x100 && !supported.includes(p)) : [];
    supportNote.textContent = missing.length ? `Non supporté par ce véhicule : ${missing.map((p) => p.toString(16).toUpperCase()).join(', ')} — mode inutilisable.` : '';
    if (!preset) {
      result.replaceChildren();
      return;
    }
    if (isGuided(preset.id)) {
      result.replaceChildren(...(guided ? guidedBlock(guided.report()) : []));
    } else if (preset.id === 'exhaust') {
      const r = exhaust.report();
      result.replaceChildren(verdictBox(r.verdict, r.message), h('ul', { class: 'small' }, exhaustRows(r)));
    } else {
      const r = intake.report();
      result.replaceChildren(verdictBox(r.verdict, r.message), h('ul', { class: 'small' }, intakeRows(r)));
    }
  }

  const offs = [
    app.recorder.values.on((v) => {
      if (!app.recorder.status.diagnostic) return;
      exhaust.update(v);
      intake.update(v);
      guided?.update(v);
    }),
    app.recorder.statusChanged.on(render),
    app.changed.on(render),
  ];
  const tick = setInterval(render, 1000);
  render();
  return { el, dispose: () => { offs.forEach((o) => o()); clearInterval(tick); } };
}

/** Utilisé par le détail de trajet. */
export const DIAG_PIDS = { exhaust: [PID.O2_S2, PID.O2_S1], intake: [PID.MAP, PID.THROTTLE] };
