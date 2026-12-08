import { CAMERA, activeRegion, llhToPixel, useRegion } from "./camera.ts";
import { outlinePixels } from "./outline.ts";
import { regionModule } from "./paths.ts";
import { MODULES, REGIONS } from "./places.ts";
import type { Area } from "./region.ts";

export type { Area } from "./region.ts";

/**
 * Every region's areas by name, from regions/<id>/areas.ts (a region without the file has no areas yet). Area names
 * are unique across regions: CLIs take an area's name alone.
 */
export const AREAS: Record<string, Area> = {};
for (const { id } of MODULES) {
  const areas = (await regionModule<{ default: Record<string, Omit<Area, "region">> }>(id, "areas.ts"))?.default ?? {};
  for (const [name, a] of Object.entries(areas)) {
    if (AREAS[name]) throw new Error(`areas: ${name} is in ${AREAS[name].region} and ${id}`);
    AREAS[name] = { title: a.title, region: id, bbox: a.bbox, ...(a.mine ? { mine: a.mine } : {}) };
  }
}

// A region drawn on another's grid (places.ts gridOf), named by REGION=<id> or as a CLI argument (export -- krakow):
// its areas are the grid region's that match its `areas`, for this whole process (siblings, exports, archives)
const VIEW = process.env.REGION ?? process.argv.slice(2).find((a) => REGIONS[a]?.gridOf);
if (VIEW) {
  const r = REGIONS[VIEW];
  if (!r) throw new Error(`REGION=${VIEW}: unknown region`);
  if (r.gridOf) for (const [n, a] of Object.entries(AREAS)) if (a.region === r.gridOf && new RegExp(r.areas ?? "").test(n)) a.region = VIEW;
}

/** Look up an area and switch the camera to its region: call before any projection. */
export function openArea(name: string): Area {
  const area = AREAS[name];
  if (!area) throw new Error(`unknown area ${name}`);
  useRegion(area.region);
  return area;
}

/** Typical ground ellipsoid height of the active region (area outlines, first guess before the terrain). */
export const groundH = () => REGIONS[activeRegion()].groundH;

type Pt = [number, number];

/** Area outline in global art pixels (the bbox projected at ground level: a slanted quad). */
export function areaPolygon(bbox: [number, number, number, number]): Pt[] {
  const [s, w, n, e] = bbox;
  return [[s, w], [s, e], [n, e], [n, w]].map(([lat, lon]) => llhToPixel(lat, lon, groundH()));
}

export function inside([x, y]: Pt, poly: Pt[]) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

/** Whether render tile (tx, ty) touches the region's outline (its corners or centre inside; true without one). */
export function tileInShape(tx: number, ty: number, shape: Pt[][] | null) {
  const T = CAMERA.tile;
  return !shape || [[0, 0], [1, 0], [0, 1], [1, 1], [0.5, 0.5]].some(([a, b]) => shape.some((r) => inside([(tx + a) * T, (ty + b) * T], r)));
}

/** Render tiles whose centre lies inside the area outline (and that touch the region's outline, if it has one). */
export function areaTiles(bbox: [number, number, number, number]) {
  const poly = areaPolygon(bbox), shape = outlinePixels();
  const inShape = (tx: number, ty: number) => tileInShape(tx, ty, shape);
  const xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1]);
  const out: Array<[number, number]> = [];
  for (let ty = Math.floor(Math.min(...ys) / CAMERA.tile); ty <= Math.floor(Math.max(...ys) / CAMERA.tile); ty++)
    for (let tx = Math.floor(Math.min(...xs) / CAMERA.tile); tx <= Math.floor(Math.max(...xs) / CAMERA.tile); tx++)
      if (inside([(tx + 0.5) * CAMERA.tile, (ty + 0.5) * CAMERA.tile], poly) && inShape(tx, ty)) out.push([tx, ty]);
  return out;
}

/** Distance (art px) from a point inside an outline to its nearest edge; 0 outside. */
export function insideDistance([x, y]: Pt, poly: Pt[]) {
  if (!inside([x, y], poly)) return 0;
  let d = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ax, ay] = poly[j], [bx, by] = poly[i], dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    const t = L2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L2)) : 0; // repeated vertex: no 0/0
    d = Math.min(d, Math.hypot(x - ax - t * dx, y - ay - t * dy));
  }
  return d;
}
