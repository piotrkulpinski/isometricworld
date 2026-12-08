/**
 * Seam audit of an area's assembled art tiles (what export publishes), window by window:
 *   - strip: a neighbour's invented strip left in a band (built-up paint over open land in the render, bandInvented)
 *   - step:  a straight tone step along a band line on an even surface (tint patches on fields and lawns, water seams):
 *            the longest run with a step of STEP or more, its largest step and the surface it is on
 * Writes data/derived/<area>/audit/seams.json and prints the flagged windows, worst first.
 *
 *   REGION=krakow npm -w pipeline exec tsx src/seamaudit.ts krakow-mid-4 [--dir <tiles dir>] [--near lat,lon --radius 3]
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import sharp, { type OverlayOptions } from "sharp";
import { openArea } from "./areas.ts";
import { auditContext, crop, hsv } from "./paintaudit.ts";
import { DERIVED } from "./paths.ts";
import { bandInvented, bandSides, bandSteps, MAX_BAND_INVENTED } from "./seams.ts";
import { groundPixel } from "./heights.ts";

const WIN = 1024, STRIDE = 896, OVERLAP = 128, T = 1024;
/** A step of this size (RGB distance) on an even surface shows as an edge on the map. */
const STEP = 6;
/** Flagged when the step runs at least this long along one band line (px). */
const MIN_RUN = 128;

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: { dir: { type: "string" }, near: { type: "string" }, radius: { type: "string", default: "3" } },
});
const area = positionals[0];
if (!area) throw new Error("usage: seamaudit.ts <area> [--dir <tiles>] [--near lat,lon --radius n]");
openArea(area);
const base = join(DERIVED, area), dir = args.dir ?? join(base, "paint");
const ctx = await auditContext(area);

let wins = readdirSync(join(base, "windows")).filter((f) => f.endsWith(".png")).map((f) => f.slice(0, -4).split("_").map(Number) as [number, number]);
if (args.near) {
  const [lat, lon] = args.near.split(",").map(Number), [x, y] = await groundPixel(join(base, "height"), lat, lon);
  const ci = Math.floor(x / STRIDE), cj = Math.floor(y / STRIDE), r = Number(args.radius);
  wins = wins.filter(([i, j]) => Math.abs(i - ci) <= r && Math.abs(j - cj) <= r);
}

/** The assembled map over window (i,j), from the tiles in dir; null where a tile is missing. */
async function assembled(i: number, j: number): Promise<Buffer | null> {
  const X = i * STRIDE, Y = j * STRIDE, parts: OverlayOptions[] = [];
  for (let ty = Math.floor(Y / T); ty <= Math.floor((Y + WIN - 1) / T); ty++)
    for (let tx = Math.floor(X / T); tx <= Math.floor((X + WIN - 1) / T); tx++) {
      const f = join(dir, `${tx}_${ty}.png`);
      if (!existsSync(f)) return null;
      const l = Math.max(0, X - tx * T), t = Math.max(0, Y - ty * T), r = Math.min(T, X + WIN - tx * T), b = Math.min(T, Y + WIN - ty * T);
      parts.push({ input: await sharp(f).removeAlpha().extract({ left: l, top: t, width: r - l, height: b - t }).toBuffer(), left: tx * T + l - X, top: ty * T + t - Y });
    }
  return sharp({ create: { width: WIN, height: WIN, channels: 3, background: "#000" } }).composite(parts).removeAlpha().raw().toBuffer();
}

const surface = (r: number, g: number, b: number) => {
  const [h, s] = hsv(r, g, b);
  return h >= 180 && h <= 235 && s > 0.2 ? "water" : h >= 15 && h <= 62 && s > 0.15 ? "field" : h > 62 && h <= 150 && s > 0.15 ? "grass" : "other";
};
const SIDE = ["left", "right", "top", "bottom"];
type Hit = { window: string; strip: number; step: { side: string; run: number; max: number; surface: string } | null };
const hits: Hit[] = [];
let n = 0;
for (const [i, j] of wins) {
  const px = await assembled(i, j);
  if (!px) continue;
  n++;
  const raw = { raw: { width: WIN, height: WIN, channels: 3 as const } };
  const strip = await bandInvented(await sharp(px, raw).png().toBuffer(), await sharp((await crop(ctx, "render", i * STRIDE, j * STRIDE)) as Buffer, raw).png().toBuffer());
  let step: Hit["step"] = null;
  const steps = await bandSteps(px), sides = bandSides();
  for (let s = 0; s < 4; s++) {
    let run = 0, best = 0, max = 0, at = 0;
    for (let t = 0; t < WIN; t++) {
      const d = Math.hypot(steps[s][0][t], steps[s][1][t], steps[s][2][t]);
      if (d >= STEP) { run++; max = Math.max(max, d); if (run > best) { best = run; at = t - (run >> 1); } } else run = 0;
    }
    if (best >= MIN_RUN && (!step || max > step.max)) {
      const p = sides[s](at, OVERLAP + 8) * 3;
      step = { side: SIDE[s], run: best, max: Math.round(max * 10) / 10, surface: surface(px[p], px[p + 1], px[p + 2]) };
    }
  }
  if (strip > MAX_BAND_INVENTED || step) hits.push({ window: `${i}_${j}`, strip: Math.round(strip * 1000) / 1000, step });
}
hits.sort((a, b) => (b.strip > MAX_BAND_INVENTED ? 1 : 0) - (a.strip > MAX_BAND_INVENTED ? 1 : 0) || (b.step?.max ?? 0) - (a.step?.max ?? 0));
mkdirSync(join(base, "audit"), { recursive: true });
writeFileSync(join(base, "audit", "seams.json"), JSON.stringify({ dir, windows: n, hits }, null, 1));
const strips = hits.filter((h) => h.strip > MAX_BAND_INVENTED), steps = hits.filter((h) => h.step);
const by = (k: string) => steps.filter((h) => h.step!.surface === k).length;
console.log(`${area}: ${n} windows, strips ${strips.length}, tone steps ${steps.length} (field ${by("field")}, water ${by("water")}, grass ${by("grass")}, other ${by("other")})`);
for (const h of hits.slice(0, 25))
  console.log(`  ${h.window}${h.strip > MAX_BAND_INVENTED ? ` strip ${(h.strip * 100).toFixed(0)} %` : ""}${h.step ? ` step ${h.step.max} on ${h.step.surface}, ${h.step.run} px along the ${h.step.side} band` : ""}`);
