type Child = Node | string | number | null | undefined | false;
type Attrs = Record<string, unknown>;

/**
 * Création d'éléments DOM concise : h('button', { class: 'btn', onclick: fn }, 'Texte').
 * Les clés `on*` avec une fonction deviennent des écouteurs ; `class` → className ;
 * les autres sont posées comme propriétés si elles existent, sinon comme attributs.
 */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs | null = null,
  ...children: (Child | Child[])[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') {
        el.addEventListener(k.slice(2), v as EventListener);
      } else if (k === 'class') {
        el.className = String(v);
      } else if (k === 'style' && typeof v === 'string') {
        el.setAttribute('style', v);
      } else if (k in el && !k.includes('-')) {
        (el as unknown as Record<string, unknown>)[k] = v;
      } else {
        el.setAttribute(k, v === true ? '' : String(v));
      }
    }
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

export function clear(el: Element): void {
  while (el.firstChild) el.firstChild.remove();
}
