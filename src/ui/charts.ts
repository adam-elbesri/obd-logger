import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import type { Sample } from '../db/db';
import { PID_BY_NUM } from '../elm327/pids';
import { MAX_GAP_MS } from '../recorder/stats';

export interface ChartSpec {
  title: string;
  unit: string;
  /** Série en escalier prolongée jusqu'à la fin (états saisis par l'utilisateur). */
  step?: boolean;
  series: { pid: number; color: string }[];
}

export const TRIP_CHARTS: ChartSpec[] = [
  { title: 'Vitesse', unit: 'km/h', series: [{ pid: 0x0d, color: '#3ddc97' }] },
  { title: 'Régime', unit: 'tr/min', series: [{ pid: 0x0c, color: '#ffb020' }] },
  {
    title: 'Températures',
    unit: '°C',
    series: [
      { pid: 0x05, color: '#ff6b6b' },
      { pid: 0x0f, color: '#4dabf7' },
      { pid: 0x46, color: '#b197fc' },
    ],
  },
  {
    title: 'Papillon et charge',
    unit: '%',
    series: [
      { pid: 0x11, color: '#63e6be' },
      { pid: 0x04, color: '#ffa94d' },
    ],
  },
  {
    title: 'Correction carburant',
    unit: '%',
    series: [
      { pid: 0x06, color: '#f783ac' },
      { pid: 0x07, color: '#ffd43b' },
    ],
  },
  { title: 'Avance à l’allumage', unit: '°', series: [{ pid: 0x0e, color: '#74c0fc' }] },
  {
    title: 'Sondes lambda',
    unit: 'V',
    series: [
      { pid: 0x14, color: '#69db7c' },
      { pid: 0x15, color: '#da77f2' },
    ],
  },
  { title: 'Tension batterie', unit: 'V', series: [{ pid: 0x100, color: '#ffe066' }] },
  {
    title: 'Odeur signalée (0–2) et recyclage (0/1)',
    unit: '',
    step: true,
    series: [
      { pid: 0x200, color: '#ff6b6b' },
      { pid: 0x201, color: '#4dabf7' },
    ],
  },
  {
    title: 'Repères (poussé, consommateurs : 0/1) et système carburant (1 BO froid, 2 BF, 4 BO charge)',
    unit: '',
    step: true,
    series: [
      { pid: 0x202, color: '#ffa94d' },
      { pid: 0x203, color: '#ffe066' },
      { pid: 0x03, color: '#63e6be' },
    ],
  },
];

/**
 * Série alignée pour uPlot (x en secondes). Une coupure > MAX_GAP_MS insère un `null`
 * explicite pour interrompre la courbe au lieu de relier deux points éloignés.
 */
function toTable(points: readonly Sample[]): uPlot.AlignedData {
  const xs: number[] = [];
  const ys: (number | null)[] = [];
  for (let i = 0; i < points.length; i++) {
    if (i > 0 && points[i].t - points[i - 1].t > MAX_GAP_MS) {
      xs.push((points[i - 1].t + 1) / 1000);
      ys.push(null);
    }
    xs.push(points[i].t / 1000);
    ys.push(points[i].value);
  }
  return [xs, ys];
}

const hms = new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
/** Graduations en heure française ; dixièmes de seconde quand on zoome très fort. */
const timeTicks = (_u: uPlot, splits: number[], _ax: number, _space: number, incr: number) =>
  splits.map((v) => hms.format(v * 1000) + (incr < 1 ? ',' + Math.round((v % 1) * 10) : ''));

const AXIS = { stroke: '#9aa4b2', grid: { stroke: '#232b35', width: 1 }, ticks: { stroke: '#232b35', width: 1 } };

/**
 * Crée des graphiques synchronisés (curseur + zoom). Glisser pour zoomer,
 * double-clic pour revenir à la vue complète. Renvoie une fonction de nettoyage.
 */
export function renderTripCharts(container: HTMLElement, samples: readonly Sample[]): () => void {
  const byPid = new Map<number, Sample[]>();
  for (const s of samples) {
    let arr = byPid.get(s.pid);
    if (!arr) byPid.set(s.pid, (arr = []));
    arr.push(s);
  }

  const plots: uPlot[] = [];
  const sync = uPlot.sync('trip');
  let syncing = false;

  for (const spec of TRIP_CHARTS) {
    const present = spec.series.filter((s) => (byPid.get(s.pid)?.length ?? 0) > 0);
    if (present.length === 0) continue;
    const lastT = samples.length ? samples[samples.length - 1].t : 0;
    const tables = present.map((s) => {
      const pts = byPid.get(s.pid)!;
      // État saisi : on le prolonge jusqu'à la fin du trajet (pas de coupure entre deux appuis).
      if (!spec.step) return toTable(pts);
      const ext = [...pts, { ...pts[pts.length - 1], t: lastT }];
      return [ext.map((p) => p.t / 1000), ext.map((p) => p.value)] as uPlot.AlignedData;
    });
    // NULL_RETAIN (1) : garde nos null explicites (coupures) ; les trous d'alignement restent undefined et sont enjambés.
    const data = tables.length === 1 ? tables[0] : uPlot.join(tables, tables.map(() => [1]));

    const wrap = document.createElement('div');
    wrap.className = 'chart';
    container.append(wrap);

    const opts: uPlot.Options = {
      title: spec.unit ? `${spec.title} (${spec.unit})` : spec.title,
      width: Math.max(300, container.clientWidth),
      height: 220,
      cursor: { sync: { key: sync.key, setSeries: true }, drag: { x: true, y: false } },
      scales: { x: { time: true } },
      axes: [{ ...AXIS, values: timeTicks }, { ...AXIS, size: 55 }],
      legend: { live: true },
      series: [
        { label: 'Heure', value: (_u: uPlot, v: number | null) => (v == null ? '—' : hms.format(v * 1000)) },
        ...present.map((s) => ({
          label: PID_BY_NUM.get(s.pid)?.name ?? s.pid.toString(16),
          stroke: s.color,
          width: 1.5,
          spanGaps: !!spec.step,
          points: { show: false },
          ...(spec.step ? { paths: uPlot.paths.stepped!({ align: 1 }) } : {}),
          value: (_u: uPlot, v: number | null) => (v === null || v === undefined ? '—' : `${v.toFixed(PID_BY_NUM.get(s.pid)?.decimals ?? 1)} ${spec.unit}`),
        })),
      ],
      hooks: {
        // Propagation du zoom horizontal aux autres graphiques.
        setScale: [
          (u, key) => {
            if (key !== 'x' || syncing) return;
            syncing = true;
            const { min, max } = u.scales.x;
            for (const p of plots) if (p !== u && min !== undefined && max !== undefined) p.setScale('x', { min, max });
            syncing = false;
          },
        ],
      },
    };
    plots.push(new uPlot(opts, data, wrap));
  }

  if (plots.length === 0) {
    container.append(Object.assign(document.createElement('p'), { className: 'muted', textContent: 'Pas de données à afficher.' }));
  }

  const ro = new ResizeObserver(() => {
    const w = Math.max(300, container.clientWidth);
    for (const p of plots) p.setSize({ width: w, height: 220 });
  });
  ro.observe(container);

  return () => {
    ro.disconnect();
    for (const p of plots) p.destroy();
  };
}
