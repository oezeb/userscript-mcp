// Minimal typings for the userscript-manager APIs we use (Tampermonkey / Violentmonkey).

interface GMXhrResponse {
  status: number;
  responseText: string;
}

interface GMXhrDetails {
  method: "GET" | "POST";
  url: string;
  headers?: Record<string, string>;
  data?: string;
  timeout?: number;
  onload?: (r: GMXhrResponse) => void;
  onerror?: (e: unknown) => void;
  ontimeout?: () => void;
  onabort?: () => void;
}

declare function GM_xmlhttpRequest(details: GMXhrDetails): { abort(): void };
declare function GM_getValue<T>(key: string, defaultValue?: T): T;
declare function GM_setValue(key: string, value: unknown): void;
declare function GM_registerMenuCommand(name: string, fn: () => void): void;
/** Tampermonkey only; check with `typeof GM_getTab === "function"`. */
declare function GM_getTab(cb: (tab: Record<string, unknown>) => void): void;
declare function GM_saveTab(tab: Record<string, unknown>): void;
declare const unsafeWindow: Window & typeof globalThis;
/** Firefox content-script API for exposing functions to the page. */
declare const exportFunction:
  | undefined
  | ((fn: Function, target: object, options?: { defineAs?: string }) => Function);
