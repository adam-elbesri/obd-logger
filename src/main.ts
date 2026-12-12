import './style.css';
import { registerSW } from 'virtual:pwa-register';
import { AppController, type Phase } from './app/controller';
import { h } from './ui/dom';
import { mountLive } from './ui/liveScreen';
import { mountTrips } from './ui/tripsScreen';
import { mountTripDetail } from './ui/tripDetailScreen';
import { mountDebug } from './ui/debugScreen';
import { ensurePersistence } from './ui/storage';
import { debugLog } from './util/log';

const app = new AppController();

// --- Coquille : en-tête, navigation, zone d'écran, bannière de mise à jour
const dot = h('span', { class: 'dot' });
const tabs = [
  { hash: '#/live', label: 'Live' },
  { hash: '#/trips', label: 'Trajets' },
  { hash: '#/debug', label: 'Debug' },
].map((t) => ({ ...t, el: h('a', { href: t.hash, class: 'tab' }, t.label) }));
const recBadge = h('span', { class: 'rec-badge', hidden: true }, '● REC');
const banner = h('div', { class: 'banner', hidden: true });
const main = h('main', { id: 'screen' });

document.getElementById('app')!.append(
  h('header', { class: 'topbar' }, h('div', { class: 'brand' }, dot, 'OBD Logger', recBadge), h('nav', { class: 'tabs' }, tabs.map((t) => t.el))),
  banner,
  main,
);

const DOT_CLASS: Record<Phase, string> = { idle: '', connecting: 'busy', initializing: 'busy', ready: 'ok', reconnecting: 'warn', error: 'err' };
const refreshHeader = () => {
  dot.className = `dot ${DOT_CLASS[app.state.phase]}`;
  recBadge.hidden = !app.recorder.recording;
};
app.changed.on(refreshHeader);
app.recorder.statusChanged.on(refreshHeader);

// --- Routeur à base de hash
let unmount: (() => void) | null = null;
function route() {
  unmount?.();
  main.replaceChildren();
  const hash = location.hash || '#/live';
  const trip = /^#\/trip\/(\d+)$/.exec(hash);
  if (trip) unmount = mountTripDetail(main, Number(trip[1]));
  else if (hash === '#/trips') unmount = mountTrips(main, app);
  else if (hash === '#/debug') unmount = mountDebug(main, app);
  else unmount = mountLive(main, app);
  const active = trip ? '#/trips' : hash;
  for (const t of tabs) t.el.classList.toggle('active', t.hash === active || (t.hash === '#/live' && !tabs.some((x) => x.hash === active)));
}
window.addEventListener('hashchange', route);

// Avertit avant de quitter pendant un enregistrement.
window.addEventListener('beforeunload', (e) => {
  if (app.recorder.recording) e.preventDefault();
});

// --- Service worker : hors ligne + mise à jour à la demande (jamais en plein enregistrement)
const updateSW = registerSW({
  onNeedRefresh() {
    banner.replaceChildren(
      'Nouvelle version disponible. ',
      h('button', {
        class: 'btn small',
        onclick: () => {
          if (app.recorder.recording) {
            alert('Arrêtez l’enregistrement avant de mettre à jour.');
            return;
          }
          void updateSW(true);
        },
      }, 'Mettre à jour'),
    );
    banner.hidden = false;
  },
  onOfflineReady() {
    banner.replaceChildren('Application prête à fonctionner hors ligne.');
    banner.hidden = false;
    setTimeout(() => (banner.hidden = true), 4000);
  },
  onRegisterError(err: unknown) {
    debugLog.warn(`Service worker non enregistré : ${String(err)}`);
  },
});

void (async () => {
  try {
    await app.boot();
    await ensurePersistence();
  } catch (err) {
    debugLog.error(`Démarrage : ${(err as Error).message}`);
  }
  route();
  refreshHeader();
})();
