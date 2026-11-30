// capture_canvas: copies a <canvas>'s pixels as an image. Opt-in on the server
// (USERSCRIPT_MCP_ALLOW_CANVAS_CAPTURE=1), because reading pixels from a canvas a site draws to
// block scraping is the kind of thing its own scripts may watch for.
//
// The built-ins are captured when the script starts (document-start, before page scripts run),
// so a page that later wraps toDataURL/drawImage neither sees nor alters these calls.

import type { ToolOutput } from "../../shared/protocol.js";
import { frameDoc } from "./dom.js";
import { describe, resolveRef } from "./refs.js";

const canvasProto = HTMLCanvasElement.prototype;
const toDataURL = canvasProto.toDataURL;
const getContext = canvasProto.getContext;
const widthDesc = Object.getOwnPropertyDescriptor(canvasProto, "width")!;
const heightDesc = Object.getOwnPropertyDescriptor(canvasProto, "height")!;
const createElement = Document.prototype.createElement;
const drawImage = CanvasRenderingContext2D.prototype.drawImage as (
  this: CanvasRenderingContext2D, image: CanvasImageSource, dx: number, dy: number, dw: number, dh: number,
) => void;
const querySelectorAll = Element.prototype.querySelectorAll;
const docQuerySelectorAll = Document.prototype.querySelectorAll;

const getW = (c: HTMLCanvasElement): number => widthDesc.get!.call(c) as number;
const getH = (c: HTMLCanvasElement): number => heightDesc.get!.call(c) as number;

/** Responses must stay well under the bridge's 5 MB body limit. */
const MAX_DATA_URL = 3_500_000;

/** The canvas itself, or the largest canvas inside an element or same-origin frame. */
function pickCanvas(el: Element): HTMLCanvasElement {
  if (el.tagName === "CANVAS") return el as HTMLCanvasElement;
  const doc = /^i?frame$/i.test(el.tagName) ? frameDoc(el) : null;
  const list = [
    ...(doc ? docQuerySelectorAll.call(doc, "canvas") : querySelectorAll.call(el, "canvas")),
  ] as HTMLCanvasElement[];
  if (!list.length) throw new Error(`${describe(el)} is not a canvas and contains no canvas.`);
  return list.reduce((a, b) => (getW(b) * getH(b) > getW(a) * getH(a) ? b : a));
}

export function captureCanvas(args: { ref?: unknown; maxWidth?: number; maxHeight?: number }): ToolOutput {
  const src = pickCanvas(resolveRef(args.ref));
  const w = getW(src);
  const h = getH(src);
  if (!w || !h) throw new Error(`${describe(src)} has no pixels yet (${w}x${h}); the page may still be drawing it. Wait and retry.`);
  const scale = Math.min(1, (args.maxWidth ?? 1600) / w, (args.maxHeight ?? 4000) / h);

  let target = src;
  if (scale < 1) {
    // Draw into our own detached canvas; nothing is added to the page.
    target = createElement.call(document, "canvas") as HTMLCanvasElement;
    widthDesc.set!.call(target, Math.round(w * scale));
    heightDesc.set!.call(target, Math.round(h * scale));
    const ctx = getContext.call(target, "2d") as CanvasRenderingContext2D;
    drawImage.call(ctx, src, 0, 0, getW(target), getH(target));
  }

  let url: string;
  try {
    url = toDataURL.call(target, "image/png");
    if (url.length > MAX_DATA_URL) url = toDataURL.call(target, "image/jpeg", 0.85);
  } catch (e) {
    if (e instanceof Error && e.name === "SecurityError") {
      throw new Error(`${describe(src)} holds cross-origin content; the browser doesn't allow reading its pixels.`);
    }
    throw e;
  }
  if (url.length > MAX_DATA_URL) throw new Error("The image is too large to send; pass a smaller maxWidth/maxHeight.");

  const [, mimeType, data] = url.match(/^data:([^;]+);base64,(.*)$/) ?? [];
  if (!data) throw new Error("The canvas returned no image data.");
  const kb = Math.round((data.length * 3) / 4 / 1024);
  return {
    text:
      `Captured ${describe(src)} (${w}x${h})` +
      (scale < 1 ? `, scaled to ${getW(target)}x${getH(target)}` : "") +
      ` as ${mimeType}, ${kb} KB. A WebGL canvas may come out blank.`,
    image: { data, mimeType },
  };
}
