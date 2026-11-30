// DOM actions. Every action reports what changed afterwards.

import { dialogLog, network } from "./hooks.js";
import { allDocs, docOf, frameDoc, isA, winOf } from "./dom.js";
import { describe, resolveRef } from "./refs.js";
import { snapshotLines } from "./snapshot.js";

// ------------------------------------------------------------------ settle & diff

/** Resolves when the DOM has been quiet for `quietMs` and no requests are in flight (or after `maxMs`). */
export function settle(quietMs = 300, maxMs = 3000): Promise<void> {
  return new Promise((resolve) => {
    const start = Date.now();
    let last = start;
    const mo = new MutationObserver(() => {
      last = Date.now();
    });
    // Same-origin frames too: on app shells like zhipin the content lives in an iframe.
    for (const d of allDocs()) mo.observe(d, { subtree: true, childList: true, attributes: true, characterData: true });
    const tick = () => {
      const now = Date.now();
      if ((now - last >= quietMs && network.inflight <= 0) || now - start >= maxMs) {
        mo.disconnect();
        resolve();
      } else setTimeout(tick, 50);
    };
    setTimeout(tick, 50);
  });
}

const DIFF_MAX_CHARS = 4000;

/** Runs an action, waits for the page to settle, and describes the result. */
export async function withDiff(action: () => Promise<string> | string): Promise<string> {
  // Focus moves on every click; leave it out of the diff to keep the signal clean.
  const lines = () => snapshotLines(document.body).lines.map((l) => l.trim().replace(" [focused]", ""));
  const before = lines();
  const dialogsBefore = dialogLog.length;
  const urlBefore = location.href;

  const note = await action();
  await settle();

  const parts = [note];
  if (location.href !== urlBefore) parts.push(`URL changed: ${location.href}`);
  for (const d of dialogLog.slice(dialogsBefore)) {
    parts.push(`Dialog (${d.type}): ${JSON.stringify(d.message)} → answered ${d.answer}`);
  }

  const after = lines();
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  let added = after.filter((l) => !beforeSet.has(l));
  let removed = before.filter((l) => !afterSet.has(l));
  // An element whose line changed but kept its ref is reported once, as "~".
  const refOf = (l: string) => l.match(/\[ref=(\w+)\]$/)?.[1];
  const removedRefs = new Set(removed.map(refOf).filter(Boolean));
  const changed = added.filter((l) => removedRefs.has(refOf(l)));
  const changedRefs = new Set(changed.map(refOf));
  added = added.filter((l) => !changedRefs.has(refOf(l)));
  removed = removed.filter((l) => !changedRefs.has(refOf(l)));
  const total = added.length + removed.length + changed.length;
  if (!total) {
    parts.push("No visible changes on the page.");
  } else if (total > Math.max(40, after.length * 0.6)) {
    parts.push(`The page changed substantially (${added.length} added, ${removed.length} removed, ${changed.length} changed). Call snapshot.`);
  } else {
    let diff = [
      ...changed.map((l) => `~ ${l}`),
      ...added.map((l) => `+ ${l}`),
      ...removed.map((l) => `- ${l}`),
    ].join("\n");
    if (diff.length > DIFF_MAX_CHARS) diff = diff.slice(0, DIFF_MAX_CHARS) + "\n[diff truncated; call snapshot]";
    parts.push(`Changes:\n${diff}`);
  }
  return parts.join("\n");
}

// ------------------------------------------------------------------ events

type Modifier = "Alt" | "Control" | "Meta" | "Shift";

function modifierInit(mods: Modifier[] = []) {
  return {
    altKey: mods.includes("Alt"),
    ctrlKey: mods.includes("Control"),
    metaKey: mods.includes("Meta"),
    shiftKey: mods.includes("Shift"),
  };
}

function center(el: Element): { x: number; y: number } {
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

function scrollIntoViewIfNeeded(el: Element): void {
  const r = el.getBoundingClientRect();
  if (r.top < 0 || r.left < 0 || r.bottom > winOf(el).innerHeight || r.right > winOf(el).innerWidth) {
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" as ScrollBehavior });
  }
}

function mouse(el: Element, type: string, init: MouseEventInit): void {
  const Ctor = type.startsWith("pointer") ? PointerEvent : MouseEvent;
  const bubbles = !type.endsWith("enter") && !type.endsWith("leave");
  el.dispatchEvent(
    new Ctor(type, {
      bubbles,
      cancelable: bubbles,
      composed: true,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
      ...init,
    } as PointerEventInit),
  );
}

function focusable(el: Element): el is HTMLElement {
  return isA(el, "HTMLElement") && (el.tabIndex >= 0 || el.isContentEditable) && !(el as HTMLButtonElement).disabled;
}

export function hover(ref: unknown): Promise<string> {
  const el = resolveRef(ref);
  return withDiff(() => {
    scrollIntoViewIfNeeded(el);
    const { x, y } = center(el);
    const init = { clientX: x, clientY: y };
    for (const t of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) {
      mouse(el, t, init);
    }
    return `Hovered ${describe(el)}.`;
  });
}

export function click(args: {
  ref?: unknown;
  button?: "left" | "right" | "middle";
  doubleClick?: boolean;
  modifiers?: Modifier[];
}): Promise<string> {
  const el = resolveRef(args.ref);
  return withDiff(() => {
    if ((el as HTMLButtonElement).disabled) throw new Error(`${describe(el)} is disabled.`);
    scrollIntoViewIfNeeded(el);
    const { x, y } = center(el);
    const button = args.button === "right" ? 2 : args.button === "middle" ? 1 : 0;
    const buttons = button === 2 ? 2 : button === 1 ? 4 : 1;
    const base = { clientX: x, clientY: y, button, ...modifierInit(args.modifiers) };

    let warning = "";
    const hit = docOf(el).elementFromPoint(x, y);
    if (hit && hit !== el && !el.contains(hit) && !hit.contains(el) && !(isA(hit, "HTMLLabelElement"))) {
      warning = ` Note: the element seems covered by ${describe(hit)}; events were sent to the target anyway.`;
    }

    for (const t of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) {
      mouse(el, t, { ...base, buttons: 0 });
    }
    const press = (detail: number) => {
      mouse(el, "pointerdown", { ...base, buttons, detail });
      mouse(el, "mousedown", { ...base, buttons, detail });
      if (focusable(el)) el.focus({ preventScroll: true });
      mouse(el, "pointerup", { ...base, buttons: 0, detail });
      mouse(el, "mouseup", { ...base, buttons: 0, detail });
      if (button === 2) mouse(el, "contextmenu", { ...base, buttons: 0, detail });
      else if (button === 1) mouse(el, "auxclick", { ...base, buttons: 0, detail });
      else mouse(el, "click", { ...base, buttons: 0, detail });
    };
    press(1);
    if (args.doubleClick) {
      press(2);
      mouse(el, "dblclick", { ...base, buttons: 0, detail: 2 });
    }
    return `Clicked ${describe(el)}.${warning}`;
  });
}

// ------------------------------------------------------------------ values

/** Sets a value through the prototype setter so React/Vue value trackers notice the change. */
function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const w = winOf(el) as unknown as typeof globalThis;
  const proto = isA(el, "HTMLTextAreaElement") ? w.HTMLTextAreaElement.prototype : w.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
}

function fireInput(el: Element, data: string | null, inputType = "insertText"): void {
  el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType, data }));
}
function fireChange(el: Element): void {
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function setChecked(el: HTMLInputElement, checked: boolean): void {
  if (el.checked !== checked) el.click(); // click() toggles and fires input/change like a real user
}

function selectValues(el: HTMLSelectElement, values: string[]): string[] {
  const chosen: HTMLOptionElement[] = [];
  for (const v of values) {
    const lower = v.trim().toLowerCase();
    const opt = [...el.options].find((o) => o.value === v) ?? [...el.options].find((o) => o.text.trim().toLowerCase() === lower);
    if (!opt) {
      const available = [...el.options].map((o) => o.text.trim()).slice(0, 30);
      throw new Error(`No option ${JSON.stringify(v)}. Available: ${JSON.stringify(available)}`);
    }
    chosen.push(opt);
  }
  if (!el.multiple && chosen.length > 1) throw new Error("This select only allows one value.");
  for (const o of el.options) o.selected = chosen.includes(o);
  fireInput(el, null, "insertReplacementText");
  fireChange(el);
  return chosen.map((o) => o.text.trim());
}

function fillOne(el: Element, value: string): string {
  const what = describe(el);
  if (isA(el, "HTMLSelectElement")) return `Selected ${JSON.stringify(selectValues(el, [value]))} in ${what}.`;
  if (isA(el, "HTMLInputElement") && (el.type === "checkbox" || el.type === "radio")) {
    setChecked(el, !/^(false|0|off|no|unchecked)$/i.test(value.trim()));
    return `${el.checked ? "Checked" : "Unchecked"} ${what}.`;
  }
  if (isA(el, "HTMLInputElement") && el.type === "file") {
    throw new Error("File inputs cannot be filled; file upload is not supported yet.");
  }
  if (isA(el, "HTMLInputElement") || isA(el, "HTMLTextAreaElement")) {
    if (el.disabled || el.readOnly) throw new Error(`${what} is disabled or read-only.`);
    el.focus({ preventScroll: true });
    setNativeValue(el, value);
    fireInput(el, value);
    fireChange(el);
    return `Filled ${what}.`;
  }
  if (isA(el, "HTMLElement") && el.isContentEditable) {
    el.focus({ preventScroll: true });
    const sel = winOf(el).getSelection();
    sel?.selectAllChildren(el);
    // execCommand keeps editor frameworks (ProseMirror, Lexical, Draft...) in sync.
    const ok = value ? docOf(el).execCommand("insertText", false, value) : docOf(el).execCommand("delete");
    if (!ok) {
      el.textContent = value;
      fireInput(el, value);
    }
    return `Filled ${what}.`;
  }
  throw new Error(`${what} is not a fillable field. Use click/type instead.`);
}

export function fill(args: { ref?: unknown; value?: unknown }): Promise<string> {
  const el = resolveRef(args.ref);
  return withDiff(() => fillOne(el, String(args.value ?? "")));
}

export function fillForm(args: { fields?: { ref: string; value: string }[] }): Promise<string> {
  const fields = (args.fields ?? []).map((f) => ({ el: resolveRef(f.ref), value: String(f.value) }));
  return withDiff(() => fields.map((f) => fillOne(f.el, f.value)).join("\n"));
}

export function selectOption(args: { ref?: unknown; values?: string[] }): Promise<string> {
  const el = resolveRef(args.ref);
  if (!(isA(el, "HTMLSelectElement"))) {
    throw new Error(`${describe(el)} is not a native <select>. For custom dropdowns, click it and then click the option.`);
  }
  return withDiff(() => `Selected ${JSON.stringify(selectValues(el, args.values ?? []))}.`);
}

// ------------------------------------------------------------------ keyboard

const KEY_CODES: Record<string, number> = {
  Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, " ": 32,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34,
};

function keyEvent(el: Element, type: string, key: string, mods: Modifier[]): boolean {
  const code =
    key.length === 1
      ? /[a-z]/i.test(key)
        ? `Key${key.toUpperCase()}`
        : /\d/.test(key)
          ? `Digit${key}`
          : key === " "
            ? "Space"
            : key
      : key;
  const keyCode = KEY_CODES[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
  const ev = new KeyboardEvent(type, { key, code, bubbles: true, cancelable: true, composed: true, ...modifierInit(mods) });
  // Many sites still read the legacy keyCode/which fields.
  Object.defineProperty(ev, "keyCode", { get: () => keyCode });
  Object.defineProperty(ev, "which", { get: () => keyCode });
  return el.dispatchEvent(ev);
}

function isEditable(el: Element): el is HTMLInputElement | HTMLTextAreaElement | HTMLElement {
  return (
    isA(el, "HTMLTextAreaElement") ||
    (isA(el, "HTMLInputElement") && !["checkbox", "radio", "button", "submit", "reset", "file", "image"].includes(el.type)) ||
    (isA(el, "HTMLElement") && el.isContentEditable)
  );
}

function insertText(el: Element, text: string): void {
  if (isA(el, "HTMLInputElement") || isA(el, "HTMLTextAreaElement")) {
    let next: string;
    try {
      const start = el.selectionStart ?? el.value.length;
      const end = el.selectionEnd ?? el.value.length;
      next = el.value.slice(0, start) + text + el.value.slice(end);
      setNativeValue(el, next);
      el.setSelectionRange(start + text.length, start + text.length);
    } catch {
      // Types like email/number don't support selection APIs.
      setNativeValue(el, el.value + text);
    }
    fireInput(el, text);
  } else {
    docOf(el).execCommand("insertText", false, text);
  }
}

function deleteBackward(el: Element): void {
  if (isA(el, "HTMLInputElement") || isA(el, "HTMLTextAreaElement")) {
    setNativeValue(el, el.value.slice(0, -1));
    fireInput(el, null, "deleteContentBackward");
  } else docOf(el).execCommand("delete");
}

function focusables(): HTMLElement[] {
  return [
    ...document.querySelectorAll<HTMLElement>(
      "a[href], button, input:not([type=hidden]), select, textarea, [tabindex], [contenteditable]",
    ),
  ].filter((e) => e.tabIndex >= 0 && !(e as HTMLButtonElement).disabled && e.offsetParent !== null);
}

/** Dispatches one key press and emulates the browser's default action where it matters. */
function pressOne(target: Element, key: string, mods: Modifier[]): void {
  const notCancelled = keyEvent(target, "keydown", key, mods);
  const printable = key.length === 1 && !mods.some((m) => m === "Control" || m === "Meta" || m === "Alt");
  if (notCancelled && (printable || key === "Enter")) keyEvent(target, "keypress", key, mods);

  if (notCancelled) {
    if (printable && isEditable(target)) insertText(target, key);
    else if (key === "Backspace" && isEditable(target)) deleteBackward(target);
    else if (key === "Enter") {
      if (isA(target, "HTMLInputElement") && target.form) target.form.requestSubmit();
      else if (isA(target, "HTMLTextAreaElement") || (isA(target, "HTMLElement") && target.isContentEditable)) {
        insertText(target, "\n");
      } else if (isA(target, "HTMLElement") && (target.tagName === "BUTTON" || target.tagName === "A")) target.click();
    } else if (key === " " && isA(target, "HTMLElement") && ["BUTTON", "SUMMARY"].includes(target.tagName)) {
      target.click();
    } else if (key === "Tab") {
      const list = focusables();
      const i = list.indexOf(target as HTMLElement);
      const next = list[(i + (mods.includes("Shift") ? -1 : 1) + list.length) % list.length];
      next?.focus();
    } else if ((key === "a" || key === "A") && (mods.includes("Control") || mods.includes("Meta"))) {
      if (isA(target, "HTMLInputElement") || isA(target, "HTMLTextAreaElement")) target.select();
      else docOf(target).execCommand("selectAll");
    }
  }
  keyEvent(target, "keyup", key, mods);
}

function parseChord(chord: string): { key: string; mods: Modifier[] } {
  const parts = chord === "+" ? ["+"] : chord.split("+").filter(Boolean);
  const key = parts.pop() ?? chord;
  const alias: Record<string, Modifier> = { ctrl: "Control", control: "Control", alt: "Alt", option: "Alt", shift: "Shift", meta: "Meta", cmd: "Meta", command: "Meta" };
  const mods = parts.map((p) => {
    const m = alias[p.toLowerCase()];
    if (!m) throw new Error(`Unknown modifier ${JSON.stringify(p)} in ${JSON.stringify(chord)}.`);
    return m;
  });
  const named: Record<string, string> = { esc: "Escape", return: "Enter", space: " ", del: "Delete", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight" };
  return { key: named[key.toLowerCase()] ?? key, mods };
}

function activeTarget(ref: unknown): Element {
  if (ref) return resolveRef(ref);
  let el: Element | null = document.activeElement;
  // Descend through shadow roots and same-origin iframes to the element that really has focus.
  for (;;) {
    if (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    else if (el && /^i?frame$/i.test(el.tagName) && frameDoc(el)?.activeElement) el = frameDoc(el)!.activeElement;
    else break;
  }
  return el ?? document.body;
}

export function pressKey(args: { key?: string; ref?: unknown }): Promise<string> {
  const target = activeTarget(args.ref);
  const { key, mods } = parseChord(String(args.key ?? ""));
  return withDiff(() => {
    if (args.ref && isA(target, "HTMLElement")) target.focus({ preventScroll: true });
    pressOne(target, key, mods);
    return `Pressed ${args.key} on ${describe(target)}.`;
  });
}

export function typeText(args: { ref?: unknown; text?: string; submit?: boolean }): Promise<string> {
  const el = resolveRef(args.ref);
  if (!isEditable(el)) throw new Error(`${describe(el)} is not a text field.`);
  return withDiff(async () => {
    (el as HTMLElement).focus({ preventScroll: true });
    for (const ch of String(args.text ?? "")) {
      pressOne(el, ch === "\n" ? "Enter" : ch, []);
      await new Promise((r) => setTimeout(r, 10));
    }
    fireChange(el);
    if (args.submit) pressOne(el, "Enter", []);
    return `Typed ${JSON.stringify(args.text)} into ${describe(el)}${args.submit ? " and pressed Enter" : ""}.`;
  });
}

// ------------------------------------------------------------------ scrolling

function isScrollable(el: Element): boolean {
  if (el.scrollHeight <= el.clientHeight + 10) return false;
  const d = el.ownerDocument;
  if (el === (d.scrollingElement ?? d.documentElement)) return true;
  const oy = winOf(el).getComputedStyle(el).overflowY;
  return oy === "auto" || oy === "scroll";
}

/** The largest scrollable element in `root` (app shells often scroll an inner container). */
function largestScrollable(root: Document | Element): Element | null {
  let best: Element | null = null;
  let bestArea = 0;
  for (const el of root.querySelectorAll("*")) {
    if (!isScrollable(el)) continue;
    const area = el.clientWidth * el.clientHeight;
    if (area > bestArea) {
      best = el;
      bestArea = area;
    }
  }
  return best;
}

/** What scrolling a document means: the document itself, else its main inner scroller. */
function mainScroller(d: Document = document): Element {
  const docEl = d.scrollingElement ?? d.documentElement;
  if (isScrollable(docEl)) return docEl;
  return largestScrollable(d) ?? docEl;
}

/**
 * What scrolling inside `el` means: a frame's own document if it scrolls, else for other elements
 * the element or its largest scrollable child; failing those, the nearest scrollable ancestor.
 */
function scrollerWithin(el: Element): Element | null {
  if (/^i?frame$/i.test(el.tagName)) {
    const fd = frameDoc(el);
    if (!fd) throw new Error(`${describe(el)} is cross-origin; its content can't be scrolled from here.`);
    const inside = mainScroller(fd);
    if (isScrollable(inside)) return inside;
    // A frame sized to its content scrolls with its container, not by itself (zhipin's resume panel).
  } else {
    if (isScrollable(el)) return el;
    const inner = largestScrollable(el);
    if (inner) return inner;
  }
  for (let a = el.parentElement; a; a = a.parentElement) if (isScrollable(a)) return a;
  return null;
}

/** Like a real mouse wheel: the event goes to the element under the pointer first. */
function sendWheel(target: Element, deltaY: number): boolean {
  let el = target;
  let r = target.getBoundingClientRect();
  if (/^i?frame$/i.test(target.tagName)) {
    const fd = frameDoc(target);
    const w = fd?.defaultView;
    if (fd && w) {
      el = fd.elementFromPoint(w.innerWidth / 2, w.innerHeight / 2) ?? fd.body ?? fd.documentElement;
      r = el.getBoundingClientRect();
    }
  }
  const WheelCtor = (winOf(el) as unknown as typeof globalThis).WheelEvent;
  const ev = new WheelCtor("wheel", {
    bubbles: true, cancelable: true, composed: true, deltaMode: 0, deltaY,
    clientX: r.left + r.width / 2, clientY: r.top + Math.min(r.height / 2, 200),
  });
  el.dispatchEvent(ev);
  return ev.defaultPrevented;
}

export function scroll(args: { ref?: unknown; direction?: "up" | "down"; pages?: number }): Promise<string> {
  const sign = args.direction === "up" ? -1 : 1;
  const pages = args.pages ?? 1;
  if (args.ref && !args.direction) {
    const el = resolveRef(args.ref);
    return withDiff(() => {
      el.scrollIntoView({ block: "center", behavior: "instant" as ScrollBehavior });
      return `Scrolled ${describe(el)} into view.`;
    });
  }
  const target = args.ref ? resolveRef(args.ref) : null;
  const scroller = target ? scrollerWithin(target) : mainScroller();
  return withDiff(() => {
    const where = target ? ` inside ${describe(target)}` : "";
    const dy = sign * pages * (scroller?.clientHeight || (target ? winOf(target).innerHeight : innerHeight)) * 0.85;
    // Canvas viewers and virtual lists often scroll themselves on wheel and cancel the default.
    if (target && sendWheel(target, dy)) {
      return `Sent a wheel event${where}; the page handled it itself (it cancelled the default scroll).`;
    }
    if (!scroller) return `Nothing scrollable${where}; a wheel event was sent but the page didn't handle it.`;
    const before = scroller.scrollTop;
    scroller.scrollBy({ top: dy, behavior: "instant" as ScrollBehavior });
    const max = Math.round(scroller.scrollHeight - scroller.clientHeight);
    if (scroller.scrollTop === before && target) {
      return `Nothing moved${where}: already at the ${sign > 0 ? "bottom" : "top"} (${Math.round(before)} of ${max}px).`;
    }
    return `Scrolled ${args.direction ?? "down"}${where}; position ${Math.round(scroller.scrollTop)} of ${max}px.`;
  });
}
