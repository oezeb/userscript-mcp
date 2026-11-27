// Stable element refs. A random per-page-load prefix means a ref from a previous
// page load can never silently resolve to a different element on the new page.

const loadTag =
  String.fromCharCode(97 + Math.floor(Math.random() * 26)) + String.fromCharCode(97 + Math.floor(Math.random() * 26));
let counter = 0;
const elToRef = new WeakMap<Element, string>();
const refToEl = new Map<string, WeakRef<Element>>();

export function refFor(el: Element): string {
  let ref = elToRef.get(el);
  if (!ref) {
    ref = `${loadTag}${++counter}`;
    elToRef.set(el, ref);
    refToEl.set(ref, new WeakRef(el));
  }
  return ref;
}

export function resolveRef(ref: unknown): Element {
  if (typeof ref !== "string" || !ref) throw new Error("A ref is required.");
  const el = refToEl.get(ref)?.deref();
  if (!el) {
    throw new Error(
      ref.startsWith(loadTag)
        ? `Ref ${ref} no longer exists. Take a new snapshot.`
        : `Ref ${ref} is from a different page load. Take a new snapshot.`,
    );
  }
  if (!el.isConnected) throw new Error(`Element ${ref} was removed from the page. Take a new snapshot.`);
  return el;
}

/** Short human description of an element, for action results. */
export function describe(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const id = el.id ? `#${el.id}` : "";
  const field = el as HTMLInputElement;
  const fieldName =
    el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT"
      ? (field.labels?.[0]?.textContent ?? field.placeholder ?? field.name)
      : null;
  const text = (el.getAttribute("aria-label") ?? (fieldName || (el as HTMLElement).innerText) ?? el.textContent ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return `<${tag}${id}>${text ? ` "${text}"` : ""}`;
}
