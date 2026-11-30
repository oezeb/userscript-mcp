// Realm-safe DOM helpers. Elements inside same-origin iframes belong to the frame's window, so
// `el instanceof HTMLInputElement` (the top window's constructor) is false for them.

interface Ctors {
  Element: Element;
  HTMLElement: HTMLElement;
  HTMLInputElement: HTMLInputElement;
  HTMLTextAreaElement: HTMLTextAreaElement;
  HTMLSelectElement: HTMLSelectElement;
  HTMLLabelElement: HTMLLabelElement;
  HTMLSlotElement: HTMLSlotElement;
  HTMLIFrameElement: HTMLIFrameElement;
}

/** `instanceof` against the constructor of the node's own window. */
export function isA<K extends keyof Ctors>(n: unknown, k: K): n is Ctors[K] {
  const w = (n as Node | null | undefined)?.ownerDocument?.defaultView as unknown as Record<string, Function> | null;
  return !!w && typeof w[k] === "function" && n instanceof w[k];
}

export const docOf = (el: Element): Document => el.ownerDocument;
export const winOf = (el: Element): Window => el.ownerDocument.defaultView ?? window;

/** The document of a same-origin iframe, or null when it is cross-origin or not loaded. */
export function frameDoc(frame: Element): Document | null {
  try {
    return (frame as HTMLIFrameElement).contentDocument ?? null;
  } catch {
    return null;
  }
}

/** The top document plus every reachable same-origin iframe document (depth-first, bounded). */
export function allDocs(root: Document = document, max = 20): Document[] {
  const out: Document[] = [];
  const visit = (d: Document) => {
    if (out.length >= max) return;
    out.push(d);
    for (const f of d.querySelectorAll("iframe, frame")) {
      const fd = frameDoc(f);
      if (fd?.body) visit(fd);
    }
  };
  visit(root);
  return out;
}

/** querySelectorAll across the top document and its same-origin frames. */
export function queryAll(selector: string): Element[] {
  return allDocs().flatMap((d) => [...d.querySelectorAll(selector)]);
}

/** Visible text of the page including same-origin frames. */
export function allText(): string {
  return allDocs()
    .map((d) => d.body?.innerText ?? "")
    .join("\n");
}
