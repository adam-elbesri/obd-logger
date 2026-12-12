const nf = (d: number) => new Intl.NumberFormat('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d });
const cache = new Map<number, Intl.NumberFormat>();

export function num(v: number | null | undefined, decimals = 0): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  let f = cache.get(decimals);
  if (!f) cache.set(decimals, (f = nf(decimals)));
  return f.format(v);
}

export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const p = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h} h ${p(m)} min` : m > 0 ? `${m} min ${p(sec)} s` : `${sec} s`;
}

export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
}

const dateFmt = new Intl.DateTimeFormat('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
export const dateTime = (t: number) => dateFmt.format(t);

const timeFmt = new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
export const time = (t: number) => timeFmt.format(t) + '.' + String(t % 1000).padStart(3, '0');

export function bytes(n: number): string {
  if (n < 1024) return `${n} o`;
  if (n < 1024 ** 2) return `${num(n / 1024, 0)} Ko`;
  if (n < 1024 ** 3) return `${num(n / 1024 ** 2, 1)} Mo`;
  return `${num(n / 1024 ** 3, 2)} Go`;
}

export const hexPid = (p: number) => p.toString(16).toUpperCase().padStart(2, '0');
