import type { AppController } from '../app/controller';
import { debugLog, type LogEntry } from '../util/log';
import { h } from './dom';
import { time } from './format';

const MAX_RENDERED = 600;

export function mountDebug(root: HTMLElement, app: AppController): () => void {
  const logEl = h('div', { class: 'log', role: 'log' });
  const input = h('input', { type: 'text', placeholder: 'ex. ATRV, ATDPN, 010C, 0902', autocomplete: 'off', spellcheck: false, autocapitalize: 'characters' });
  const result = h('div', { class: 'muted small mono' });
  const autoscroll = h('input', { type: 'checkbox', checked: true });

  async function send(e: Event) {
    e.preventDefault();
    const cmd = input.value.trim();
    if (!cmd) return;
    result.textContent = '…';
    try {
      const r = await app.sendManual(cmd);
      result.textContent = `${r.command} → ${r.lines.join(' | ') || '(vide)'}${r.error ? ` [${r.error}]` : ''} (${r.durationMs} ms)`;
      input.select();
    } catch (err) {
      result.textContent = `Erreur : ${(err as Error).message}`;
    }
  }

  const line = (e: LogEntry) => h('div', { class: `log-line ${e.dir}` }, h('span', { class: 'log-t' }, time(e.t)), h('span', { class: 'log-dir' }, e.dir.toUpperCase()), h('span', null, e.text));

  // Des dizaines d'entrées/s pendant le polling : on les insère par lot à chaque frame.
  let pending: LogEntry[] = [];
  let raf = 0;
  function append(e: LogEntry) {
    pending.push(e);
    raf ||= requestAnimationFrame(() => {
      raf = 0;
      logEl.append(...pending.slice(-MAX_RENDERED).map(line));
      pending = [];
      while (logEl.childElementCount > MAX_RENDERED) logEl.firstElementChild?.remove();
      if (autoscroll.checked) logEl.scrollTop = logEl.scrollHeight;
    });
  }

  const dropBtn = h('button', { class: 'btn', onclick: () => void app.simulateDropout() }, 'Simuler une coupure');
  const updateButtons = () => {
    dropBtn.hidden = !(app.isSimulator && app.state.phase === 'ready');
  };

  root.append(
    h('h2', null, 'Debug'),
    h(
      'section',
      { class: 'card' },
      h('form', { class: 'row gap', onsubmit: send }, input, h('button', { class: 'btn primary', type: 'submit' }, 'Envoyer')),
      result,
      h('p', { class: 'muted small' }, 'La commande est insérée dans la file entre deux requêtes de polling. Attention : ATZ, ATE1, ATS1… modifient l’état de l’interface pendant le polling.'),
    ),
    h(
      'div',
      { class: 'row wrap gap' },
      h('button', { class: 'btn', onclick: () => void navigator.clipboard.writeText(debugLog.toText()) }, 'Copier le log'),
      h('button', { class: 'btn', onclick: () => debugLog.clear() }, 'Effacer'),
      dropBtn,
      h('label', { class: 'check small' }, autoscroll, ' Défilement auto'),
    ),
    logEl,
  );

  for (const e of debugLog.entries.slice(-MAX_RENDERED)) logEl.append(line(e));
  logEl.scrollTop = logEl.scrollHeight;
  updateButtons();
  const offs = [
    debugLog.added.on(append),
    debugLog.cleared.on(() => logEl.replaceChildren()),
    app.changed.on(updateButtons),
  ];
  return () => {
    offs.forEach((o) => o());
    cancelAnimationFrame(raf);
  };
}
