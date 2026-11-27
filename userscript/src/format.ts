// Formats console arguments for the log WITHOUT running any page code.
//
// Pages (and anti-debugging scripts) log objects with getters, custom toString/toJSON,
// or huge payloads, and watch for those being touched or for logging becoming slow:
// that is how they tell DevTools is open. So this formatter:
//   - never calls getters, toString, toJSON, or Symbol.toStringTag;
//   - only reads own *data* properties through property descriptors;
//   - does a bounded amount of work regardless of the value's size.
// Built-ins are captured at load (document-start), before page scripts can patch them.

const getDesc = Object.getOwnPropertyDescriptor;
const keysOf = Object.keys;
const isArray = Array.isArray;
const tagNameGet = getDesc(Element.prototype, "tagName")?.get;
const getAttr = Element.prototype.getAttribute;
const dateIso = Date.prototype.toISOString;

const MAX_DEPTH = 2;
const MAX_ITEMS = 10;
const MAX_NESTED_STRING = 200;
export const MAX_ENTRY_LENGTH = 2000;

function ownValue(obj: object, key: PropertyKey): { ok: true; value: unknown } | { ok: false } {
  const d = getDesc(obj, key);
  return d && "value" in d ? { ok: true, value: d.value } : { ok: false };
}

function quote(s: string): string {
  return JSON.stringify(s.length > MAX_NESTED_STRING ? s.slice(0, MAX_NESTED_STRING) + "…" : s);
}

function formatValue(v: unknown, depth: number): string {
  switch (typeof v) {
    case "string":
      return depth === 0 ? v.slice(0, MAX_ENTRY_LENGTH) : quote(v);
    case "number":
    case "boolean":
    case "bigint":
    case "undefined":
      return String(v); // primitives: no user code involved
    case "symbol":
      return "Symbol";
    case "function":
      return "ƒ"; // reading name/toString could hit a trap
  }
  if (v === null) return "null";
  const obj = v as object;

  try {
    if (obj instanceof Element && tagNameGet) {
      const tag = String(tagNameGet.call(obj)).toLowerCase();
      const id = getAttr.call(obj, "id");
      return `<${tag}${id ? `#${id}` : ""}>`;
    }
    if (obj instanceof Date) {
      try {
        return dateIso.call(obj);
      } catch {
        return "Invalid Date";
      }
    }
    if (obj instanceof Error) {
      const msg = ownValue(obj, "message");
      return `Error: ${msg.ok && typeof msg.value === "string" ? msg.value.slice(0, MAX_NESTED_STRING) : ""}`;
    }
    if (isArray(obj)) {
      const len = ownValue(obj, "length");
      const n = len.ok && typeof len.value === "number" ? len.value : 0;
      if (depth >= MAX_DEPTH) return `Array(${n})`;
      const items: string[] = [];
      for (let i = 0; i < Math.min(n, MAX_ITEMS); i++) {
        const item = ownValue(obj, i);
        items.push(item.ok ? formatValue(item.value, depth + 1) : "?");
      }
      return `[${items.join(", ")}${n > MAX_ITEMS ? `, …${n - MAX_ITEMS} more` : ""}]`;
    }
    if (obj instanceof Map) return "Map";
    if (obj instanceof Set) return "Set";
    if (depth >= MAX_DEPTH) return "{…}";

    const keys = keysOf(obj);
    const parts: string[] = [];
    for (const k of keys.slice(0, MAX_ITEMS)) {
      const val = ownValue(obj, k);
      parts.push(`${k}: ${val.ok ? formatValue(val.value, depth + 1) : "(getter)"}`);
    }
    return `{${parts.join(", ")}${keys.length > MAX_ITEMS ? `, …${keys.length - MAX_ITEMS} more` : ""}}`;
  } catch {
    return "(unreadable)"; // e.g. a Proxy whose traps throw
  }
}

export function formatArgs(args: unknown[]): string {
  const out: string[] = [];
  let len = 0;
  for (const a of args) {
    if (len >= MAX_ENTRY_LENGTH) break;
    const s = formatValue(a, 0);
    out.push(s);
    len += s.length + 1;
  }
  return out.join(" ").slice(0, MAX_ENTRY_LENGTH);
}

export function formatValueSafe(v: unknown): string {
  return formatValue(v, 0);
}
