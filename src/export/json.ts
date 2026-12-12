import type { Sample, Session } from '../db/db';
import { PID_BY_NUM } from '../elm327/pids';

/** Export JSON brut : métadonnées de session + tous les échantillons tels qu'enregistrés. */
export function sessionToJson(session: Session, samples: readonly Sample[]): string {
  const pids = [...new Set(samples.map((s) => s.pid))].sort((a, b) => a - b).map((pid) => {
    const d = PID_BY_NUM.get(pid);
    return { pid, code: d?.code ?? '01' + pid.toString(16).padStart(2, '0').toUpperCase(), key: d?.key, name: d?.name, unit: d?.unit };
  });
  return JSON.stringify(
    {
      format: 'obd-logger-session',
      version: 1,
      exportedAt: new Date().toISOString(),
      session,
      pids,
      samples: samples.map((s) => ({ t: s.t, pid: s.pid, value: s.value })),
    },
    null,
    1,
  );
}

export function downloadText(filename: string, text: string, mime: string): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function exportBaseName(session: Session): string {
  const d = new Date(session.start);
  const p = (n: number) => String(n).padStart(2, '0');
  return `trajet-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}
