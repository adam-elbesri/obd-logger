import type { AppController } from '../app/controller';
import { db, type Session } from '../db/db';
import { finalizeSession } from '../recorder/Recorder';
import { h, clear } from './dom';
import { dateTime, duration, num } from './format';

export function mountTrips(root: HTMLElement, app: AppController): () => void {
  const list = h('div', { class: 'trip-list' }, h('p', { class: 'muted' }, 'Chargement…'));
  root.append(h('h2', null, 'Trajets'), list);
  let alive = true;

  async function load() {
    const sessions = (await db.sessions.orderBy('start').reverse().toArray()).filter((s) => s.id !== undefined);
    // Sessions fermées sans statistiques (anciennes versions, crash) : calcul paresseux.
    for (const s of sessions) {
      if (s.closed && !s.stats) {
        await finalizeSession(s.id!);
        Object.assign(s, await db.sessions.get(s.id!));
      }
    }
    if (!alive) return;
    clear(list);
    if (sessions.length === 0) {
      list.append(h('p', { class: 'muted' }, 'Aucun trajet enregistré. Connectez-vous (ou lancez le simulateur) puis démarrez un enregistrement depuis l’écran Live.'));
      return;
    }
    for (const s of sessions) list.append(row(s));
  }

  function row(s: Session): HTMLElement {
    const active = app.recorder.status.sessionId === s.id;
    const st = s.stats;
    const cell = (label: string, value: string) => h('div', null, h('div', { class: 'stat-label' }, label), h('div', { class: 'stat-value sm' }, value));
    return h(
      'article',
      { class: 'card trip' },
      h(
        'div',
        { class: 'row space wrap' },
        h('a', { class: 'trip-title', href: `#/trip/${s.id}` }, dateTime(s.start)),
        active ? h('span', { class: 'pill ready' }, 'En cours') : null,
      ),
      h(
        'div',
        { class: 'stats4' },
        cell('Durée', duration((st?.durationMs ?? s.end - s.start))),
        cell('Distance', st ? `${num(st.distanceKm, 1)} km` : '—'),
        cell('Moyenne', st ? `${num(st.avgSpeedKmh, 0)} km/h` : '—'),
        cell('Max', st ? `${num(st.maxSpeedKmh, 0)} km/h` : '—'),
      ),
      s.notes ? h('p', { class: 'muted small' }, s.notes) : null,
      h(
        'div',
        { class: 'row gap' },
        h('a', { class: 'btn', href: `#/trip/${s.id}` }, 'Détail'),
        h(
          'button',
          {
            class: 'btn danger',
            disabled: active,
            onclick: async () => {
              if (!confirm(`Supprimer le trajet du ${dateTime(s.start)} et ses ${s.sampleCount} échantillons ?`)) return;
              await db.deleteSession(s.id!);
              await load();
            },
          },
          'Supprimer',
        ),
        h('span', { class: 'muted small' }, `${num(s.sampleCount)} échantillons${s.dropouts ? ` · ${s.dropouts} coupure(s)` : ''}`),
      ),
    );
  }

  void load();
  const off = app.recorder.statusChanged.on(() => void load());
  return () => {
    alive = false;
    off();
  };
}
