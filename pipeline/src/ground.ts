/**
 * Build the ground an area stands on, from open data only:
 *   terrain  Copernicus GLO-30 (a surface model: buildings are removed with a morphological
 *            opening + blur, which is plenty for flat Gush Dan), sea/lakes flattened from OSM;
 *            regions with sources "lgl" or "bayern": DGM1 (1 m bare earth, sampled on a 1.5 m grid, no
 *            filtering; Copernicus only where DGM1 has no data), rivers left at their surveyed level;
 *            regions with sources "zg3d": Copernicus fitted to the surveyed base of every ZG3D building
 *            sources "gugik": GUGiK NMT the same way, but still water gets one level and river areas a smoothed
 *            surface (NMT is interpolated across water, wavy enough for the hillshade to draw a "bottom")
 *   surface  OSM roads at real widths, pavements, landuse, parks, beach, water, rail; regions with
 *            look "styled" keep meadows, vineyards, allotments and orchards as their own kinds
 *
 *   npm -w pipeline run ground -- tlv-core
 *
 * Output: data/derived/<area>/ground/meta.json     grid origin/step/size (ENU meters)
 *         data/derived/<area>/ground/height.bin    Float32 ENU "up" of the ground per grid node
 *         data/derived/<area>/ground/features.json drawable features in ENU (see Feature)
 */
import { bridgeEnds, carried, isBridge, type GraphWay } from "./bridges.ts";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import polygonClipping from "polygon-clipping";
import sharp from "sharp";
import { openArea } from "./areas.ts";
import { ecefToEnu, enuToLlh, llhToEcef } from "./camera.ts";
import { fromPuwg, gugikTerrain, orthoChunks, toPuwg } from "./gugik.ts";
import { lawns } from "./lawns.ts";
import { playLayout } from "./playgrounds.ts";
import { parkLayout } from "./parking.ts";
import { courtLayout, fitRect } from "../page/ground.ts";
import * as lgl from "./lgl.ts";
import { parseLod2 } from "./lod2.ts";
import { DERIVED, RAW, readJson } from "./paths.ts";
import { REGIONS } from "./places.ts";
import { ROAD, isOneway, isPedestrianised, roadWidth } from "./roadspec.ts";
import { styleOf } from "./styles.ts";
import { sourceOf } from "./sources.ts";
import { surveyOf, type Survey } from "./survey.ts";
import { zg3dBases } from "./zg3d.ts";
import { parcelsFile } from "./alkis.ts";
import { fieldsFile, type Fields } from "./fiona.ts";
import { cropLook } from "../page/crops.ts";
import { CROPS as CROP_NAMES, cropOf } from "./crops.ts";
import { gardenLines } from "./gardens.ts";
import { allotmentLayout } from "./allotments.ts";
import { screenLines } from "./courts.ts";

type P2 = [number, number];
const MARGIN = 0.02;
const R_EARTH = 6371000;

/**
 * k: kind (drawn by page/renderer.ts), r: polygon rings (even-odd) or l: polyline,
 * w: line width (m), o: one-way, n: lanes, y: layer (bridges above)
 */
/** p: the street's pavements (bit 1 left, 2 right of its direction; unset both), u: the surface (surfaceOf), both
 *  only with the preset's `streetDetail`; s: a track line's surface kind (trackKind); ref: a runway's designators;
 *  sh: a sheltered platform */
export interface Feature { k: string; r?: P2[][]; l?: P2[]; w?: number; o?: 1; n?: number; y?: number; j?: number[][]; v?: number; b?: 1; e?: number[]; s?: string; p?: number; u?: string; ref?: string; sh?: 1; g?: number[] }

const name = process.argv[2] ?? "tlv-core";
const area = openArea(name);
const region = REGIONS[area.region];
/** A German state survey's open data (LGL Baden-Württemberg, Bayerische Vermessungsverwaltung): DGM1 terrain and LoD2
 *  buildings, the same products on the same grid (UTM32, NHN); `survey` reads them. */
const SOURCE = sourceOf(region);
const SURVEY = !!SOURCE.survey;
const survey: Survey = (await surveyOf(region)) ?? lgl;
const toUtm = lgl.toUtm;
/** 1 m bare-earth terrain (DGM1, GUGiK NMT): a finer grid, no filtering, rivers at their surveyed level. */
const DGM = SOURCE.dgm;
/** Styled look (Region `look`): meadows, vineyards, allotments and orchards drawn as their own kinds. */
const STYLED = region.look === "styled";
/** Preset `streetDetail`: pavements where OSM maps them, separately mapped ones drawn as such, OSM surfaces. */
const DETAIL = STYLED && styleOf(region.style).streetDetail;
/** Preset `lawns`: lawns where the orthophoto is green (lawns.ts; GUGiK's orthophoto). */
const LAWNS = STYLED && styleOf(region.style).lawns && SOURCE.lawns;
/** Preset `waterDetail`: watercourses as lines, treatment basins murky, dry (intermittent) reservoirs a grassy
 *  basin (page/ground.ts draws the water's depth). */
const WATER_DETAIL = STYLED && styleOf(region.style).waterDetail;
/** Preset `pitchMarkings`: football pitches carry v: 1, tennis courts v: 2 and their surface (page/ground.ts marks them out). */
const PITCH_MARKINGS = STYLED && styleOf(region.style).pitchMarkings;
/** Preset `graves`: cemeteries carry g = their graves (page/ground.ts draws them). */
const GRAVES = STYLED && styleOf(region.style).graves;
/** House gardens: hedges and fences on the ALKIS property lines (gardens.ts). */
const GARDENS = STYLED && styleOf(region.style).gardens && SOURCE.gardens;
/** Preset `closedLines`: closed roads and paths (one-way roundabouts, loops) simplified as rings, not collapsed. */
const CLOSED_LINES = STYLED && styleOf(region.style).closedLines;
/** preset repaint: rail yards and platforms beside open-air track (page/ground.ts draws them) */
const REPAINT = STYLED && styleOf(region.style).repaint;
const CONCRETE = STYLED && styleOf(region.style).concreteYards;
/** Farm fields by crop from FIONA (preset crops, Baden-Württemberg only) */
const CROPS = STYLED && styleOf(region.style).crops && SOURCE.crops;
/** direction (rad) the rows of a field run in: the direction most of its boundary runs in (edges within 7° of each
 *  other add up by length). A skewed field's rows follow its long sides, not the long axis of its bounding box. */
function longSide(r: P2[]): number {
  const e = r.map(([ax, ay], i) => { const [bx, by] = r[(i + 1) % r.length]; return [Math.atan2(by - ay, bx - ax), Math.hypot(bx - ax, by - ay)]; });
  let best = -1, dir = 0;
  for (const [a, La] of e) {
    if (La < 1) continue;
    let w = 0;
    for (const [b, L] of e) { const d = Math.abs(Math.sin(a - b)); if (d < 0.12) w += L * (1 - d / 0.12); }
    if (w > best) { best = w; dir = a; }
  }
  return dir;
}
/** what undeclared farmland grows, strip by strip (share): mostly grass for the dairy herds, now and then a crop */
const STRIP_CROPS: Array<[(typeof CROP_NAMES)[number], number]> = [["meadow", 0.55], ["ley", 0.2], ["cereal", 0.17], ["maize", 0.08]];
/** the part of ring r with t0 ≤ t < t1, t across direction a (rad) */
function clipBand(r: P2[], a: number, t0: number, t1: number): P2[] {
  const tOf = ([x, y]: P2) => -x * Math.sin(a) + y * Math.cos(a);
  const cut = (pts: P2[], keep: (t: number) => boolean, at: number) => {
    const out: P2[] = [];
    pts.forEach((p, i) => {
      const q = pts[(i + 1) % pts.length], tp = tOf(p), tq = tOf(q);
      if (keep(tp)) out.push(p);
      if (keep(tp) !== keep(tq)) { const f = (at - tp) / (tq - tp); out.push([p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f]); }
    });
    return out;
  };
  return cut(cut(r, (t) => t >= t0, t0), (t) => t <= t1, t1);
}
/** farmland FIONA has no field for (preset crops): strips 30–120 m wide along its long side, each its own crop and
 *  state (o: 1, no machines: a strip may run under a declared field, which is drawn over it) */
function farmStrips(r: P2[]): Feature[] {
  const a = longSide(r), ts = r.map(([x, y]) => -x * Math.sin(a) + y * Math.cos(a)), T0 = Math.min(...ts), T1 = Math.max(...ts);
  const h = (t: number, k: number) => { const v = Math.sin(t * 12.9898 + k * 78.233) * 43758.5453; return v - Math.floor(v); };
  const out: Feature[] = [];
  for (let t = T0; t < T1 - 1;) {
    let w = 30 + Math.floor(h(t, 1) * 10) * 10;
    if (T1 - (t + w) < 25) w = T1 - t; // no sliver at the far side
    const band = clipBand(r, a, t, t + w);
    if (band.length >= 3) {
      let u = h(t, 2), crop = STRIP_CROPS[0][0];
      for (const [c, share] of STRIP_CROPS) { if (u < share) { crop = c; break; } u -= share; }
      out.push({ k: "crop", r: [band.map(([x, y]) => [Math.round(x * 100) / 100, Math.round(y * 100) / 100] as P2)], v: CROP_NAMES.indexOf(crop), p: Math.round(a * 1000) / 1000, n: Math.floor(h(t, 3) * 100), o: 1 });
    }
    t += w;
  }
  return out;
}
/** downhill direction (rad) of a parcel: a plane fitted to the terrain inside it; null on flat ground (< 4 %) */
function fallLine(r: P2[], at: (x: number, y: number) => number): number | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of r) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  const st = Math.max(2, Math.sqrt((x1 - x0) * (y1 - y0)) / 12);
  let n = 0, sx = 0, sy = 0, sz = 0, sxx = 0, syy = 0, sxy = 0, sxz = 0, syz = 0;
  for (let y = y0; y <= y1; y += st) for (let x = x0; x <= x1; x += st) {
    if (!inRing([x, y], r)) continue;
    const z = at(x, y); if (!Number.isFinite(z)) continue;
    const dx = x - x0, dy = y - y0;
    n++; sx += dx; sy += dy; sz += z; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; sxz += dx * z; syz += dy * z;
  }
  if (n < 6) return null;
  const cxx = sxx - sx * sx / n, cyy = syy - sy * sy / n, cxy = sxy - sx * sy / n, cxz = sxz - sx * sz / n, cyz = syz - sy * sz / n, det = cxx * cyy - cxy * cxy;
  if (Math.abs(det) < 1e-9) return null;
  const gx = (cxz * cyy - cyz * cxy) / det, gy = (cyz * cxx - cxz * cxy) / det;
  return Math.hypot(gx, gy) < 0.04 ? null : Math.atan2(-gy, -gx);
}
function inRing([x, y]: P2, r: P2[]) {
  let c = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) if ((r[i][1] > y) !== (r[j][1] > y) && x < ((r[j][0] - r[i][0]) * (y - r[i][1])) / (r[j][1] - r[i][1]) + r[i][0]) c = !c;
  return c;
}
/** Preset `parkedCars`: the stall lines of the parking lots (parking.ts; the cars: scene.ts). */
const PARKED = STYLED && styleOf(region.style).parkedCars;
const SITES = STYLED && styleOf(region.style).constructionSites;
/** Preset `playgrounds`: rubber safety pads and sandpits of the playgrounds (playgrounds.ts). */
const PLAYGROUNDS = STYLED && styleOf(region.style).playgrounds;
/** Preset `bridgeDetail`: bridge decks carried on to their abutments (below). */
const BRIDGE_DETAIL = STYLED && styleOf(region.style).bridgeDetail;
/** Preset bridgeAbutments (or bridgeDetail): the same, the abutments only. */
const ABUTMENTS = BRIDGE_DETAIL || (STYLED && styleOf(region.style).bridgeAbutments);
/** Preset `softBanks`: rivers smoothed along their fall, their banks eased down to the water (Copernicus terrain alone). */
const SOFT_BANKS = !region.sources && styleOf(region.style).softBanks;
/** Preset `carFreePaving`: streets closed to ordinary traffic are drawn as pedestrian paving (roadspec isPedestrianised). */
const CAR_FREE_PAVING = STYLED && styleOf(region.style).carFreePaving;
/** Geoid undulation: orthometric (MSL) + this = ellipsoid height (= sea level). */
const GEOID = region.geoidM;
/** Terrain grid posting (m) and how far past the area it reaches (deg; the render footprint of an edge tile). DGM1:
 *  1.5 m, so walls between tracks at different levels (4.5 m apart) draw straight instead of as a staircase. */
const STEP = SURVEY ? 1.5 : DGM ? 3 : 10, TMARGIN = DGM ? 0.008 : MARGIN;
const [S, W, N, E] = area.bbox;
const bb = [S - MARGIN, W - MARGIN, N + MARGIN, E + MARGIN];
const out = join(DERIVED, name, "ground");
mkdirSync(out, { recursive: true });

const toEnu = (lon: number, lat: number): P2 => { const p = ecefToEnu(llhToEcef(lat, lon, 0)); return [p[0], p[1]]; };
const r1 = (v: number) => Math.round(v * 10) / 10;

// ---- geometry helpers --------------------------------------------------------------------------
function simplifyLine(r: P2[], tol: number): P2[] {
  if (r.length <= 2) return r;
  const keep = new Uint8Array(r.length);
  keep[0] = keep[r.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, r.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    let best = -1, bi = -1;
    const [ax, ay] = r[a], [bx, by] = r[b];
    const L = Math.hypot(bx - ax, by - ay) || 1e-9;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs((bx - ax) * (ay - r[i][1]) - (ax - r[i][0]) * (by - ay)) / L;
      if (d > best) { best = d; bi = i; }
    }
    if (best > tol) { keep[bi] = 1; stack.push([a, bi], [bi, b]); }
  }
  return r.filter((_, i) => keep[i]).map(([x, y]) => [r1(x), r1(y)]);
}

/** Douglas-Peucker on a closed ring: split at the vertex farthest from the start (a zero chord keeps nothing). */
function simplifyRing(r: P2[], tol: number): P2[] {
  let far = 0;
  r.forEach((p, i) => { if (Math.hypot(p[0] - r[0][0], p[1] - r[0][1]) > Math.hypot(r[far][0] - r[0][0], r[far][1] - r[0][1])) far = i; });
  if (far === 0) return [];
  return [...simplifyLine(r.slice(0, far + 1), tol).slice(0, -1), ...simplifyLine([...r.slice(far), r[0]], tol)];
}

/** Join way pieces sharing endpoints into chains (closed rings where they close). */
function joinWays(pieces: P2[][]): P2[][] {
  const key = (p: P2) => `${p[0].toFixed(2)},${p[1].toFixed(2)}`;
  const left = pieces.filter((p) => p.length >= 2).map((p) => [...p]);
  const out: P2[][] = [];
  while (left.length) {
    let chain = left.pop()!;
    for (let grown = true; grown && key(chain[0]) !== key(chain.at(-1)!);) {
      grown = false;
      for (let i = 0; i < left.length; i++) {
        const p = left[i], a = key(p[0]), b = key(p.at(-1)!);
        if (a === key(chain.at(-1)!)) chain = [...chain, ...p.slice(1)];
        else if (b === key(chain.at(-1)!)) chain = [...chain, ...p.slice(0, -1).reverse()];
        else if (b === key(chain[0])) chain = [...p, ...chain.slice(1)];
        else if (a === key(chain[0])) chain = [...p.slice(1).reverse(), ...chain];
        else continue;
        left.splice(i, 1);
        grown = true;
        break;
      }
    }
    out.push(chain);
  }
  return out;
}
const closed = (c: P2[]) => c.length > 3 && c[0][0] === c.at(-1)![0] && c[0][1] === c.at(-1)![1];

/** Scanline fill of even-odd polygon rings over the grid: cb(ix, iy) for nodes inside. */
function fillGrid(rings: P2[][], g: Grid, cb: (i: number) => void) {
  let y0 = Infinity, y1 = -Infinity;
  for (const r of rings) for (const p of r) { y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
  const iy0 = Math.max(0, Math.ceil((y0 - g.y0) / STEP)), iy1 = Math.min(g.ny - 1, Math.floor((y1 - g.y0) / STEP));
  for (let iy = iy0; iy <= iy1; iy++) {
    const y = g.y0 + iy * STEP, xs: number[] = [];
    for (const r of rings)
      for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
        const [xi, yi] = r[i], [xj, yj] = r[j];
        if (yi > y !== yj > y) xs.push(xi + ((y - yi) * (xj - xi)) / (yj - yi));
      }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const a = Math.max(0, Math.ceil((xs[k] - g.x0) / STEP)), b = Math.min(g.nx - 1, Math.floor((xs[k + 1] - g.x0) / STEP));
      for (let ix = a; ix <= b; ix++) cb(iy * g.nx + ix);
    }
  }
}

// ---- OSM features --------------------------------------------------------------------------
const PATH: Record<string, number> = { pedestrian: 5, footway: 2.2, path: 1.6, cycleway: 2, steps: 2.5, bridleway: 2, corridor: 2 };

const GRASS = /^(grass|dirt|ground|earth|unpaved)$/;

/** A street's pavements from OSM `sidewalk*` tags: bit 1 left, 2 right of its direction ("separate": drawn as its
 *  own way, "no": none); undefined where OSM says nothing (then both). */
function sidewalkSides(t: Record<string, string>): number | undefined {
  const side = (v?: string) => (v === undefined ? undefined : v === "yes");
  let left = side(t["sidewalk:left"] ?? t["sidewalk:both"]), right = side(t["sidewalk:right"] ?? t["sidewalk:both"]);
  const s = t.sidewalk;
  if (s === "both" || s === "yes") { left ??= true; right ??= true; }
  else if (s === "left") { left ??= true; right ??= false; }
  else if (s === "right") { left ??= false; right ??= true; }
  else if (s) { left ??= false; right ??= false; } // no, none, separate
  if (left === undefined && right === undefined) return undefined;
  return ((left ?? true) ? 1 : 0) | ((right ?? true) ? 2 : 0);
}

/** An OSM surface as drawn (asphalt and unknown: undefined, the default). */
function surfaceOf(s?: string): string | undefined {
  if (!s) return undefined;
  if (/^(paving_stones|paving_stones:.*|bricks|interlock|concrete:plates|concrete_slabs)$/.test(s)) return "paving";
  if (/^(sett|cobblestone|unhewn_cobblestone)$/.test(s)) return "sett";
  if (/^(gravel|fine_gravel|compacted|pebblestone)$/.test(s)) return "gravel";
  if (/^(ground|dirt|earth|mud|sand|unpaved)$/.test(s)) return "dirt";
  if (/^(grass|grass_paver)$/.test(s)) return "grass";
  if (/^(concrete|concrete:lanes)$/.test(s)) return "concrete";
  return undefined;
}
/**
 * A track's ground by its surface: only running tracks are red tartan. Racecourses and riding tracks are sand,
 * gravel or grass (the Zagreb Hipodrom: a grass gallop track, a gravel trotting track, a sand training track).
 */
/**
 * Preset pitchMarkings: a grass or turf pitch for several sports (or none named) that has a football pitch's size and
 * shape is marked out as one (sports parks map their football fields as sport=multi): its tightest rectangle 60–125
 * × 40–90 m, 1.2–1.9 times as long as wide, and filling at least 85% of it.
 */
function footballField(t: Record<string, string>, ring: P2[]) {
  if (t.sport && t.sport !== "multi") return false;
  if (t.surface && !/^(grass|artificial_turf)$/.test(t.surface)) return false;
  const R = fitRect(ring);
  if (!R || R.L < 60 || R.L > 125 || R.W < 40 || R.W > 90 || R.L / R.W < 1.2 || R.L / R.W > 1.9) return false;
  const area = Math.abs(ring.reduce((a, [x, y], i) => { const [u, v] = ring[(i + 1) % ring.length]; return a + x * v - u * y; }, 0)) / 2;
  return area / (R.L * R.W) > 0.85;
}
function trackKind(t: Record<string, string>): string {
  const s = t.surface ?? "";
  if (/^(sand|dirt|earth|ground|unpaved|compacted|clay)$/.test(s)) return "sand";
  if (/^(gravel|fine_gravel|pebblestone)$/.test(s)) return "gravel";
  if (/^(grass|grass_paver)$/.test(s)) return "park";
  if (/^(asphalt|concrete|paved)$/.test(s)) return "tarmac";
  return /horse_racing|equestrian/.test(t.sport ?? "") ? "sand" : "track";
}
/**
 * Fields are not all one colour: a shade per field, from its crop where mapped (index into the ground page's
 * FIELD palette: 0 wheat/cereal, 1 maize, 2 grass/hay, 3 vegetables, 4 rapeseed), else from the OSM id (5+).
 */
function fieldShade(t: Record<string, string>, id: number): number {
  const c = t.crop ?? "";
  if (/wheat|barley|cereal|rye|oat|spelt|triticale/.test(c)) return 0;
  if (/corn|maize/.test(c)) return 1;
  if (/grass|hay|forage|clover/.test(c)) return 2;
  if (/vegetable|strawberr|potato|beet|cabbage/.test(c)) return 3;
  if (/rape/.test(c)) return 4;
  return 5 + ((Math.imul(id, 2654435761) >>> 0) % 7);
}

function areaKind(t: Record<string, string>): string | null {
  const lu = t.landuse, le = t.leisure, na = t.natural, am = t.amenity;
  if (WATER_DETAIL && t.water === "wastewater") return "wastewater";
  const wet = na === "water" || t.water || t.waterway === "riverbank" || lu === "basin" || lu === "reservoir";
  // dry detention and retention reservoirs (intermittent=yes): a grassy basin the stream runs through, full only in a flood
  if (WATER_DETAIL && wet && (t.intermittent === "yes" || (t.seasonal !== undefined && t.seasonal !== "no"))) return "drybasin";
  if (wet) return "water";
  if (le === "swimming_pool") return "pool";
  // golf courses: bunkers, greens and tees, fairways (over the course's lawn)
  if (t.golf === "bunker") return "bunker";
  if (t.golf === "green" || t.golf === "tee") return "green";
  if (t.golf === "fairway" || t.golf === "driving_range") return "fairway";
  if (t.golf === "rough") return "park";
  // airfields: runways, taxiways, aprons drawn as areas by surface (EDTQ: asphalt and grass side by side)
  if (/^(runway|taxiway|apron|helipad)$/.test(t.aeroway ?? "")) return GRASS.test(t.surface ?? "") ? "airgrass" : "tarmac";
  if (na === "beach" || na === "sand") return "sand";
  if (le === "pitch" && /equestrian|horse_racing/.test(t.sport ?? "")) return "sand"; // riding arenas
  if (le === "pitch" || le === "stadium") return "pitch";
  if (le === "track") return trackKind(t);
  if (le === "playground") return "playground";
  if (na === "wood" || lu === "forest") return "wood";
  if (["scrub", "grassland", "heath", "wetland", "bare_rock"].includes(na)) return "scrub";
  if (lu === "cemetery" || am === "grave_yard") return "cemetery";
  if (STYLED && lu === "meadow") return "meadow";
  if (lu === "flowerbed") return "flowerbed";
  if (["park", "garden", "dog_park", "golf_course", "recreation_ground", "nature_reserve"].includes(le)
    || ["grass", "meadow", "village_green", "recreation_ground"].includes(lu)) return "park";
  if (STYLED && ["vineyard", "allotments", "orchard"].includes(lu)) return lu; // the Kessel's slopes: own colours and rows
  if (["farmland", "orchard", "allotments", "plant_nursery", "greenhouse_horticulture", "vineyard"].includes(lu)) return "farm";
  if (SITES && lu === "construction") return "construction"; // preset constructionSites
  if (["construction", "brownfield", "greenfield", "landfill"].includes(lu)) return "dirt";
  if (am === "parking") return "parking";
  if (t["area:highway"] || t.place === "square" || (t.highway === "pedestrian" && t.area === "yes")
    || ["pier", "breakwater", "groyne"].includes(t.man_made))
    return /^(fine_gravel|gravel|compacted|pebblestone)$/.test(t.surface ?? "") ? "gravel" : "paving";
  if (["school", "university", "college", "hospital"].includes(am)) return "campus";
  if (t.aeroway === "aerodrome") return "park"; // a small airfield's grass (EDTQ Pattonville is also tagged landuse=military)
  if (REPAINT && lu === "railway") return "railyard"; // preset repaint: light gravel under the darker track beds
  if (CONCRETE && lu === "military") return "military"; // preset concreteYards: a base is barracks and lawns, not a concrete yard
  if (["industrial", "port", "military", "depot", "garages"].includes(lu)) return "industrial";
  if (["commercial", "retail"].includes(lu)) return "commercial";
  if (lu === "residential") return "residential";
  return null;
}

const osm = readJson(join(RAW, name, "ground.json"));
// funicular tracks (Zagreb's Uspinjača) are only in rails.json (fetched since funiculars were added there): drawn as rail;
// so is the open-air track of Tbilisi's metro
if (existsSync(join(RAW, name, "rails.json")))
  osm.elements.push(...readJson(join(RAW, name, "rails.json")).elements.filter((e: any) => e.type === "way" && (e.tags?.railway === "funicular"
    || (region.rail?.stock === "tbilisi" && e.tags?.railway === "subway" && e.tags.tunnel !== "yes"))));
const features: Feature[] = [];
/** lakes, ponds, basins and river areas (river: flowing water, its surface falls along it) */
const water: Array<{ r: P2[][]; river: boolean }> = [];
/** undeclared OSM farmland rings (preset crops): fields from the ALKIS parcels inside them, below */
const farmland: P2[][] = [];
/** OSM vineyard rings (preset crops): their ALKIS parcels without a FIONA field become vine fields too, below */
const vineland: P2[][] = [];
/** those vine fields: rows down the fall line, with the FIONA vines (below) */
const osmVines: Feature[] = [];
const coast: P2[][] = [];
/** road node id -> how many road ways use it (2+ = junction), widest road there */
const nodeUse = new Map<number, { n: number; w: number; foot: boolean; y: number; k: string; p?: boolean }>();
const footNodes = new Set<number>();
const nodePos = new Map<number, [P2, P2, number]>(); // position, a neighbour along the road, road width
const geom = (g: Array<{ lat: number; lon: number }>) => g.map((q) => toEnu(q.lon, q.lat));
/** highways and railways as a node graph, for bridge joints (bridges.ts bridgeEnds); bridge features by OSM id */
const graph: GraphWay[] = [];
const deckFeatures = new Map<number, Feature>();

/** railway=platform ways, kept below only where an open-air track runs beside them (underground stations share the tag) */
const platforms: Array<{ g: P2[]; w: number; sh: boolean }> = [];
for (const el of osm.elements) {
  const t: Record<string, string> = el.tags ?? {};
  if (t.natural === "coastline" && el.geometry) { coast.push(geom(el.geometry)); continue; }
  if (t.railway === "platform") {
    if (el.type === "way" && el.geometry && t.tunnel !== "yes" && t.location !== "underground" && t.indoor !== "yes")
      platforms.push({ g: geom(el.geometry), w: Number(String(t.width).replace(",", ".")) || 3, sh: t.shelter === "yes" || t.covered === "yes" });
    continue;
  }
  let rings: P2[][] | null = null;
  if (el.type === "way" && el.geometry) {
    const g = geom(el.geometry);
    // a track way with a width is the track itself, closed or not (OSM: a closed leisure=track is a line unless area=yes)
    // (preset pitchMarkings: a closed one without a width too, as a lane line: filled, it covered the infield)
    const trackLine = t.leisure === "track" && t.area !== "yes" && (Number(String(t.width).replace(",", ".")) > 0 || (PITCH_MARKINGS && closed(g)));
    if (closed(g) && !(t.highway && t.area !== "yes") && !t.railway && !trackLine) rings = [g];
    else if (trackLine || t.highway || t.railway || ["breakwater", "groyne", "pier"].includes(t.man_made) || /^(runway|taxiway)$/.test(t.aeroway ?? "")) {
      // a closed way as a ring, overlapping its first segment so the loop has no butt-end notch where it closes
      const ring = CLOSED_LINES && closed(g) ? simplifyRing(g.slice(0, -1), 0.3) : [];
      const l = ring.length > 2 ? [...ring, ring[1]] : simplifyLine(g, 0.3);
      if (trackLine) { features.push({ k: "trackline", l, w: r1(Number(String(t.width).replace(",", ".")) || 1.2), s: trackKind(t) }); continue; }
      if (t.aeroway) { // runway / taxiway centre lines at their width (OSM width, else 30 m / 10 m)
        const w = Number(String(t.width).replace(",", ".")) || (t.aeroway === "runway" ? 30 : 10);
        features.push({ k: GRASS.test(t.surface ?? "") ? "grassway" : t.aeroway, l, w: r1(w), ...(t.ref ? { ref: t.ref } : {}) });
        continue;
      }
      const layer = Number(t.layer) || (t.bridge && t.bridge !== "no" ? 1 : 0);
      const deck = isBridge(t) ? { b: 1 as const } : {}; // own deck in the render (bridges.ts)
      if (el.nodes?.length === g.length) graph.push({ id: el.id, nodes: el.nodes, l: g, kind: t.railway ? "rail" : ROAD[t.highway] ? "road" : "path", bridge: isBridge(t), ...(ROAD[t.highway] ? { w: roadWidth(t) } : {}) });
      if (t.railway) {
        const f: Feature = { k: "rail", l, ...(layer > 0 ? { y: layer } : {}), ...deck };
        features.push(f);
        if (deck.b) deckFeatures.set(el.id, f);
        continue;
      }
      if (t.man_made) { features.push({ k: "pier", l, w: Number(t.width) || 4 }); continue; }
      const paved = CAR_FREE_PAVING && ROAD[t.highway] && isPedestrianised(t); // drawn and treated as a pedestrian street
      const road = paved ? undefined : ROAD[t.highway], path = paved ? PATH.pedestrian : PATH[t.highway];
      if (!road && !path) continue;
      const oneway = isOneway(t);
      const lanes = Number(t.lanes) || 0;
      const w = road ? roadWidth(t) : Number(String(t.width).replace(",", ".")) || path;
      const kind = road ? (road[1] ? "street" : t.highway.startsWith("motorway") || t.highway.startsWith("trunk") ? "highway" : t.highway === "track" ? "dirtroad" : "lane") : t.highway === "cycleway" ? "cycle" : t.highway === "pedestrian" || paved ? "plaza"
        : DETAIL && t.footway === "sidewalk" ? "sidewalk" : "path";
      const sides = DETAIL && kind === "street" ? sidewalkSides(t) : undefined;
      if (road && el.nodes) for (const id of el.nodes) {
        const nd = nodeUse.get(id) ?? { n: 0, w: 0, foot: false, y: 0, k: kind };
        nd.n++; nd.y = Math.max(nd.y, layer);
        if (w > nd.w) { nd.w = w; nd.k = kind; }
        if (DETAIL && kind === "street" && sides !== 0) nd.p = true; // pavements round this corner
        nodeUse.set(id, nd);
      } else if (path && el.nodes && t.highway !== "steps") for (const id of el.nodes) footNodes.add(id);
      if (road && el.nodes) el.geometry.forEach((q: any, k: number) => nodePos.set(el.nodes[k], [toEnu(q.lon, q.lat), k > 0 ? toEnu(el.geometry[k - 1].lon, el.geometry[k - 1].lat) : toEnu(el.geometry[k + 1].lon, el.geometry[k + 1].lat), w]));
      const f: Feature = { k: kind, l, w: r1(w) };
      if (sides !== undefined) f.p = sides;
      const surface = DETAIL ? surfaceOf(t.surface) : undefined;
      if (surface) f.u = surface;
      if (oneway) f.o = 1;
      if (lanes) f.n = lanes;
      if (layer > 0) f.y = layer;
      Object.assign(f, deck);
      features.push(f);
      if (deck.b) deckFeatures.set(el.id, f);
      continue;
    }
  } else if (el.type === "relation" && el.members) {
    const outer = joinWays(el.members.filter((m: any) => m.type === "way" && m.geometry && m.role !== "inner").map((m: any) => geom(m.geometry)));
    const inner = joinWays(el.members.filter((m: any) => m.type === "way" && m.geometry && m.role === "inner").map((m: any) => geom(m.geometry)));
    rings = [...outer, ...inner].filter(closed);
    if (!rings.length) rings = null;
  }
  if (!rings) continue;
  const k = areaKind(t);
  if (!k) continue;
  const r = rings.map((q) => simplifyRing(q, 0.3)).filter((q) => q.length >= 4);
  if (!r.length) continue;
  // preset crops: FIONA draws the declared fields over the farmland; what it leaves (margins, tracks, undeclared land) is grass
  if (CROPS && k === "farm" && t.landuse === "farmland") { features.push({ k: "meadow", r }); farmland.push(r[0]); continue; }
  if (CROPS && t.landuse === "vineyard") vineland.push(r[0]); // the vineyard stays under its fields (tracks, margins)
  features.push(k === "farm" || k === "meadow" ? { k, r, v: fieldShade(t, el.id) }
    : k === "pitch" && PITCH_MARKINGS && t.leisure === "pitch" && (/(^|;)\s*soccer\s*(;|$)/.test(t.sport ?? "") || footballField(t, r[0])) ? { k, r, v: 1 }
    : k === "track" && PITCH_MARKINGS && r.length >= 2 && !/cycling|horse|equestrian|motor|karting|dog/.test(t.sport ?? "") ? { k, r, v: 1 } // a running track round an infield: lanes
    : k === "pitch" && PITCH_MARKINGS && t.leisure === "pitch" && /(^|;)\s*tennis\s*(;|$)/.test(t.sport ?? "") ? { k, r, v: 2, ...(t.surface ? { s: t.surface } : {}), g: courtLayout(r).map((x) => Math.round(x * 1000) / 1000) } : { k, r });
  if (k === "water" || k === "wastewater") water.push({ r, river: /^(river|canal|stream|rapids)$/.test(t.water ?? "") || t.waterway === "riverbank" });
}

if (REPAINT) {
  const segs = features.filter((f) => f.k === "rail" && !f.y).flatMap((f) => f.l!.slice(1).map((q, i) => [f.l![i], q] as const));
  const near = (p: P2) => segs.some(([a, b]) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1e-9;
    const u = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2));
    return Math.hypot(p[0] - a[0] - u * dx, p[1] - a[1] - u * dy) < 6;
  });
  let kept = 0;
  for (const p of platforms) {
    if (!p.g.some(near)) continue;
    const sh = p.sh ? { sh: 1 as const } : {};
    if (closed(p.g)) { const r = simplifyRing(p.g.slice(0, -1), 0.2); if (r.length >= 3) { features.push({ k: "platform", r: [r], ...sh }); kept++; } }
    else { features.push({ k: "platform", l: simplifyLine(p.g, 0.2), w: r1(p.w), ...sh }); kept++; }
  }
  console.log(`  platforms: ${kept} of ${platforms.length} beside open-air track`);
}

/** junction entry: [x, y, radius (half width + 3 m), layer, kind of the widest road, (streetDetail) 1 if a street
 *  with pavements meets there] */
const JUNCTION_KIND = ["dirtroad", "lane", "street", "highway"];
// Junctions (markings stop there) and zebra crossings (footpath meets a street mid-block).
const junctions: number[][] = [], zebras: number[][] = [];
for (const [id, u] of nodeUse) {
  const pos = nodePos.get(id);
  if (!pos) continue;
  const [[x, y], [nx, ny], w] = pos;
  if (u.n >= 2) junctions.push([r1(x), r1(y), r1(u.w / 2 + 3), u.y, JUNCTION_KIND.indexOf(u.k), ...(DETAIL ? [u.p ? 1 : 0] : [])]);
  else if (footNodes.has(id) && w >= 5) {
    const L = Math.hypot(nx - x, ny - y) || 1;
    zebras.push([r1(x), r1(y), Math.round(((nx - x) / L) * 1000) / 1000, Math.round(((ny - y) / L) * 1000) / 1000, r1(w)]);
  }
}
features.push({ k: "junctions", j: junctions } as Feature, { k: "zebras", j: zebras } as Feature);
console.log(`  ${junctions.length} junctions, ${zebras.length} zebra crossings`);

// Sea: the coastline has land on its left. Join it, close the open chain far offshore (west).
const chains = joinWays(coast);
const main = chains.filter((c) => !closed(c)).sort((a, b) => b.length - a.length)[0];
let sea: P2[][] = [];
if (main) {
  const off = 30000;
  const ring: P2[] = [...main, [main.at(-1)![0] - off, main.at(-1)![1]], [main[0][0] - off, main[0][1]]];
  sea = [simplifyLine(ring, 0.3), ...chains.filter(closed).map((c) => simplifyRing(c, 0.3))]; // closed = islands/breakwaters
  features.unshift({ k: "sea", r: sea });
  features.push({ k: "shore", l: simplifyLine(main, 0.3) });
}
if (GRAVES) {
  // Graves, laid out per field like a real cemetery (learned from an AI painting of the Pragfriedhof): the cemetery on
  // a 0.5 m raster minus its paths, roads and water with a lawn margin, split into fields; each field's rows follow the
  // paths along its own edges; a grave only where all of it is free. f.g = [x, y, angle, head side, …] per grave.
  // drawn 1.6× life size (as the AI paints them: at true size a grave is 2–3 px and the rows blur into hatching)
  const R = 0.5, MARGIN = 1.0, GW = 1.6, GL = 3.7, PU = 2.2, AISLE = 1.4;
  const ways = features.filter((f) => f.l && /^(path|plaza|lane|dirtroad|sidewalk|street|highway|cycle|rail|grassway)$/.test(f.k));
  const wet = features.filter((f) => f.r && /^(water|pool)$/.test(f.k));
  let nCem = 0, nGraves = 0;
  for (const f of features) {
    if (f.k !== "cemetery") continue;
    const rings = f.r!;
    let [bx0, by0, bx1, by1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of rings[0]) { bx0 = Math.min(bx0, x); by0 = Math.min(by0, y); bx1 = Math.max(bx1, x); by1 = Math.max(by1, y); }
    const W = Math.ceil((bx1 - bx0) / R) + 1, H = Math.ceil((by1 - by0) / R) + 1;
    if (W * H > 3e7 || W < 4 || H < 4) continue;
    const free = new Uint8Array(W * H), ang = new Float32Array(W * H).fill(NaN);
    // inside the rings (even-odd), by scanline
    const fillRings = (rs: P2[][], v: number) => {
      for (let j = 0; j < H; j++) {
        const y = by0 + (j + 0.5) * R, xs: number[] = [];
        for (const r of rs) for (let i = 0, k = r.length - 1; i < r.length; k = i++) {
          const [xi, yi] = r[i], [xk, yk] = r[k];
          if (yi > y !== yk > y) xs.push(xi + ((y - yi) * (xk - xi)) / (yk - yi));
        }
        xs.sort((p, q) => p - q);
        for (let q = 0; q + 1 < xs.length; q += 2) {
          const c0 = Math.max(0, Math.ceil((xs[q] - bx0) / R - 0.5)), c1 = Math.min(W - 1, Math.floor((xs[q + 1] - bx0) / R - 0.5));
          for (let c = c0; c <= c1; c++) free[j * W + c] = v;
        }
      }
    };
    fillRings(rings, 1);
    for (const w of wet) fillRings(w.r!, 0);
    // a segment clears a band (half its width + margin) and marks its direction just beyond, for the fields' angles
    const stamp = (a: P2, b: P2, clear: number, weightBand: boolean) => {
      const reach = clear + (weightBand ? 2 : 0), deg = ((Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI % 90 + 90) % 90;
      const c0 = Math.max(0, Math.floor((Math.min(a[0], b[0]) - reach - bx0) / R)), c1 = Math.min(W - 1, Math.ceil((Math.max(a[0], b[0]) + reach - bx0) / R));
      const r0 = Math.max(0, Math.floor((Math.min(a[1], b[1]) - reach - by0) / R)), r1_ = Math.min(H - 1, Math.ceil((Math.max(a[1], b[1]) + reach - by0) / R));
      const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1;
      for (let j = r0; j <= r1_; j++) for (let c = c0; c <= c1; c++) {
        const x = bx0 + (c + 0.5) * R, y = by0 + (j + 0.5) * R;
        const u = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / L2)), d = Math.hypot(x - a[0] - u * dx, y - a[1] - u * dy);
        if (d < clear) free[j * W + c] = 0;
        else if (weightBand && d < reach && free[j * W + c]) ang[j * W + c] = deg;
      }
    };
    for (const r of rings) for (let i = 1; i < r.length; i++) stamp(r[i - 1], r[i], MARGIN, true);
    for (const w of ways) {
      const l = w.l!, half = (w.w ?? (w.k === "rail" ? 3 : 2)) / 2;
      let wx0 = Infinity, wy0 = Infinity, wx1 = -Infinity, wy1 = -Infinity;
      for (const [x, y] of l) { wx0 = Math.min(wx0, x); wy0 = Math.min(wy0, y); wx1 = Math.max(wx1, x); wy1 = Math.max(wy1, y); }
      if (wx1 < bx0 - 10 || wx0 > bx1 + 10 || wy1 < by0 - 10 || wy0 > by1 + 10) continue;
      for (let i = 1; i < l.length; i++) stamp(l[i - 1], l[i], half + MARGIN, true);
    }
    // fields: 4-connected parts of the free raster
    const label = new Int32Array(W * H).fill(-1), graves: number[] = [];
    for (let s0 = 0; s0 < W * H; s0++) {
      if (!free[s0] || label[s0] >= 0) continue;
      const cells: number[] = [s0], hist = new Float64Array(90);
      label[s0] = s0;
      for (let q = 0; q < cells.length; q++) {
        const s = cells[q], c = s % W, j = (s - c) / W;
        if (!Number.isNaN(ang[s])) hist[Math.floor(ang[s]) % 90]++;
        for (const n of [c > 0 ? s - 1 : -1, c < W - 1 ? s + 1 : -1, j > 0 ? s - W : -1, j < H - 1 ? s + W : -1])
          if (n >= 0 && free[n] && label[n] < 0) { label[n] = s0; cells.push(n); }
      }
      if (cells.length * R * R < 15) continue; // a scrap of lawn
      let best = 0, bestW = -1;
      for (let d = 0; d < 90; d++) { let sum = 0; for (let k = -2; k <= 2; k++) sum += hist[(d + k + 90) % 90] * (3 - Math.abs(k)); if (sum > bestW) { bestW = sum; best = d; } }
      let sw = 0, sa = 0;
      for (let k = -2; k <= 2; k++) { const h = hist[(best + k + 90) % 90]; sw += h; sa += h * (best + k); }
      const deg = ((sw ? sa / sw : best) + 90) % 90;
      // rows along the field's longer side: try both axes, keep the one that holds more graves
      let bestSet: number[] = [];
      for (const rot of [0, 90]) {
        const a = ((deg + rot) * Math.PI) / 180, cu = Math.cos(a), su = Math.sin(a);
        let u0 = Infinity, u1 = -Infinity, w0 = Infinity, w1 = -Infinity;
        for (const s of cells) {
          const c = s % W, j = (s - c) / W, x = bx0 + (c + 0.5) * R, y = by0 + (j + 0.5) * R;
          const u = x * cu + y * su, w = -x * su + y * cu;
          u0 = Math.min(u0, u); u1 = Math.max(u1, u); w0 = Math.min(w0, w); w1 = Math.max(w1, w);
        }
        const ok = (x: number, y: number) => {
          const c = Math.floor((x - bx0) / R), j = Math.floor((y - by0) / R);
          return c >= 0 && j >= 0 && c < W && j < H && label[j * W + c] === s0;
        };
        const set: number[] = [];
        // row pairs head to head (headstones meet in the middle), an aisle between pairs
        for (let w = w0; w + 2 * GL <= w1 + 0.01; w += 2 * GL + AISLE) for (const side of [0, 1]) {
          const wc = w + GL / 2 + side * GL;
          for (let u = u0; u + GW <= u1 + 0.01; u += PU) {
            const uc = u + GW / 2;
            let fits = true;
            for (const [du, dw] of [[-GW / 2, -GL / 2], [GW / 2, -GL / 2], [-GW / 2, GL / 2], [GW / 2, GL / 2], [0, 0]]) {
              const U = uc + du, Wv = wc + dw;
              if (!ok(U * cu - Wv * su, U * su + Wv * cu)) { fits = false; break; }
            }
            if (fits) set.push(r1(uc * cu - wc * su), r1(uc * su + wc * cu), Math.round(((deg + rot) % 180) * 10) / 10, side);
          }
        }
        if (set.length > bestSet.length) bestSet = set;
      }
      for (const v of bestSet) graves.push(v); // not push(...bestSet): a big cemetery (Munich's) overflows the call stack
    }
    if (graves.length) { f.g = graves; nCem++; nGraves += graves.length / 4; }
  }
  console.log(`  graves: ${nGraves} in ${nCem} cemeteries`);
}
console.log(`  features: ${features.length} (${chains.length} coastline chains)`);

// ---- terrain grid ------------------------------------------------------------------------------
interface Grid { x0: number; y0: number; nx: number; ny: number }
const tb = [S - TMARGIN, W - TMARGIN, N + TMARGIN, E + TMARGIN];
const corners = [[tb[0], tb[1]], [tb[0], tb[3]], [tb[2], tb[1]], [tb[2], tb[3]]].map(([la, lo]) => toEnu(lo, la));
const x0 = Math.floor(Math.min(...corners.map((c) => c[0])) / STEP) * STEP, x1 = Math.max(...corners.map((c) => c[0]));
const y0 = Math.floor(Math.min(...corners.map((c) => c[1])) / STEP) * STEP, y1 = Math.max(...corners.map((c) => c[1]));
const grid: Grid = { x0, y0, nx: Math.ceil((x1 - x0) / STEP) + 1, ny: Math.ceil((y1 - y0) / STEP) + 1 };

/**
 * Copernicus tiles: float32, 3600 rows, pixel centres at whole arc-seconds from the tile's SW-NW corner;
 * 3600 columns below 50° latitude, fewer further north (2400 at 50–60°: 1.5″ in longitude).
 */
async function loadDem() {
  const dir = join(RAW, "dem"), tiles = new Map<string, { t: Float32Array; w: number; rows: number }>();
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".tif"))) {
    const m = f.match(/N(\d+)_00_E(\d+)_00/)!;
    const { data, info } = await sharp(join(dir, f)).extractChannel(0).raw({ depth: "float" }).toBuffer({ resolveWithObject: true });
    // GLO-30 has 3600 rows; GLO-90 (1200 rows, 3″) stands in where a GLO-30 tile is not public (e.g. N41 E044, Tbilisi)
    const ok = (info.height === 3600 && [3600, 2400, 1800, 1200, 720, 360].includes(info.width))
      || (info.height === 1200 && [1200, 800, 600, 400, 240, 120].includes(info.width));
    if (!ok) throw new Error(`${f}: unexpected size ${info.width}×${info.height}`);
    tiles.set(`${Number(m[1])}_${Number(m[2])}`, { t: new Float32Array(data.buffer, data.byteOffset, data.length / 4), w: info.width, rows: info.height });
  }
  return (lat: number, lon: number) => {
    const tile = tiles.get(`${Math.floor(lat)}_${Math.floor(lon)}`);
    if (!tile) return 0;
    const { t, w, rows } = tile;
    const fx = (lon - Math.floor(lon)) * w, fy = (Math.floor(lat) + 1 - lat) * rows;
    const ix = Math.min(w - 2, Math.floor(fx)), iy = Math.min(rows - 2, Math.floor(fy)), ax = fx - ix, ay = fy - iy;
    const v = (x: number, y: number) => t[y * w + x];
    return (v(ix, iy) * (1 - ax) + v(ix + 1, iy) * ax) * (1 - ay) + (v(ix, iy + 1) * (1 - ax) + v(ix + 1, iy + 1) * ax) * ay;
  };
}

const dem = await loadDem();
/** 1 m bare earth at (lat, lon), NaN where it has no data */
const bare = SURVEY ? await survey.rasterSampler("dgm1", tb).then((s) => (lat: number, lon: number) => s.at(...toUtm(lat, lon)))
  : region.sources === "gugik" ? gugikTerrain(tb).atLatLon : null;
const n = grid.nx * grid.ny;
let h = new Float32Array(n);
const fine = new Uint8Array(n); // 1: bare-earth DGM1 (no filtering needed)
for (let iy = 0; iy < grid.ny; iy++) for (let ix = 0; ix < grid.nx; ix++) {
  const x = grid.x0 + ix * STEP, y = grid.y0 + iy * STEP, i = iy * grid.nx + ix;
  const [lat, lon] = enuToLlh([x, y, 0]);
  const v = bare ? bare(lat, lon) : NaN;
  if (Number.isFinite(v)) { h[i] = v; fine[i] = 1; } else h[i] = dem(lat, lon);
}
const fineShare = fine.reduce((a, b) => a + b, 0) / n;
if (DGM) console.log(`  terrain: ${SURVEY ? "DGM1" : "NMT"} on ${(fineShare * 100).toFixed(1)}% of the grid, Copernicus elsewhere`);
/** Separable min / max / box filter with radius r grid cells. */
function filter(a: Float32Array, r: number, op: "min" | "max" | "mean") {
  const pass = (src: Float32Array, horiz: boolean) => {
    const dst = new Float32Array(n);
    for (let iy = 0; iy < grid.ny; iy++) for (let ix = 0; ix < grid.nx; ix++) {
      let acc = op === "min" ? Infinity : op === "max" ? -Infinity : 0, cnt = 0;
      for (let d = -r; d <= r; d++) {
        const x = horiz ? ix + d : ix, y = horiz ? iy : iy + d;
        if (x < 0 || y < 0 || x >= grid.nx || y >= grid.ny) continue;
        const v = src[y * grid.nx + x];
        acc = op === "min" ? Math.min(acc, v) : op === "max" ? Math.max(acc, v) : acc + v;
        cnt++;
      }
      dst[iy * grid.nx + ix] = op === "mean" ? acc / cnt : acc;
    }
    return dst;
  };
  return pass(pass(a, true), false);
}
// bare earth: opening removes blocks up to ~200 m across, then smooth twice (≈ gaussian); DGM1 is bare already
if (fineShare < 1) {
  const r = Math.round(100 / STEP), s = Math.round(40 / STEP);
  const smooth = filter(filter(filter(filter(h, r, "min"), r, "max"), s, "mean"), s, "mean");
  for (let i = 0; i < n; i++) if (!fine[i]) h[i] = smooth[i];
}
// ZG3D: the opened Copernicus surface is off by up to ±10 m (trees, dense blocks, the Gornji grad ridge).
// Every building's surveyed base is a bare-earth sample: spread their residuals over the grid (≈ gaussian,
// σ ≈ 25 m) and fade the correction out where buildings are sparse, back to plain Copernicus.
if (region.sources === "zg3d") {
  const num = new Float32Array(n), den = new Float32Array(n), at = (x: number, y: number) =>
    Math.round((y - grid.y0) / STEP) * grid.nx + Math.round((x - grid.x0) / STEP);
  const bases = zg3dBases(tb as [number, number, number, number], readJson(join(RAW, "zg3d", "index.json")));
  for (const [lat, lon, z] of bases) {
    const [x, y] = toEnu(lon, lat), i = at(x, y);
    if (i < 0 || i >= n || x < grid.x0 || y < grid.y0) continue;
    num[i] += z - h[i]; den[i] += 1;
  }
  const r = Math.round(20 / STEP), N0 = 0.02; // N0: mean building density (per cell) at which the fit is half trusted
  const sn = filter(filter(num, r, "mean"), r, "mean"), sd = filter(filter(den, r, "mean"), r, "mean");
  const fix: number[] = [];
  for (let i = 0; i < n; i++) if (!fine[i] && sd[i] > 0) { const c = sn[i] / (sd[i] + N0); h[i] += c; fix.push(c); }
  fix.sort((a, b) => a - b);
  const q = (f: number) => fix.length ? fix[Math.floor(f * (fix.length - 1))].toFixed(1) : "-";
  console.log(`  terrain fitted to ${bases.length} ZG3D building bases: correction ${q(0.05)} / ${q(0.5)} / ${q(0.95)} m (5/50/95 %)`);
}

// water: sea at 0 m; lakes/rivers at their lowest surrounding ground; land kept above the sea
const isWater = new Uint8Array(n);
if (sea.length) fillGrid(sea, grid, (i) => { isWater[i] = 1; h[i] = -0.4; });
for (const { r: w } of DGM ? [] : water) { // DGM1 already holds each river's surveyed level (and the Neckar's weirs)
  const idx: number[] = [];
  fillGrid(w, grid, (i) => idx.push(i));
  if (!idx.length) continue;
  const level = Math.max(0, Math.min(...idx.map((i) => h[i])) - 0.3);
  for (const i of idx) { if (!isWater[i]) h[i] = level; isWater[i] = 2; }
}
for (let i = 0; i < n; i++) if (!isWater[i]) h[i] = Math.max(h[i], 0.8);
// Preset softBanks (regions whose only terrain is Copernicus: sources unset): smooth river surfaces (the DSM
// staircases across a narrow river) and blend bank terrain toward the water level over ~30 m so the bank is a
// slope, not a cliff. Not for "tlv"/"zg3d", whose ground stays as it was.
if (SOFT_BANKS) {
  // river smoothing: mean of water neighbours within ~30 m, twice (removes DSM staircase, keeps the river's fall)
  const inside = new Uint8Array(n);
  for (const w of water) {
    if (!w.river) continue;
    const idx: number[] = [];
    fillGrid(w.r, grid, (i) => idx.push(i));
    if (!idx.length) continue;
    for (const i of idx) inside[i] = 1;
    const r = Math.max(1, Math.round(30 / STEP));
    for (let pass = 0; pass < 2; pass++) {
      const next = idx.map((i) => {
        const ix = i % grid.nx, iy = (i - ix) / grid.nx;
        let s = 0, c = 0;
        for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
          const x = ix + dx, y = iy + dy, j = y * grid.nx + x;
          if (x >= 0 && y >= 0 && x < grid.nx && y < grid.ny && inside[j]) { s += h[j]; c++; }
        }
        return s / c;
      });
      idx.forEach((i, k) => (h[i] = next[k]));
    }
    for (const i of idx) inside[i] = 0;
  }
  // bank transition: land cells within ~30 m of water blend toward the nearest water level
  const BANK = Math.max(1, Math.round(30 / STEP));
  const bankDist = new Float32Array(n).fill(Infinity);
  const bankLevel = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (!isWater[i]) continue;
    const ix = i % grid.nx, iy = (i - ix) / grid.nx;
    for (let dy = -BANK; dy <= BANK; dy++) for (let dx = -BANK; dx <= BANK; dx++) {
      const x = ix + dx, y = iy + dy;
      if (x < 0 || y < 0 || x >= grid.nx || y >= grid.ny) continue;
      const j = y * grid.nx + x;
      if (isWater[j]) continue;
      const d = Math.hypot(dx, dy);
      if (d < bankDist[j]) { bankDist[j] = d; bankLevel[j] = h[i]; }
    }
  }
  let blended = 0;
  for (let i = 0; i < n; i++) {
    if (isWater[i] || bankDist[i] >= BANK) continue;
    const t = bankDist[i] / BANK; // 0 at water edge, 1 at BANK distance
    const s = t * t * (3 - 2 * t); // smoothstep: blend from water level to terrain
    const v = bankLevel[i] + (h[i] - bankLevel[i]) * s;
    if (Math.abs(v - h[i]) > 0.05) blended++;
    h[i] = v;
  }
  console.log(`  bank smoothing: ${blended} land nodes blended near water`);
}
// GUGiK NMT has no water surface: it is interpolated across a lake from its shores, wavy by half a metre and more,
// which the hillshade draws as a sculpted bottom. Still water gets one level, its lowest tenth (below the shores);
// a river area the mean of its own nodes within ~15 m, twice (no waves, its fall kept).
if (region.sources === "gugik") {
  const inside = new Uint8Array(n);
  for (const w of water) {
    const idx: number[] = [];
    fillGrid(w.r, grid, (i) => idx.push(i));
    if (!idx.length) continue;
    if (!w.river) {
      const v = idx.map((i) => h[i]).sort((a, b) => a - b), level = v[Math.floor((v.length - 1) * 0.1)];
      for (const i of idx) h[i] = level;
      continue;
    }
    for (const i of idx) inside[i] = 1;
    for (let pass = 0; pass < 2; pass++) {
      const next = idx.map((i) => {
        const ix = i % grid.nx, iy = (i - ix) / grid.nx;
        let s = 0, c = 0;
        for (let dy = -5; dy <= 5; dy++) for (let dx = -5; dx <= 5; dx++) {
          const x = ix + dx, y = iy + dy, j = y * grid.nx + x;
          if (x >= 0 && y >= 0 && x < grid.nx && y < grid.ny && inside[j]) { s += h[j]; c++; }
        }
        return s / c;
      });
      idx.forEach((i, k) => (h[i] = next[k]));
    }
    for (const i of idx) inside[i] = 0;
  }
}

// GUGiK NMT is bare earth with every structure taken out, a short underpass's roof too: a road or track over a tunnel
// (OSM tunnel=yes; the way above is rarely tagged a bridge) would dip into the cutting it crosses and step out of it.
// Along each tunnel, between its portals, every cross-section is filled from crest to crest: walking out from the
// tunnel's axis on each side, over the flat road bed (and up to 8 m of verges) and up the cutting's wall to where the
// ground stops rising, the surface between the two crests becomes a straight slope from one to the other. Only ever
// raised (a tunnel under a hill keeps its hill), never past a crest; water is left alone.
if (region.sources === "gugik") {
  const h0 = h.slice(), at = (x: number, y: number) => {
    const fx = Math.min(grid.nx - 1.001, Math.max(0, (x - grid.x0) / STEP)), fy = Math.min(grid.ny - 1.001, Math.max(0, (y - grid.y0) / STEP));
    const ix = Math.floor(fx), iy = Math.floor(fy), ax = fx - ix, ay = fy - iy, i = iy * grid.nx + ix;
    return (h0[i] * (1 - ax) + h0[i + 1] * ax) * (1 - ay) + (h0[i + grid.nx] * (1 - ax) + h0[i + grid.nx + 1] * ax) * ay;
  };
  const step = STEP / 2;
  let tunnels = 0, cells = 0;
  for (const file of ["roads.json", "rails.json"]) {
    const f = join(RAW, name, file);
    if (!existsSync(f)) continue;
    for (const el of readJson(f).elements ?? []) {
      const t: Record<string, string> = el.tags ?? {};
      if (el.type !== "way" || t.tunnel !== "yes" || !el.geometry || el.geometry.length < 2 || t.location === "underground") continue;
      const l = geom(el.geometry), road = (t.highway ? roadWidth(t) : 5) / 2;
      let raised = 0;
      for (let s = 1; s < l.length; s++) {
        const [a, b] = [l[s - 1], l[s]], L = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (L < 0.5) continue;
        const ux = (b[0] - a[0]) / L, uy = (b[1] - a[1]) / L, nx = -uy, ny = ux;
        for (let al = 0; al <= L; al += step) {
          const px = a[0] + ux * al, py = a[1] + uy * al;
          /** the crest on one side: [height, distance from the axis] */
          const crest = (sg: number) => {
            let best = at(px, py), dist = 0;
            for (let d = step; d <= road + 20; d += step) {
              const v = at(px + nx * d * sg, py + ny * d * sg);
              if (v > best + 0.05) { best = v; dist = d; } else if (d > road + 8 && d - dist > 4.5) break; // past the verges
            }
            return [best, dist];
          };
          const [lv, ld] = crest(1), [rv, rd] = crest(-1);
          if (ld + rd < 2) continue;
          for (let d = -rd; d <= ld; d += step / 2) {
            const ix = Math.round((px + nx * d - grid.x0) / STEP), iy = Math.round((py + ny * d - grid.y0) / STEP);
            if (ix < 0 || iy < 0 || ix >= grid.nx || iy >= grid.ny) continue;
            const i = iy * grid.nx + ix, lid = rv + ((lv - rv) * (d + rd)) / (ld + rd);
            if (!isWater[i] && lid > h[i] + 0.3) { h[i] = lid; raised++; }
          }
        }
      }
      if (raised) { tunnels++; cells += raised; }
    }
  }
  console.log(`  tunnels: ${tunnels} with their cutting under them filled crest to crest (${cells} cells)`);
}

// track beds (DGM1: LGL, Bayern): on the 3 m grid, nodes beside a track in a cutting sit on the cutting wall, so the draped
// track zig-zags up and down. Every open-air track on the ground gets a smooth long profile (lowest DGM1 point
// across the bed every metre, running median 15 m, then mean 20 m); nodes within the bed + one grid step take it,
// blending back to the terrain over the next 4 m. Where beds run side by side at different levels, the two profiles
// blend linearly over RAMP m about the midline between them: a straight ramp along the tracks (a nearest-track-wins
// step jumps a whole grid cell from row to row and draws a sawtooth cliff). Last, within NEAR m of a track the ground
// rises or falls at most 1 m per metre from the beds: a survey's retaining wall beside the tracks becomes a 45°
// embankment running along them (on the 3 m grid a diagonal wall is a staircase, and the tracks on it wobble)
if (SURVEY) {
  const at = (x: number, y: number) => {
    const fx = Math.max(0, Math.min(grid.nx - 1.001, (x - grid.x0) / STEP)), fy = Math.max(0, Math.min(grid.ny - 1.001, (y - grid.y0) / STEP));
    const ix = Math.floor(fx), iy = Math.floor(fy), ax = fx - ix, ay = fy - iy, v = (a: number, b: number) => h[b * grid.nx + a];
    return (v(ix, iy) * (1 - ax) + v(ix + 1, iy) * ax) * (1 - ay) + (v(ix, iy + 1) * (1 - ax) + v(ix + 1, iy + 1) * ax) * ay;
  };
  const FLAT = 2.7 + STEP, BLEND = 4, RAMP = 2 * STEP + 1, NEAR = 15;
  const near = new Uint8Array(n);
  const best = new Float32Array(n).fill(Infinity), target = new Float32Array(n), who = new Int32Array(n).fill(-1);
  const best2 = new Float32Array(n).fill(Infinity), target2 = new Float32Array(n); // the nearest other track
  let tracks = 0;
  for (const f of features) {
    if (f.k !== "rail" || f.y || f.b || !f.l || f.l.length < 2) continue;
    // resample every metre: position, direction, profile
    const pts: P2[] = [], cum: number[] = [];
    for (let i = 1; i < f.l.length; i++) {
      const a = f.l[i - 1], b = f.l[i], L = Math.hypot(b[0] - a[0], b[1] - a[1]);
      for (let s = 0; s < L; s += 1) { pts.push([a[0] + ((b[0] - a[0]) * s) / L, a[1] + ((b[1] - a[1]) * s) / L]); cum.push((cum.at(-1) ?? -1) + 1); }
    }
    pts.push(f.l.at(-1)!);
    if (pts.length < 4) continue;
    const raw = pts.map((p, k) => {
      const q = pts[Math.min(pts.length - 1, k + 1)], o = pts[Math.max(0, k - 1)], dx = q[0] - o[0], dy = q[1] - o[1], L = Math.hypot(dx, dy) || 1;
      return Math.min(...[-1.5, 0, 1.5].map((c) => at(p[0] - (dy / L) * c, p[1] + (dx / L) * c)));
    });
    const win = (r: number, fn: (v: number[]) => number, src: number[]) =>
      src.map((_, k) => fn(src.slice(Math.max(0, k - r), Math.min(src.length, k + r + 1))));
    const med = win(7, (v) => [...v].sort((a, b) => a - b)[v.length >> 1], raw);
    const prof = win(10, (v) => v.reduce((a, b) => a + b, 0) / v.length, med);
    tracks++;
    // nodes near each 1 m piece take the profile there
    const R = FLAT + BLEND, RN = Math.max(R, NEAR);
    for (let k = 1; k < pts.length; k++) {
      const a = pts[k - 1], b = pts[k], dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1e-9;
      const gx0 = Math.max(0, Math.floor((Math.min(a[0], b[0]) - R - grid.x0) / STEP)), gx1 = Math.min(grid.nx - 1, Math.ceil((Math.max(a[0], b[0]) + R - grid.x0) / STEP));
      const gy0 = Math.max(0, Math.floor((Math.min(a[1], b[1]) - R - grid.y0) / STEP)), gy1 = Math.min(grid.ny - 1, Math.ceil((Math.max(a[1], b[1]) + R - grid.y0) / STEP));
      for (let iy = gy0; iy <= gy1; iy++) for (let ix = gx0; ix <= gx1; ix++) {
        const x = grid.x0 + ix * STEP, y = grid.y0 + iy * STEP, i = iy * grid.nx + ix;
        if (isWater[i]) continue;
        const u = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / L2)), d = Math.hypot(x - a[0] - u * dx, y - a[1] - u * dy);
        if (d < RN) near[i] = 1;
        if (d >= R) continue;
        const t = prof[k - 1] + (prof[k] - prof[k - 1]) * u;
        if (who[i] === tracks) { if (d < best[i]) { best[i] = d; target[i] = t; } }
        else if (d < best[i]) { if (who[i] >= 0) { best2[i] = best[i]; target2[i] = target[i]; } who[i] = tracks; best[i] = d; target[i] = t; }
        else if (d < best2[i]) { best2[i] = d; target2[i] = t; }
      }
    }
  }
  let moved = 0;
  for (let i = 0; i < n; i++) {
    if (best[i] === Infinity) continue;
    const t = best[i] <= FLAT ? 1 : 1 - (best[i] - FLAT) / BLEND, s = t * t * (3 - 2 * t);
    const w2 = best2[i] === Infinity ? 0 : 0.5 * Math.max(0, 1 - (best2[i] - best[i]) / RAMP);
    const v = h[i] + (target[i] + (target2[i] - target[i]) * w2 - h[i]) * s;
    if (Math.abs(v - h[i]) > 0.05) moved++;
    h[i] = v;
  }
  // slope limit near the tracks (chamfer sweeps, beds fixed): |h(i) - h(j)| <= distance(i, j) m
  const fixedBed = (i: number) => best[i] <= FLAT || isWater[i] || !near[i];
  const NB: Array<[number, number, number]> = [[-1, 0, STEP], [-1, -1, STEP * Math.SQRT2], [0, -1, STEP], [1, -1, STEP * Math.SQRT2]];
  let limited = 0;
  for (let round = 0; round < 2; round++) for (const dir of [1, -1]) {
    for (let a = 0; a < grid.ny; a++) {
      const iy = dir > 0 ? a : grid.ny - 1 - a;
      for (let b = 0; b < grid.nx; b++) {
        const ix = dir > 0 ? b : grid.nx - 1 - b, i = iy * grid.nx + ix;
        if (fixedBed(i)) continue;
        for (const [dx, dy, d] of NB) {
          const jx = ix + dx * dir, jy = iy + dy * dir;
          if (jx < 0 || jy < 0 || jx >= grid.nx || jy >= grid.ny) continue;
          const j = jy * grid.nx + jx;
          if (!near[j]) continue;
          const v = Math.min(h[j] + d, Math.max(h[j] - d, h[i]));
          if (v !== h[i]) { h[i] = v; limited++; }
        }
      }
    }
  }
  console.log(`  track beds: ${tracks} open-air track(s) levelled, ${moved} grid nodes moved, ${limited} slope limits near them`);
}

// orthometric -> ellipsoid -> ENU up (Earth curvature drops the ellipsoid below the tangent plane)
for (let iy = 0; iy < grid.ny; iy++) for (let ix = 0; ix < grid.nx; ix++) {
  const x = grid.x0 + ix * STEP, y = grid.y0 + iy * STEP, i = iy * grid.nx + ix;
  h[i] = h[i] + GEOID - (x * x + y * y) / (2 * R_EARTH);
}

writeFileSync(join(out, "height.bin"), Buffer.from(h.buffer));
writeFileSync(join(out, "meta.json"), JSON.stringify({ ...grid, step: STEP }));
// bridge decks: heights at both ends, joints between bridge ways interpolated (bridges.ts)
// off the grid: unknown (clamping to the edge gave decks the height of a hillside kilometres away)
const sample = (x: number, y: number) => {
  const fx = (x - grid.x0) / STEP, fy = (y - grid.y0) / STEP;
  if (fx < 0 || fy < 0 || fx > grid.nx - 1.001 || fy > grid.ny - 1.001) return null;
  const ix = Math.floor(fx), iy = Math.floor(fy), ax = fx - ix, ay = fy - iy, i = iy * grid.nx + ix;
  return (h[i] * (1 - ax) + h[i + 1] * ax) * (1 - ay) + (h[i + grid.nx] * (1 - ax) + h[i + grid.nx + 1] * ax) * ay;
};
// preset bridgeDetail / bridgeAbutments: an OSM bridge often ends short of its abutment, over the gap the terrain model leaves under
// the bridge, so the road dips before the deck. Each abutment end (not a joint between bridge ways) runs on along
// its direction to where the embankment tops out: the first point within 0.3 m of the highest terrain in the
// next 15 m, at least 1 m (bridges.ts deckHeight, carried).
if (ABUTMENTS) {
  const endUse = new Map<number, number>();
  for (const w of graph) if (w.bridge) for (const n of [w.nodes[0], w.nodes.at(-1)!]) endUse.set(n, (endUse.get(n) ?? 0) + 1);
  let n = 0, total = 0;
  for (const w of graph) {
    if (!w.bridge || w.l.length < 2 || w.nodes.length !== w.l.length) continue;
    w.ext = ([0, 1] as const).map((i) => {
      if ((endUse.get(i ? w.nodes.at(-1)! : w.nodes[0]) ?? 0) > 1) return 0;
      const prof = Array.from({ length: 16 }, (_, s) => { const p = carried(w.l, i, s); return sample(p[0], p[1]) ?? NaN; }); // NaN: off the grid
      if (!prof.some(Number.isFinite)) return 0;
      const top = Math.max(...prof.filter(Number.isFinite)), s0 = prof.findIndex((v) => v >= top - 0.3);
      n++; total += s0;
      return Math.max(1, s0 + 0.5);
    }) as [number, number];
  }
  console.log(`  bridge ends carried to their abutments: ${n}, ${(total / Math.max(1, n)).toFixed(1)} m on average`);
}
// tunnel ends (ground.json has no tunnels; the raw roads/rails files do): decks running into a tunnel
const portals = new Set<number>();
for (const f of ["roads.json", "rails.json"]) {
  if (!existsSync(join(RAW, name, f))) continue;
  for (const e of readJson(join(RAW, name, f)).elements) if (e.tags?.tunnel === "yes" && e.nodes?.length) portals.add(e.nodes[0]).add(e.nodes.at(-1));
}
// LoD2 roofs under the bridge decks (lgl, bayern): a deck never runs through a low roof below it (bridges.ts clearRoofs)
let roofs: ((x: number, y: number) => number) | undefined;
if (SURVEY && graph.some((w) => w.bridge)) {
  const G = 10, grid = new Map<string, number[][]>();
  const near = new Set<string>(); // only the 10 m cells round a bridge are indexed
  for (const w of graph) if (w.bridge) for (let i = 1; i < w.l.length; i++) {
    const [a, b] = [w.l[i - 1], w.l[i]], n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 5);
    for (let j = 0; j <= n; j++) {
      const x = a[0] + ((b[0] - a[0]) * j) / n, y = a[1] + ((b[1] - a[1]) * j) / n;
      for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) near.add(`${Math.floor(x / G) + dx}_${Math.floor(y / G) + dy}`);
    }
  }
  for (const f of survey.lod2Files(area.bbox)) for (const b of parseLod2(f.xml, area.bbox, region.geoidM)) for (let i = 0; i < b.roof.length; i += 9) {
    const t = b.roof.slice(i, i + 9);
    for (let gx = Math.floor(Math.min(t[0], t[3], t[6]) / G); gx <= Math.floor(Math.max(t[0], t[3], t[6]) / G); gx++)
      for (let gy = Math.floor(Math.min(t[1], t[4], t[7]) / G); gy <= Math.floor(Math.max(t[1], t[4], t[7]) / G); gy++) {
        const k = `${gx}_${gy}`;
        if (!near.has(k)) continue;
        if (!grid.has(k)) grid.set(k, []);
        grid.get(k)!.push(t);
      }
  }
  roofs = (x, y) => {
    let top = -Infinity;
    for (const [ax, ay, az, bx, by, bz, cx, cy, cz] of grid.get(`${Math.floor(x / G)}_${Math.floor(y / G)}`) ?? []) {
      const d = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
      if (Math.abs(d) < 1e-9) continue;
      const l1 = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / d, l2 = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / d, l3 = 1 - l1 - l2;
      if (l1 >= 0 && l2 >= 0 && l3 >= 0) top = Math.max(top, l1 * az + l2 * bz + l3 * cz);
    }
    return top;
  };
}
const ends = bridgeEnds(graph, sample, portals, roofs);
for (const [id, e] of ends) { const f = deckFeatures.get(id); if (f) f.e = e; }
writeFileSync(join(out, "bridge-ends.json"), JSON.stringify(Object.fromEntries(ends)));
// watercourses: rivers, streams, canals, ditches and drains above ground, at their OSM width or the usual one
if (WATER_DETAIL && existsSync(join(RAW, name, "osm-water.json"))) {
  const WIDTH: Record<string, number> = { river: 6, canal: 5, stream: 2, ditch: 1.2, drain: 1 };
  let n = 0;
  for (const el of readJson(join(RAW, name, "osm-water.json")).elements) {
    const t = el.tags ?? {};
    if (el.type !== "way" || !el.geometry || el.geometry.length < 2 || (t.tunnel && t.tunnel !== "no") || t.location === "underground") continue;
    const w = Number(String(t.width ?? "").replace(",", ".")), l = simplifyLine(geom(el.geometry), 0.3);
    features.push({ k: "stream", l, w: r1(w > 0.3 && w < 60 ? w : WIDTH[t.waterway] ?? 1.5) });
    n++;
  }
  console.log(`  watercourses: ${n}`);
}
// parking lots: their stall lines (the cars on them: scene.ts)
if (PARKED && existsSync(join(RAW, name, "osm-parking.json"))) {
  const { lines } = parkLayout(readJson(join(RAW, name, "osm-parking.json")), (lon, lat) => toEnu(lon, lat));
  for (const l of lines) features.push({ k: "stalls", r: l.rings.map((r) => r.map(([x, y]) => [r1(x), r1(y)] as P2)) });
  console.log(`  parking: stall lines on ${lines.length} lots`);
}
// playgrounds: sandpits and the rubber pads under the equipment (the equipment itself: scene.ts)
if (PLAYGROUNDS && existsSync(join(RAW, name, "osm-play.json"))) {
  const { sand, pads } = playLayout(readJson(join(RAW, name, "osm-play.json")), (lon, lat) => toEnu(lon, lat));
  for (const r of sand) features.push({ k: "sandpit", r: [r.map(([x, y]) => [r1(x), r1(y)] as P2)] });
  for (const p of pads) features.push({ k: "playpad", r: [p.r.map(([x, y]) => [r1(x), r1(y)] as P2)], v: p.v });
  console.log(`  playgrounds: ${sand.length} sandpits, ${pads.length} safety pads`);
}
// lawns and gardens where the orthophoto is green, a feature per 128 m block (the area and ~700 m round it)
if (LAWNS) {
  const m = 0.006, box = [S - m, W - m, N + m, E + m], c = [[box[0], box[1]], [box[0], box[3]], [box[2], box[1]], [box[2], box[3]]].map(([la, lo]) => toPuwg(la, lo));
  const pbox = [Math.min(...c.map((q) => q[0])), Math.min(...c.map((q) => q[1])), Math.max(...c.map((q) => q[0])), Math.max(...c.map((q) => q[1]))];
  const blocks = await lawns(orthoChunks(box), pbox, (e, n) => { const [la, lo] = fromPuwg(e, n), [x, y] = toEnu(lo, la); return [r1(x), r1(y)]; });
  for (const r of blocks) features.push({ k: "lawn", r });
  console.log(`  lawns: ${blocks.length} blocks, ${blocks.reduce((a, b) => a + b.length, 0)} outlines from the orthophoto`);
}
// tennis courts: windscreens round each group of courts (courts.ts; 3D in scene.ts)
if (PITCH_MARKINGS) {
  const s = screenLines(features.filter((f) => f.k === "pitch" && f.v === 2).map((f) => f.r![0]));
  features.push(...s);
  console.log(`  tennis windscreens: ${s.length}`);
}
// preset gardens: the buildings of the LoD2 model, read once for the allotments and the house gardens
if (GARDENS) {
  const dwellings: Array<{ fp: P2[]; fn: string }> = [];
  for (const f of survey.lod2Files(area.bbox)) for (const b of parseLod2(f.xml, area.bbox, region.geoidM)) dwellings.push({ fp: b.footprint, fn: b.fn });
  // allotments plot by plot (allotments.ts)
  const lots = allotmentLayout(features, dwellings.map((d) => d.fp));
  for (const f of lots) features.push(f);
  console.log(`  allotments: ${lots.filter((f) => f.k === "beds").length} plots, ${lots.filter((f) => f.k === "shed").length} sheds`);
  // house gardens: hedges and fences along the property lines of the parcels dwellings stand on (gardens.ts)
  if (existsSync(parcelsFile(name))) {
    const cs = [[S, W], [S, E], [N, W], [N, E]].map(([la, lo]) => toEnu(lo, la));
    const box = [Math.min(...cs.map((c) => c[0])), Math.min(...cs.map((c) => c[1])), Math.max(...cs.map((c) => c[0])), Math.max(...cs.map((c) => c[1]))];
    const lines = gardenLines(readJson(parcelsFile(name)).parcels, dwellings, features, toEnu, box);
    for (const f of lines) features.push(f);
    console.log(`  gardens: ${lines.filter((f) => f.k === "hedge").length} hedges, ${lines.filter((f) => f.k === "fence").length} fences, ${lines.reduce((q, f) => q + (f.k === "bushes" ? f.g!.length / 5 : 0), 0)} bushes, ${lines.filter((f) => f.k === "gpath").length} front paths`);
  } else console.log(`  gardens: no ALKIS parcels (run fetch for them): no house gardens`);
}
// undeclared farmland (no FIONA field): fields from the ALKIS parcels inside it. Field tracks are parcels of their own,
// so fields end at the tracks. Württemberg's inherited strips are 10–20 m wide; one farmer works several side by side,
// so neighbouring parcels of similar direction merge into one field 50–150 m across its rows, one crop each
// (STRIP_CROPS). Parcels under a FIONA field are left to it. Without parcels: strips along the farmland's long side.
if (CROPS && (farmland.length || vineland.length)) {
  let nf = 0, np = 0;
  if (existsSync(parcelsFile(name))) {
    const bbox = (r: P2[]) => [Math.min(...r.map((p) => p[0])), Math.min(...r.map((p) => p[1])), Math.max(...r.map((p) => p[0])), Math.max(...r.map((p) => p[1]))];
    const within = (rs: P2[][]) => { const bs = rs.map(bbox); return (c: P2) => rs.some((f, i) => c[0] >= bs[i][0] && c[0] <= bs[i][2] && c[1] >= bs[i][1] && c[1] <= bs[i][3] && inRing(c, f)); };
    const inFarm = within(farmland), inVine = within(vineland);
    const fiona = existsSync(fieldsFile(name)) ? (readJson(fieldsFile(name)) as Fields).fields.map(([, flat]) => { const q: P2[] = []; for (let i = 0; i < flat.length; i += 2) q.push(toEnu(flat[i], flat[i + 1])); return q; }) : [];
    const inFiona = within(fiona);
    type Lot = { id: string; r: P2[]; a: number; A: number; c: P2; g: number; vine: boolean };
    const lots: Lot[] = [];
    for (const [id, , flat] of readJson(parcelsFile(name)).parcels as Array<[string, number, number[]]>) {
      const ring: P2[] = [];
      for (let i = 0; i < flat.length; i += 2) ring.push(toEnu(flat[i], flat[i + 1]));
      let A = 0, P = 0, cx = 0, cy = 0;
      ring.forEach(([x, y], i) => { const [u, v] = ring[(i + 1) % ring.length], c = x * v - u * y; A += c; cx += (x + u) * c; cy += (y + v) * c; P += Math.hypot(u - x, v - y); });
      const c: P2 = [cx / (3 * A), cy / (3 * A)], vine = inVine(c);
      // tiny, or a track (thin: 2·area/perimeter < 6 m); vineyard parcels are often narrow strips: < 80 m², < 3.6 m
      if (Math.abs(A) / 2 < (vine ? 80 : 300) || Math.abs(A) / P < (vine ? 1.8 : 3)) continue;
      if (!(vine || inFarm(c)) || inFiona(c)) continue;
      lots.push({ id, r: ring, a: longSide(simplifyRing(ring, 0.3)), A: Math.abs(A) / 2, c, g: -1, vine });
    }
    // neighbours: parcels sharing a vertex (ALKIS parcels share their corners exactly)
    const byVertex = new Map<string, number[]>(), vk = ([x, y]: P2) => `${Math.round(x * 2)},${Math.round(y * 2)}`;
    lots.forEach((l, i) => { for (const p of l.r) { const k = vk(p), q = byVertex.get(k) ?? byVertex.set(k, []).get(k)!; if (q[q.length - 1] !== i) q.push(i); } });
    const nbrs = lots.map((l, i) => { const s = new Set<number>(); for (const p of l.r) for (const j of byVertex.get(vk(p))!) if (j !== i) s.add(j); return [...s]; });
    const hid = (id: string, k: number) => { let x = 2166136261; for (const ch of id + k) x = Math.imul(x ^ ch.charCodeAt(0), 16777619); return (x >>> 0) / 4294967296; };
    const groups: number[][] = [];
    for (const seed of lots.map((_, i) => i).sort((i, j) => lots[j].A - lots[i].A)) {
      if (lots[seed].g >= 0) continue;
      const a = lots[seed].a, width = 50 + hid(lots[seed].id, 1) * 100, tOf = ([x, y]: P2) => -x * Math.sin(a) + y * Math.cos(a);
      let t0 = Math.min(...lots[seed].r.map(tOf)), t1 = Math.max(...lots[seed].r.map(tOf));
      const g = [seed], q = [seed]; lots[seed].g = groups.length;
      while (q.length) for (const j of nbrs[q.shift()!]) {
        const l = lots[j]; if (l.g >= 0 || l.vine !== lots[seed].vine || Math.abs(Math.sin(l.a - a)) > 0.26) continue; // within 15° of the seed's rows
        const u0 = Math.min(t0, ...l.r.map(tOf)), u1 = Math.max(t1, ...l.r.map(tOf));
        if (u1 - u0 > width) continue;
        t0 = u0; t1 = u1; l.g = groups.length; g.push(j); q.push(j);
      }
      groups.push(g);
    }
    for (const g of groups) {
      const head = lots[g[0]];
      const u = g.length === 1 ? [[head.r]] : (() => { const ps = g.map((i) => [lots[i].r] as polygonClipping.Polygon); return polygonClipping.union(ps[0], ...ps.slice(1)) as P2[][][]; })();
      let k = hid(head.id, 2), crop: (typeof CROP_NAMES)[number] = head.vine ? "vines" : STRIP_CROPS[0][0];
      if (!head.vine) for (const [cr, share] of STRIP_CROPS) { if (k < share) { crop = cr; break; } k -= share; }
      for (const poly of u) {
        const r = simplifyRing(poly[0].slice(0, poly[0][0][0] === poly[0][poly[0].length - 1][0] && poly[0][0][1] === poly[0][poly[0].length - 1][1] ? -1 : undefined), 0.3);
        if (r.length < 4) continue;
        const f: Feature = { k: "crop", r: [r.map(([x, y]) => [Math.round(x * 100) / 100, Math.round(y * 100) / 100] as P2)], v: CROP_NAMES.indexOf(crop), p: Math.round(longSide(r) * 1000) / 1000, n: Math.floor(hid(head.id, 3) * 100) }; // machines too: parcels under a FIONA field were left to it
        features.push(f);
        if (head.vine) osmVines.push(f);
        nf++;
      }
    }
    np = lots.length;
  } else for (const r of farmland) { const st = farmStrips(r); features.push(...st); nf += st.length; }
  console.log(`  undeclared farmland: ${farmland.length} areas, ${np} parcels -> ${nf} fields (${osmVines.length} vine fields in ${vineland.length} OSM vineyards)`);
}
// farm fields by crop (FIONA): over the OSM farmland, rows along each field's long side, vines down the fall line
if (CROPS && existsSync(fieldsFile(name))) {
  const fs = (readJson(fieldsFile(name)) as Fields).fields;
  const at = (x: number, y: number) => {
    const i = Math.round((x - grid.x0) / STEP), j = Math.round((y - grid.y0) / STEP);
    return i >= 0 && j >= 0 && i < grid.nx && j < grid.ny ? h[j * grid.nx + i] : NaN;
  };
  const [bx0, by0, bx1, by1] = (() => { const cs = [[S, W], [S, E], [N, W], [N, E]].map(([la, lo]) => toEnu(lo, la)); return [Math.min(...cs.map((c) => c[0])), Math.min(...cs.map((c) => c[1])), Math.max(...cs.map((c) => c[0])), Math.max(...cs.map((c) => c[1]))]; })();
  let n = 0;
  const vines: { f: Feature; c: P2; w: number; a: number }[] = [];
  for (const [code, flat] of fs) {
    const ring: P2[] = [];
    for (let i = 0; i < flat.length; i += 2) ring.push(toEnu(flat[i], flat[i + 1]));
    if (ring.every(([x, y]) => x < bx0 - 300 || x > bx1 + 300 || y < by0 - 300 || y > by1 + 300)) continue;
    const r = simplifyRing(ring, 0.3);
    if (r.length < 4) continue;
    const v = cropOf(code);
    let a = longSide(r);
    if (CROP_NAMES[v] === "vines") { const f = fallLine(r, at); if (f !== null) a = f; }
    const hash = (Math.imul(Math.round(r[0][0] * 10), 73856093) ^ Math.imul(Math.round(r[0][1] * 10), 19349663)) >>> 0;
    const f: Feature = { k: "crop", r: [r], v, p: Math.round(a * 1000) / 1000, n: hash % 100 };
    features.push(f);
    if (CROP_NAMES[v] === "vines") vines.push({ f, c: [r.reduce((q, p) => q + p[0], 0) / r.length, r.reduce((q, p) => q + p[1], 0) / r.length], w: Math.abs(r.reduce((q, p, i) => { const o = r[(i + 1) % r.length]; return q + p[0] * o[1] - o[0] * p[1]; }, 0)) / 2, a });
    n++;
  }
  // the OSM vineyards themselves (under their fields: the strips no field covers): rows down their fall line
  for (const f of features) if (f.k === "vineyard" && f.r?.[0]) { const a = fallLine(f.r[0], at); if (a !== null) f.p = Math.round(a * 1000) / 1000; }
  for (const f of osmVines) { // the OSM vineyards' own fields: down the fall line like FIONA's
    const r = f.r![0], a = fallLine(r, at) ?? f.p!;
    f.p = Math.round(a * 1000) / 1000;
    vines.push({ f, c: [r.reduce((q, p) => q + p[0], 0) / r.length, r.reduce((q, p) => q + p[1], 0) / r.length], w: Math.abs(r.reduce((q, p, i) => { const o = r[(i + 1) % r.length]; return q + p[0] * o[1] - o[0] * p[1]; }, 0)) / 2, a });
  }
  // neighbouring vine parcels whose fall lines differ by a few degrees beat against each other (moiré): rows take the
  // area-weighted mean direction of the vines within 60 m (doubled angles: a row has no direction), snapped to 4°
  const SNAP = (4 * Math.PI) / 180, cell = new Map<string, number[]>(), key = (x: number, y: number) => `${Math.floor(x / 60)},${Math.floor(y / 60)}`;
  vines.forEach((q, i) => { const k = key(...q.c); (cell.get(k) ?? cell.set(k, []).get(k)!).push(i); });
  for (const q of vines) {
    let sx = 0, sy = 0;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (const j of cell.get(key(q.c[0] + dx * 60, q.c[1] + dy * 60)) ?? []) {
      const o = vines[j]; if (Math.hypot(o.c[0] - q.c[0], o.c[1] - q.c[1]) > 60) continue;
      sx += o.w * Math.cos(2 * o.a); sy += o.w * Math.sin(2 * o.a);
    }
    q.f.p = Math.round((Math.round(Math.atan2(sy, sx) / 2 / SNAP) * SNAP) * 1000) / 1000;
  }
  console.log(`  crops: ${n} fields (FIONA ${(readJson(fieldsFile(name)) as Fields).year})`);
}
// field rims: no grass verge along an edge a field shares with a neighbouring field of the same look (f.e: the edges
// of f.r[0] without one; page/crops.ts drawCrop). Shared: most points along the edge lie within 1.2 m of such a field's edge.
if (CROPS) {
  const crops = features.filter((f) => f.k === "crop" && f.r?.[0] && f.v !== undefined);
  const look = crops.map((f) => cropLook(f.v!, f.n ?? 0)), G = 20, cell = new Map<string, number[]>();
  const segs: Array<[number, number, number, number, number]> = [];
  crops.forEach((f, i) => f.r![0].forEach((a, j, r) => {
    const b = r[(j + 1) % r.length], s = segs.push([a[0], a[1], b[0], b[1], i]) - 1;
    for (let gx = Math.floor((Math.min(a[0], b[0]) - 2) / G); gx <= Math.floor((Math.max(a[0], b[0]) + 2) / G); gx++)
      for (let gy = Math.floor((Math.min(a[1], b[1]) - 2) / G); gy <= Math.floor((Math.max(a[1], b[1]) + 2) / G); gy++)
        (cell.get(`${gx},${gy}`) ?? cell.set(`${gx},${gy}`, []).get(`${gx},${gy}`)!).push(s);
  }));
  const near = (x: number, y: number, i: number) => (cell.get(`${Math.floor(x / G)},${Math.floor(y / G)}`) ?? []).some((s) => {
    const [ax, ay, bx, by, k] = segs[s]; if (k === i || look[k] !== look[i]) return false;
    const dx = bx - ax, dy = by - ay, t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(ax + dx * t - x, ay + dy * t - y) < 1.2;
  });
  let shared = 0;
  crops.forEach((f, i) => {
    const r = f.r![0], e: number[] = [];
    r.forEach((a, j) => {
      const b = r[(j + 1) % r.length];
      if ([0.1, 0.3, 0.5, 0.7, 0.9].filter((t) => near(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, i)).length >= 4) e.push(j);
    });
    if (e.length) { f.e = e; shared += e.length; }
  });
  console.log(`  field rims: ${shared} shared edges without one`);
}
writeFileSync(join(out, "features.json"), JSON.stringify(features));
let lo = Infinity, hi = -Infinity;
for (const v of h) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
console.log(`  terrain ${grid.nx}×${grid.ny} @ ${STEP} m, up ${lo.toFixed(1)}…${hi.toFixed(1)} m -> ${out}`);
