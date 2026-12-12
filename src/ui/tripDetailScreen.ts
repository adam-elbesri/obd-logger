import { db, type Session } from '../db/db';
import { samplesToWideCsv } from '../export/csv';
import { downloadText, exportBaseName, sessionToJson } from '../export/json';
import { finalizeSession } from '../recorder/Recorder';
import { PID_BY_NUM } from '../elm327/pids';
import { renderTripCharts } from './charts';
import { DIAGNOSTIC_BY_ID, analyzeSamples, isGuided } from '../recorder/diagnostics';
import { analyzeOdor } from '../recorder/odor';
import { odorReportCard } from './odorCard';
import { exhaustRows, guidedBlock, intakeRows, verdictBox } from './diagnosticCard';
import { h } from './dom';
import { loadVehicle } from '../app/vehicle';
import { dateTime, duration, hexPid, num } from './format';

export function mountTripDetail(root: HTMLElement, id: number): () => void {
  let cleanup: (() => void) | null = null;
  let alive = true;
  const body = h('div', null, h('p', { class: 'muted' }, 'Chargement…'));
  root.append(h('a', { href: '#/trips', class: 'back' }, '← Trajets'), body);

  (async () => {
    let session = await db.sessions.get(id);
    if (!session) {
      body.replaceChildren(h('p', null, 'Trajet introuvable.'));
      return;
    }
    // Recalcul à chaque ouverture : suit les évolutions du calcul et du profil moteur.
    if (session.closed) {
      await finalizeSession(id);
      session = (await db.sessions.get(id))!;
    }
    const samples = await db.samplesOf(id);
    if (!alive) return;
    const s: Session = session;
    const st = s.stats;

    const stat = (label: string, value: string) => h('div', null, h('div', { class: 'stat-label' }, label), h('div', { class: 'stat-value sm' }, value));
    const notes = h('textarea', { rows: 2, placeholder: 'Notes (trajet, conditions, carburant…)', value: s.notes });
    const saved = h('span', { class: 'muted small' });
    notes.addEventListener('change', async () => {
      await db.sessions.update(id, { notes: notes.value });
      saved.textContent = 'Enregistré';
      setTimeout(() => (saved.textContent = ''), 1500);
    });

    // Rapport des modes diagnostic utilisés pendant ce trajet.
    const used = s.diagnostics ?? [];
    const rep = used.length ? analyzeSamples(samples, used.filter(isGuided)) : null;
    const diagCard = rep
      ? h(
          'section',
          { class: 'card' },
          h('h3', null, 'Diagnostic'),
          used.includes('exhaust') && rep.exhaust
            ? [h('h4', null, 'Échappement et sondes lambda'), verdictBox(rep.exhaust.verdict, rep.exhaust.message), h('ul', { class: 'small' }, exhaustRows(rep.exhaust))]
            : null,
          used.includes('intake') && rep.intake
            ? [h('h4', null, 'Admission (filtre à air)'), verdictBox(rep.intake.verdict, rep.intake.message), h('ul', { class: 'small' }, intakeRows(rep.intake))]
            : null,
          used.filter(isGuided).flatMap((g) => {
            const r = rep.guided[g];
            return r ? [h('h4', null, DIAGNOSTIC_BY_ID.get(g)?.name ?? g), ...guidedBlock(r)] : [];
          }),
        )
      : null;

    const odorRep = analyzeOdor(samples);
    const odorEl = odorRep ? odorReportCard(odorRep, s.start) : null;

    const charts = h('div', { class: 'charts' });
    const pidList = [...new Set(samples.map((x) => x.pid))].sort((a, b) => a - b)
      .map((p) => PID_BY_NUM.get(p)?.name ?? hexPid(p)).join(', ');

    body.replaceChildren(
      h('h2', null, dateTime(s.start), !s.closed ? h('span', { class: 'pill ready' }, ' En cours') : null),
      h(
        'section',
        { class: 'card' },
        h(
          'div',
          { class: 'stats4' },
          stat('Durée', duration(st?.durationMs ?? s.end - s.start)),
          stat('Distance (estimée)', st ? `${num(st.distanceKm, 2)} km` : '—'),
          stat('Vitesse moyenne', st ? `${num(st.avgSpeedKmh, 1)} km/h` : '—'),
          stat('Vitesse max', st ? `${num(st.maxSpeedKmh, 0)} km/h` : '—'),
          stat('Régime max', st ? `${num(st.maxRpm, 0)} tr/min` : '—'),
          stat(
            st?.fuelMethod === 'speed-density' ? 'Conso moyenne (est. sans MAF)' : 'Conso moyenne (est.)',
            st?.avgL100 != null ? `${num(st.avgL100, 1)} L/100 km` : '—',
          ),
          stat('Carburant (est.)', st?.fuelLitres != null ? `${num(st.fuelLitres, 2)} L` : '—'),
          stat('Échantillons', num(samples.length)),
          stat('Coupures du lien', num(s.dropouts ?? 0)),
        ),
        h('p', { class: 'muted small' }, `VIN : ${s.vin ?? 'non disponible'} · Protocole : ${s.protocol ?? '?'}`),
        h('p', { class: 'muted small' }, `PIDs enregistrés : ${pidList || 'aucun'}`),
        h('div', { class: 'notes' }, notes, saved),
        h(
          'div',
          { class: 'row wrap gap' },
          h('button', { class: 'btn primary', onclick: () => downloadText(`${exportBaseName(s)}.csv`, samplesToWideCsv(samples, { vehicle: loadVehicle() }), 'text/csv;charset=utf-8') }, 'Exporter CSV'),
          h('button', { class: 'btn', onclick: () => downloadText(`${exportBaseName(s)}.json`, sessionToJson(s, samples), 'application/json') }, 'Exporter JSON'),
          h(
            'button',
            {
              class: 'btn danger',
              disabled: !s.closed,
              onclick: async () => {
                if (!confirm('Supprimer ce trajet ?')) return;
                await db.deleteSession(id);
                location.hash = '#/trips';
              },
            },
            'Supprimer',
          ),
        ),
      ),
      ...(odorEl ? [odorEl] : []),
      ...(diagCard ? [diagCard] : []),
      h('p', { class: 'muted small' }, 'Glisser horizontalement sur un graphique pour zoomer (tous suivent), double-clic pour revenir à la vue complète.'),
      charts,
    );
    cleanup = renderTripCharts(charts, samples);
  })();

  return () => {
    alive = false;
    cleanup?.();
  };
}
