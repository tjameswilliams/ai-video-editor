import { useStore } from "../store";
import { parseResolution } from "./projectPresets";

/**
 * "Save frame": write the frame at the playhead to ~/Downloads as a JPEG.
 *
 * The preview stage normally fills the whole preview pane, whatever its
 * aspect, so before capturing we briefly size it to the project's aspect
 * ratio (the layout is all percentages, so it re-flows to match the export)
 * and hide editor-only chrome (selection outlines, resize handles, hotspots).
 *
 * - Desktop app: the main process captures that region of the window, so the
 *   JPEG is exactly what the preview shows, overlays and effects included.
 * - Plain browser (dev): there is no page-capture API, so we composite the
 *   video and canvas layers ourselves and trigger a normal download. HTML
 *   overlays (text, infographics) are not included in that path.
 */

export type SaveFrameResult =
  | { mode: "desktop"; path: string }
  | { mode: "browser"; fileName: string };

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const pad = (n: number) => String(n).padStart(2, "0");

export function frameFileName(projectName: string | undefined, time: number, fps: number): string {
  const base = (projectName || "frame").trim().replace(/[^\w.-]+/g, "_").slice(0, 60) || "frame";
  const t = Math.max(0, time);
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  const f = Math.floor((t - Math.floor(t)) * fps);
  return `${base}-${pad(m)}m${pad(s)}s${pad(f)}f`;
}

export async function saveCurrentFrame(): Promise<SaveFrameResult> {
  const stage = document.querySelector<HTMLElement>("[data-preview-stage]");
  const pane = stage?.parentElement;
  if (!stage || !pane) throw new Error("Nothing in the preview to save");

  const store = useStore.getState();
  if (store.isPlaying) store.setIsPlaying(false);
  const { width: outW, height: outH } = parseResolution(store.project?.resolution || "1920x1080");

  // Fit the stage to the project aspect inside the pane.
  const paneW = pane.clientWidth;
  const paneH = pane.clientHeight;
  const aspect = outW / outH;
  let w = paneW;
  let h = w / aspect;
  if (h > paneH) {
    h = paneH;
    w = h * aspect;
  }
  const prev = { width: stage.style.width, height: stage.style.height };
  stage.style.width = `${w}px`;
  stage.style.height = `${h}px`;
  stage.classList.add("frame-capture");

  try {
    // Let the resize observer re-layout overlays, the paused videos settle on
    // the playhead, and the compositor paint the new layout.
    await nextFrame();
    await sleep(150);
    await nextFrame();
    await nextFrame();

    const { project, currentTime } = useStore.getState();
    const fileName = frameFileName(project?.name, currentTime, project?.frameRate || 30);
    const rect = stage.getBoundingClientRect();

    const capture = window.electronAPI?.saveFrameCapture;
    if (capture) {
      const path = await capture({
        rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
        width: outW,
        height: outH,
        fileName,
      });
      return { mode: "desktop", path };
    }

    const blob = await compositeMediaLayers(stage, outW, outH);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${fileName}.jpg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return { mode: "browser", fileName: `${fileName}.jpg` };
  } finally {
    stage.style.width = prev.width;
    stage.style.height = prev.height;
    stage.classList.remove("frame-capture");
  }
}

/** z-index of the stage child (track layer) that holds `el`, for back-to-front ordering. */
function layerZ(stage: HTMLElement, el: Element): number {
  let node: Element | null = el;
  while (node && node.parentElement !== stage) node = node.parentElement;
  if (!node) return 0;
  const z = parseInt(getComputedStyle(node).zIndex, 10);
  return Number.isFinite(z) ? z : 0;
}

/**
 * Browser-only fallback: draw every visible <video>/<canvas> in the stage onto
 * an output-sized canvas, honoring layer order, CSS transforms (zoom, flips,
 * rotation), object-fit, filters, and the clip wrapper's overflow clipping.
 */
async function compositeMediaLayers(stage: HTMLElement, outW: number, outH: number): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas not available");
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, outW, outH);

  const stageRect = stage.getBoundingClientRect();
  const scale = outW / stageRect.width;
  const base = new DOMMatrix().scale(scale, scale).translate(-stageRect.left, -stageRect.top);

  const els = Array.from(stage.querySelectorAll<HTMLVideoElement | HTMLCanvasElement>("video, canvas"))
    .map((el, i) => ({ el, i, z: layerZ(stage, el) }))
    .sort((a, b) => a.z - b.z || a.i - b.i)
    .map((x) => x.el);

  for (const el of els) {
    const cs = getComputedStyle(el);
    const opacity = Number(cs.opacity);
    if (cs.display === "none" || cs.visibility === "hidden" || opacity === 0) continue;

    let sw: number;
    let sh: number;
    if (el instanceof HTMLVideoElement) {
      if (el.readyState < 2) continue;
      sw = el.videoWidth;
      sh = el.videoHeight;
    } else {
      sw = el.width;
      sh = el.height;
    }
    if (!sw || !sh) continue;

    ctx.save();
    ctx.globalAlpha = opacity;
    ctx.filter = cs.filter && cs.filter !== "none" ? cs.filter : "none";

    // Clip to the wrapper (clip layers use overflow: hidden for zoom/crop).
    const parent = el.parentElement;
    if (parent) {
      const pr = parent.getBoundingClientRect();
      ctx.setTransform(base);
      ctx.beginPath();
      ctx.rect(pr.left, pr.top, pr.width, pr.height);
      ctx.clip();
    }

    // Untransformed layout box in client coordinates.
    let bx: number;
    let by: number;
    const bw = el.offsetWidth || el.getBoundingClientRect().width;
    const bh = el.offsetHeight || el.getBoundingClientRect().height;
    const hasTransform = cs.transform && cs.transform !== "none";
    const op = el.offsetParent as HTMLElement | null;
    if (hasTransform && op) {
      const or = op.getBoundingClientRect();
      bx = or.left + op.clientLeft + el.offsetLeft;
      by = or.top + op.clientTop + el.offsetTop;
    } else {
      const r = el.getBoundingClientRect();
      bx = r.left;
      by = r.top;
    }

    let m = base.translate(bx, by);
    if (hasTransform) {
      const [ox, oy] = cs.transformOrigin.split(" ").map((v) => parseFloat(v) || 0);
      m = m.translate(ox, oy).multiply(new DOMMatrix(cs.transform)).translate(-ox, -oy);
    }
    ctx.setTransform(m);

    // object-fit inside the layout box.
    let dx = 0, dy = 0, dw = bw, dh = bh;
    if (cs.objectFit === "contain" || cs.objectFit === "cover") {
      const s = cs.objectFit === "contain" ? Math.min(bw / sw, bh / sh) : Math.max(bw / sw, bh / sh);
      dw = sw * s;
      dh = sh * s;
      dx = (bw - dw) / 2;
      dy = (bh - dh) / 2;
    }
    try {
      ctx.drawImage(el, dx, dy, dw, dh);
    } catch {
      // Unreadable source (e.g. not decoded yet); skip this layer.
    }
    ctx.restore();
  }

  return new Promise<Blob>((resolve, reject) => {
    try {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Could not encode JPEG"))), "image/jpeg", 0.92);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}
