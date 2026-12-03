/**
 * Seam detectors shared by paint.ts (in the paint loop and at assembly) and seamaudit.ts (on assembled tiles).
 * Geometry: 1024 px windows, 128 px overlap; a window's continued edge strips end on the lines 128 px inside its edges.
 */
import sharp from "sharp";

const WIN = 1024, OVERLAP = 128;

/** Per side (left, right, top, bottom): (t, k) -> pixel index, t along the edge, k across it (0 at the edge). */
export const bandSides = (W = WIN): Array<(t: number, k: number) => number> => [
  (t, k) => t * W + k, (t, k) => t * W + (W - 1 - k), (t, k) => k * W + t, (t, k) => (W - 1 - k) * W + t,
];

/**
 * Tone step across each band line (the line OVERLAP px inside each edge), per side, channel and position along it:
 * blurred colour just inside minus just outside, counted only on one even surface (both sides smooth, a step a tint
 * can make), as a running median over ±64 px (≥ 32 such rows, else 0) smoothed over ±16 px. A house or road crossing
 * the line doesn't count; a straight tone step 128+ px long is never real content on a rotated map.
 */
export async function bandSteps(px: Buffer): Promise<Float32Array[][]> {
  const L = await sharp(px, { raw: { width: WIN, height: WIN, channels: 3 } }).blur(4).raw().toBuffer();
  const R = 64, A = 4, B = 20;
  return bandSides().map((at) => {
    const step = [0, 1, 2].map(() => new Float32Array(WIN)), ok = new Uint8Array(WIN);
    for (let t = 0; t < WIN; t++) {
      let rough = 0;
      for (let c = 0; c < 3; c++) {
        let inner = 0, outer = 0, ii = 0, oo = 0;
        for (let k = A; k < B; k++) {
          const vi = L[at(t, OVERLAP + k) * 3 + c], vo = L[at(t, OVERLAP - 1 - k) * 3 + c];
          inner += vi; outer += vo; ii += vi * vi; oo += vo * vo;
        }
        const n = B - A, mi = inner / n, mo = outer / n;
        rough += Math.sqrt(Math.max(0, ii / n - mi * mi)) + Math.sqrt(Math.max(0, oo / n - mo * mo));
        step[c][t] = mi - mo;
      }
      ok[t] = rough < 15 && Math.hypot(step[0][t], step[1][t], step[2][t]) < 45 ? 1 : 0;
    }
    const d = [0, 1, 2].map(() => new Float32Array(WIN));
    for (let t = 0; t < WIN; t++) {
      const rows: number[] = [];
      for (let u = Math.max(0, t - R); u < Math.min(WIN, t + R + 1); u++) if (ok[u]) rows.push(u);
      if (rows.length < 32) continue; // too little even surface along this stretch
      for (let c = 0; c < 3; c++) { const v = rows.map((u) => step[c][u]).sort((x, y) => x - y); d[c][t] = v[v.length >> 1]; }
    }
    return d.map((m) => {
      const o = new Float32Array(WIN);
      for (let t = 0; t < WIN; t++) { let s = 0, n = 0; for (let u = Math.max(0, t - 16); u < Math.min(WIN, t + 17); u++) { s += m[u]; n++; } o[t] = s / n; }
      return o;
    });
  });
}

/**
 * The same test on each overlap band (128 px) at 16 px cells: a painted neighbour's invented edge, copied in for seam
 * continuation, survives in the band even after the neighbour is repainted (Kraków, Dec 2026: strips of town along
 * window edges). Returns the worst band's share; good windows stay ≤ 8 %, copied strips reach 10–22 %.
 */
export async function bandInvented(out: string | Buffer, render: string | Buffer) {
  const N = 1024, C = 16, G = N / C, B = OVERLAP / C;
  const open = (r: number, g: number, b: number) => {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), sat = mx ? (mx - mn) / mx : 0;
    if (sat < 0.22) return false;
    return (b > r && b > g * 0.95) || (g >= r * 0.9 && g > b * 1.15);
  };
  const built = (r: number, g: number, b: number) => {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), sat = mx ? (mx - mn) / mx : 0, v = mx / 255, d = mx - mn;
    const h = d ? 60 * (mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4) : 0;
    return (sat < 0.18 && v > 0.3 && v < 0.93) || ((h <= 18 || h >= 345) && sat > 0.45 && v > 0.35 && v < 0.88);
  };
  const cellsOf = async (f: string | Buffer, test: (r: number, g: number, b: number) => boolean) => {
    const d = await sharp(f).removeAlpha().resize(N, N, { fit: "fill" }).raw().toBuffer(), c = new Float32Array(G * G);
    for (let q = 0; q < N * N; q++) if (test(d[q * 3], d[q * 3 + 1], d[q * 3 + 2])) c[Math.floor(Math.floor(q / N) / C) * G + Math.floor((q % N) / C)]++;
    for (let k = 0; k < c.length; k++) c[k] /= C * C;
    return c;
  };
  const [p, r] = [await cellsOf(out, built), await cellsOf(render, open)];
  const side = [0, 0, 0, 0];
  for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) {
    const c = y * G + x;
    if (!(r[c] >= 0.7 && p[c] >= 0.5)) continue;
    if (x < B) side[0]++; if (x >= G - B) side[1]++; if (y < B) side[2]++; if (y >= G - B) side[3]++;
  }
  return Math.max(...side) / (B * G);
}
export const MAX_BAND_INVENTED = 0.09;
