/**
 * Canvas 2D-based chroma key (green screen) removal.
 * Processes video frames and outputs to a canvas with transparent pixels
 * where the key color was detected.
 *
 * Matches FFmpeg's chromakey filter behavior by computing chroma distance
 * directly in RGB space (avoiding YUV→RGB→YUV round-trip errors).
 *
 * FFmpeg's chromakey computes: dist = sqrt(dU² + dV²) where:
 *   dU = U_pixel - U_key = (-0.168736*(Rp-Rk) - 0.331264*(Gp-Gk) + 0.5*(Bp-Bk))
 *   dV = V_pixel - V_key = (0.5*(Rp-Rk) - 0.418688*(Gp-Gk) - 0.081312*(Bp-Bk))
 *
 * Since these are differences of linear functions, we compute them directly from
 * RGB deltas, avoiding the lossy intermediate conversion.
 */

export interface ChromaKeyOptions {
  color: string; // hex color e.g. "#00ff00"
  similarity: number; // 0.0-1.0, how close a color must be to be keyed out
  blend: number; // 0.0-1.0, edge softness
}

export function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  return [
    parseInt(h.substring(0, 2), 16),
    parseInt(h.substring(2, 4), 16),
    parseInt(h.substring(4, 6), 16),
  ];
}

// BT.601 chroma difference coefficients (matches FFmpeg's RGB_TO_U/V_CCIR).
const UR = -0.168736, UG = -0.331264, UB = 0.5;
const VR = 0.5, VG = -0.418688, VB = -0.081312;

/** Chroma distance in YUV space, computed directly from RGB deltas. */
export function chromaDistance(
  r: number, g: number, b: number,
  keyR: number, keyG: number, keyB: number,
): number {
  const dr = r - keyR, dg = g - keyG, db = b - keyB;
  const du = UR * dr + UG * dg + UB * db;
  const dv = VR * dr + VG * dg + VB * db;
  return Math.sqrt(du * du + dv * dv);
}

/**
 * Decide a pixel's new alpha given its chroma distance from the key.
 * Returns 0 to fully erase, 1..254 to soften an edge, or null when the
 * pixel falls outside the key/blend bands (alpha unchanged).
 */
export function chromaAlpha(
  dist: number,
  similarity: number,
  blend: number,
): number | null {
  const maxDist = similarity * 255;
  const blendRange = blend * 255;
  if (dist < maxDist) return 0;
  if (blendRange > 0 && dist < maxDist + blendRange) {
    return Math.round(Math.min(255, ((dist - maxDist) / blendRange) * 255));
  }
  return null;
}

/**
 * Creates a chroma key processor that draws processed frames
 * from a video element onto a canvas with the key color removed.
 */
export function createChromaKeyProcessor(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  options: ChromaKeyOptions,
) {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Could not get 2D context");

  let animFrameId = 0;
  let running = false;
  let currentOptions = { ...options };

  let keyR = 0, keyG = 0, keyB = 0;

  function updateKeyColor() {
    [keyR, keyG, keyB] = hexToRgb(currentOptions.color);
  }
  updateKeyColor();

  function updateOptions(newOptions: Partial<ChromaKeyOptions>) {
    Object.assign(currentOptions, newOptions);
    if (newOptions.color !== undefined) updateKeyColor();
  }

  function processFrame() {
    if (!running) return;

    if (video.readyState >= 2 && video.videoWidth > 0) {
      const scale = Math.min(1, 640 / video.videoWidth);
      const w = Math.round(video.videoWidth * scale);
      const h = Math.round(video.videoHeight * scale);

      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }

      ctx.drawImage(video, 0, 0, w, h);
      const imageData = ctx.getImageData(0, 0, w, h);
      const data = imageData.data;

      const { similarity, blend } = currentOptions;
      for (let i = 0; i < data.length; i += 4) {
        const dist = chromaDistance(data[i], data[i + 1], data[i + 2], keyR, keyG, keyB);
        const alpha = chromaAlpha(dist, similarity, blend);
        if (alpha !== null) data[i + 3] = alpha;
      }

      ctx.putImageData(imageData, 0, 0);
    }

    animFrameId = requestAnimationFrame(processFrame);
  }

  return {
    start() {
      if (running) return;
      running = true;
      processFrame();
    },
    stop() {
      running = false;
      if (animFrameId) {
        cancelAnimationFrame(animFrameId);
        animFrameId = 0;
      }
    },
    updateOptions,
    get isRunning() {
      return running;
    },
  };
}
