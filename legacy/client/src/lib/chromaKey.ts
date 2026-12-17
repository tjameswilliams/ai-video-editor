/**
 * Chroma key (green screen) math shared by the preview shader
 * (lib/effects/registry.ts) and its tests. The live preview now runs this on
 * the GPU; these functions are the reference implementation.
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
