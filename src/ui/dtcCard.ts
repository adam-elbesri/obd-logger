import { describeError, type AppController } from '../app/controller';
import type { DtcMode, DtcReadout, Mode06Readout } from '../elm327/Elm327';
import { DTC_DESCRIPTIONS, describeMode06Id, misfireCounts } from '../elm327/dtc';
import type { MonitorReadout } from '../elm327/Elm327';
import { misfireMonitorVerdict } from '../recorder/guidedTests';
import { verdictBox } from './diagnosticCard';
import { h } from './dom';

const hex = (b: number) => b.toString(16).padStart(2, '0').toUpperCase();

const MODE_LABEL: Record<DtcMode, string> = {
  '03': 'Codes mémorisés (mode 03)',
  '07': 'Codes en attente (mode 07)',
  '0A': 'Codes permanents (mode 0A)',
};

function rawBlock(items: { command: string; lines: string[] }[]): HTMLElement {
  return h(
    'details',
    { class: 'small' },
    h('summary', null, 'Réponses brutes'),
    h('pre', { class: 'raw' }, items.map((i) => `> ${i.command}\n${i.lines.join('\n') || '(vide)'}`).join('\n')),
  );
}

function renderDtcs(r: DtcReadout): HTMLElement {
  let body: HTMLElement;
  if (r.codes.length) {
    body = h(
      'ul',
      { class: 'small' },
      r.codes.map((c) => h('li', null, h('strong', null, c), ' — ', DTC_DESCRIPTIONS[c] ?? 'code constructeur ou non répertorié')),
    );
  } else if (r.error === 'NO DATA') {
    body = h('p', { class: 'small' }, 'Aucune réponse (NO DATA). Sur les anciens protocoles, cela signifie généralement « aucun code » ; sinon le mode n’est pas géré.');
  } else if (r.error) {
    body = h('p', { class: 'small' }, `Erreur : ${r.error}`);
  } else {
    body = h('p', { class: 'small' }, 'Aucun code.');
  }
  return h('div', null, h('h4', null, MODE_LABEL[r.mode]), body, rawBlock([{ command: r.mode, lines: r.lines }]));
}

function renderMode06(r: Mode06Readout): HTMLElement {
  const title = h('h4', null, `Tests embarqués (mode 06, ${r.can ? 'format CAN' : 'ancien format'})`);
  if (r.error || r.supported.length === 0) {
    return h(
      'div',
      null,
      title,
      h('p', { class: 'small' }, `Mode 06 non géré par ce véhicule${r.error ? ` (${r.error})` : ''}.`),
      rawBlock(r.raw),
    );
  }
  const misfires = misfireCounts(r.results);
  const misfireBlock = misfires.length
    ? h(
        'div',
        null,
        h('p', { class: 'small' }, h('strong', null, 'Compteurs de ratés par cylindre')),
        h(
          'table',
          { class: 'small table' },
          h('tr', null, h('th', null, 'Cylindre'), h('th', null, 'Moy. 10 cycles'), h('th', null, 'Dernier cycle')),
          misfires.map((m) =>
            h('tr', null, h('td', null, String(m.cylinder)), h('td', null, m.ewma10 ?? '—'), h('td', null, m.lastCycle ?? '—')),
          ),
        ),
      )
    : h('p', { class: 'small muted' }, r.can
        ? 'Pas de compteurs de ratés par cylindre (MID A2…) annoncés.'
        : 'Ancien format : pas de compteurs de ratés normalisés. Les tests ci-dessous sont définis par le constructeur.');
  const rows = r.results.map((t) =>
    h(
      'tr',
      null,
      h('td', null, describeMode06Id(t.id, r.can)),
      h('td', null, `${r.can ? 'TID' : 'CID'} ${hex(t.test)}${t.unit !== null ? ` · UAS ${hex(t.unit)}` : ''}`),
      h('td', null, String(t.value)),
      h('td', null, t.min ?? '—'),
      h('td', null, t.max ?? '—'),
      h('td', { class: t.pass ? 'ok' : 'bad' }, t.pass ? 'OK' : 'Hors limites'),
    ),
  );
  return h(
    'div',
    null,
    title,
    h('p', { class: 'small muted' }, `Identifiants annoncés : ${r.supported.map(hex).join(' ')}. Valeurs brutes (non mises à l’échelle).`),
    misfireBlock,
    rows.length
      ? h(
          'table',
          { class: 'small table' },
          h('tr', null, h('th', null, 'Test'), h('th', null, 'Id'), h('th', null, 'Valeur'), h('th', null, 'Min'), h('th', null, 'Max'), h('th', null, 'Statut')),
          rows,
        )
      : h('p', { class: 'small' }, 'Aucun résultat décodé.'),
    rawBlock(r.raw),
  );
}

function renderMonitors(m: MonitorReadout, pending: DtcReadout, stored: DtcReadout): HTMLElement {
  const title = h('h4', null, 'Test 1 — Moniteurs (0101) et moniteur de ratés');
  if (!m.report) {
    return h('div', null, title, h('p', { class: 'small' }, `Lecture impossible (${m.error ?? 'réponse vide'}).`), rawBlock([{ command: '0101', lines: m.lines }]));
  }
  const r = m.report;
  const ok = (x: DtcReadout) => (x.error && x.error !== 'NO DATA' ? null : x.codes);
  const v = misfireMonitorVerdict(r, ok(pending), ok(stored));
  return h(
    'div',
    null,
    title,
    verdictBox(v.verdict, v.message),
    h('p', { class: 'small' }, `Voyant moteur : ${r.milOn ? 'ALLUMÉ' : 'éteint'} · codes mémorisés : ${r.dtcCount} · codes en attente : ${pending.codes.length ? pending.codes.join(', ') : 'aucun'}`),
    h(
      'table',
      { class: 'small table' },
      h('tr', null, h('th', null, 'Moniteur'), h('th', null, 'État')),
      r.monitors.filter((x) => x.supported).map((x) =>
        h('tr', null, h('td', null, x.name), h('td', { class: x.complete ? 'ok' : '' }, x.complete ? 'Terminé' : 'Non terminé')),
      ),
    ),
    h('p', { class: 'small muted' }, `Non supportés : ${r.monitors.filter((x) => !x.supported).map((x) => x.name).join(', ') || 'aucun'}.`),
    rawBlock([{ command: '0101', lines: m.lines }, { command: '07', lines: pending.lines }, { command: '03', lines: stored.lines }]),
  );
}

/** Carte « Codes défaut et tests embarqués » de l'écran Live. */
export function dtcCard(app: AppController): { el: HTMLElement; dispose: () => void } {
  const result = h('div');
  const status = h('p', { class: 'muted small' });
  let busy = false;

  const run = async (label: string, task: () => Promise<HTMLElement>) => {
    if (busy) return;
    busy = true;
    render();
    status.textContent = `${label}…`;
    try {
      const el = await task();
      result.replaceChildren(el);
      status.textContent = `Lu à ${new Date().toLocaleTimeString('fr-FR')}.`;
    } catch (err) {
      status.textContent = `Échec : ${describeError(err)}`;
    } finally {
      busy = false;
      render();
    }
  };

  const btn03 = h('button', { class: 'btn small', onclick: () => void run('Lecture des codes mémorisés', async () => renderDtcs(await app.readDtcs('03'))) }, 'Codes mémorisés (03)');
  const btn07 = h('button', { class: 'btn small', onclick: () => void run('Lecture des codes en attente', async () => renderDtcs(await app.readDtcs('07'))) }, 'Codes en attente (07)');
  const btn06 = h('button', { class: 'btn small', onclick: () => void run('Lecture des tests embarqués (peut prendre ~10 s en K-line)', async () => renderMode06(await app.readMode06())) }, 'Tests embarqués / ratés (06)');
  const btnMon = h('button', { class: 'btn small', onclick: () => void run('Lecture des moniteurs et des codes', async () => {
    const m = await app.readMonitors();
    const pending = await app.readDtcs('07');
    const stored = await app.readDtcs('03');
    return renderMonitors(m, pending, stored);
  }) }, 'Test 1 — Moniteur de ratés');
  const buttons = [btnMon, btn03, btn07, btn06];

  const el = h(
    'section',
    { class: 'card' },
    h('h3', null, 'Codes défaut et tests embarqués'),
    h('p', { class: 'muted small' }, 'Lecture seule : rien n’est effacé. Les codes en attente (07) apparaissent dès le premier cycle où un défaut est détecté, avant l’allumage du voyant. Contact mis, idéalement moteur tournant.'),
    h('div', { class: 'row wrap gap' }, buttons),
    status,
    result,
  );

  function render() {
    const ready = app.state.phase === 'ready';
    for (const b of buttons) b.disabled = busy || !ready;
  }

  const offs = [app.changed.on(render)];
  render();
  return { el, dispose: () => offs.forEach((o) => o()) };
}
