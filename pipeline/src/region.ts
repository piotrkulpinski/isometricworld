/**
 * What a region is: the types of everything a region's folder (regions/<id>/) holds, and the helpers its files are
 * written with. Pure data, shared by the pipeline and the web viewer; imports nothing but types.
 *
 * A REGION is one flat map: one orthographic camera in a local East-North-Up frame at its origin, one tile pyramid
 * (regions/<id>/ on R2). A flat map is accurate to ~1° of building lean at 100 km from its origin, so a region can
 * hold all cities within ~150 km and you scroll between them. Far-apart cities get their own region.
 *
 * A CITY is a named view into a region: /<city-slug> opens the region centred on it.
 *
 * A region's folder:
 *   region.ts       the map (Region), its cities and what the site says about it (RegionSite)   → places.ts
 *   areas.ts        the bboxes the pipeline fetches, renders and paints                          → areas.ts
 *   shots.ts        camera shots of its clips (film.ts) and QA screenshots (tour.ts)             (optional)
 *   paint.ts        what the painter is told about it (paint.ts)                                 (painted regions)
 *   osm-fixes.json  what OSM gets wrong there (osmfix.ts)                                        (optional)
 * and one line in regions/index.ts. Nothing else in the repository names a region.
 */
import type { SourceId } from "./sources.ts";
import type { StyleName, StylePreset } from "./styles.ts";

export interface Region {
  title: string;
  /**
   * A region drawn on another region's grid (`gridOf`: same origin, heading and heights, so that region's areas,
   * renders and paintings serve it unchanged). REGION=<this id> on any CLI gives it the grid region's areas whose
   * names match the regex `areas` (areas.ts): Kraków's city map out of the Wieliczka region's Kraków areas.
   */
  gridOf?: string;
  areas?: string;
  /** ENU origin. Fixed forever once tiles exist: changing it moves every tile of the region. */
  origin: { lat: number; lon: number; h: number };
  /** Compass bearing the camera looks toward (pick it diagonal to the main street grid). */
  headingDeg: number;
  /** OSM country (name:en of the admin_level=2 area) and municipality names (admin_level=8) for the border overlay; "Name@9"
   *  takes only that name's relation at that admin_level. */
  country: string;
  municipalities: string[];
  /** admin_level values of the border overlay's municipalities (default ["8"]; a city-county like Stuttgart is 6). */
  adminLevels?: string[];
  /**
   * Where `boundaries` reads the borders: Overpass (default), or the region's `osmExtract`. The extract only
   * holds what Geofabrik cut: use it when every municipality lies well inside it (Croatia for Zagreb).
   */
  boundariesFrom?: "overpass" | "extract";
  /**
   * Place names over the map when zoomed in (web map.ts; export.ts writes them, on the terrain, to data/labels):
   * `districts` the city's districts, OSM boundaries at `level` inside the city `in` (boundaries.ts fetches them),
   * named at their widest point; `sights` [name, lat, lon] (OSM positions), shown closer in. Off the map: left out.
   */
  labels?: { districts?: { level: string; in: string }; sights?: Array<[string, number, number]> };
  /**
   * Airliners on final approach drawn over the map (optional): runway threshold, true heading,
   * threshold ellipsoid height (default 0) and the stretch drawn in metres before the threshold
   * (default 22000 → 7000; negative = past it, on the runway), and optionally braking after touchdown (m/s²;
   * default none: the plane rolls on at approach speed). web/src/scripts/sky.ts.
   */
  airport?: {
    lat: number; lon: number; runwayHeadingDeg: number; h?: number; from?: number; to?: number; brake?: number;
    /**
     * Ground traffic (web/src/scripts/airport.ts): bbox [s, w, n, e] of the OSM taxi network that export
     * writes to data/airport.<hash>.json, and the stand refs jets park at (regex). Then airliners land, taxi
     * to a stand, push back and take off from the threshold end of the same runway instead of fading out.
     */
    ground?: { bbox: [number, number, number, number]; stands: string };
  };
  /**
   * Local rolling stock for the animated trains (export.ts exportTrains, web/src/scripts/trains.ts). Unset: route=tram
   * lines run as Stadtbahn (kind 0) in Stuttgart's SSB and DB looks. "zet": route=tram lines are street trams
   * (kind 4: ZET TMK 2200 and ČKD T4 sets at city speeds), mainline trains in HŽPP colours, and the funiculars
   * (railway=funicular, no route relation) shuttle their cars (kind 5). `night`: refs of night-only lines, left
   * out (the map shows the day); `interval`: minutes between trams of a line (default `tramInterval`).
   * `mainline`: where route relations are single trains rather than lines (HŽPP: "Vlak 983"), refs matching `line`
   * are lines running every `every` min, the others single trains `single` min apart (a few a day: rarely seen).
   * "tbilisi": the metro (route=subway, kind 0, `interval` per line), mainline trains in Georgian Railway colours and
   * the funicular, two cars on one track with a passing loop (kind 6).
   */
  rail?: {
    /** a module of web/src/scripts/stock/ ("zet", "mpk", "tbilisi", "stib") */
    stock: string; tramInterval?: number; interval?: Record<string, number>; night?: string[];
    mainline?: { line: string; every: number; single: number };
  };
  /** Squares the pigeon flocks wheel over (web/src/scripts/sky.ts Pigeons), lat/lon; Tel Aviv has its parakeets instead. */
  pigeons?: Array<[number, number]>;
  /**
   * Viewer effects (web/src/scripts): fly, a biplane to fly over the map (fly.ts; a button and F take off and
   * land); clouds, their shadows drifting over the map (clouds.ts); search, a box finding streets and places by
   * name (search.ts; export.ts writes the index); edgeClouds, the map lying in a sea of cloud instead of fading into
   * the dark page, on by default where set (edgeclouds.ts; the cloud button, C or `?edgeclouds` switch them on any region).
   */
  effects?: { fly?: boolean; clouds?: boolean; search?: boolean; edgeClouds?: boolean };
  /** AVIF encoder for the region's tiles (export.ts; default quality 50, effort 4). Changing it re-encodes and
   *  re-uploads every tile of the region. */
  avif?: { quality: number; effort: number };
  /**
   * More OSM name tags the search index lists a street or place under, each as an entry of its own beside `name`
   * (export.ts exportSearch): `["name:en"]` where the local script is not Latin (Tbilisi).
   */
  searchNames?: string[];
  /**
   * Life on the map (web/src/scripts). `vehicles: "detailed"`: cars drawn as body and cabin with windows and
   * lights (hatchbacks, saloons, SUVs, vans), buses with their window band, shadows cast like the render's
   * (traffic.ts). `coaches`: a tourist site's coach parks, each a row of parked coaches as measured on the
   * orthophoto (its centre, the coaches' heading and the row's direction in compass °, how many, metres
   * apart); coaches drive to and from them on the roads. `pigeons`: squares with a flock pecking on the paving
   * and taking off now and then (pigeons.ts; the region's `pigeons` are flocks wheeling in the air instead).
   * `parakeets`: small flocks of green parakeets darting over the streets (sky.ts; Tel Aviv's feral ones).
   * `foreground` (styled look): the render also writes a pixel-exact mask of what stands higher than a car (crowns,
   * walls and roofs above ~2.5 m) for the "fg" tile layer drawn back over the vehicles (foreground.ts). Every region
   * has that layer; without this flag export makes the mask from the height pass (fgmask.ts, edges ~4 px soft).
   */
  life?: {
    vehicles?: "detailed";
    foreground?: boolean;
    coaches?: Array<{ name: string; at: [number, number]; heading: number; row: number; count: number; step: number }>;
    pigeons?: Array<{ name: string; at: [number, number]; r: number; count: number }>;
    /** horse-drawn carriages walking round a closed loop of [lat, lon] (carriages.ts: Kraków's dorożki round Rynek Główny) */
    carriages?: { loop: Array<[number, number]>; count: number };
    parakeets?: boolean;
  };
  /** The viewer's lowest pixel ratio (web map.ts, OpenSeadragon `minPixelRatio`; default 0.8): lower loads coarser
   *  tiles sooner while moving. */
  minPixelRatio?: number;
  /** Small airfield with light aircraft taking off, flying its routes and landing (optional). web/src/scripts/sky.ts. */
  airfield?: Airfield;
  /** Rotating rooftop signs, drawn in 3D over the map (web/src/scripts/sky.ts `Signs`). */
  signs?: RoofSign[];
  /** Credit lines (video mode and footer). */
  credits: string[];
  /** Geoid undulation at the origin (EGM2008, m): sea level as ellipsoid height. */
  geoidM: number;
  /** Typical ground ellipsoid height (m): area outlines and the first guess before the terrain is known. */
  groundH: number;
  /**
   * Ellipsoid height (m) the height pass counts from: it stores 0…655 m above `heightBase - 100`
   * (cm, 16 bit), so a hilly region shifts it to keep its valleys and towers in range. Default 0.
   */
  heightBase?: number;
  /**
   * Where buildings, trees and terrain come from beyond OSM (data only; how they are drawn is `look`): a source of
   * pipeline/src/sources/ by its id ("tlv", "lgl", "zg3d", "gugik", "bayern", "bxl"; each file says what it provides).
   * Unset: OSM buildings and trees, Copernicus GLO-30 terrain.
   */
  sources?: SourceId;
  /** sources "gugik": TERYT codes of the powiats (counties) whose buildings the areas need, e.g. ["1219"]. */
  teryt?: string[];
  /**
   * How the map is drawn:
   *   "painted"  (default) the render is only the input: every window is repainted by the image model (paint.ts)
   *   "styled"   the renderer draws the finished look itself (STYLED in page/renderer.ts): LoD2 roofs and
   *              facades, hillshade, outlines, OSM roof/facade colours, landmarks, tunnel portals, bridge models
   * Only the styled look draws LoD2 meshes, so a region with LoD2 buildings ("lgl", "bayern") needs "styled".
   */
  look?: "painted" | "styled";
  /** look "styled": a preset of styles.ts by name (shadows, palettes…; default "stuttgart"), or the region's own
   *  (`preset({ … })` of styles.ts). */
  style?: StyleName | StylePreset;
  /** OSM from this Geofabrik .osm.pbf extract (osmlocal.ts) instead of the Overpass API. */
  osmExtract?: string;
  /**
   * Shape of the map (outline.ts): the union of OSM boundary relations (from `osmExtract`) plus extra
   * boxes [s, w, n, e]. Only tiles inside are fetched and rendered, and the map edge fades along its
   * outer border (not along borders between the relations). Default: the areas' bboxes.
   */
  outline?: {
    relations: number[];
    add?: Array<[number, number, number, number]>;
    /** Box [s, w, n, e] the relations are cut to (a mountain beyond the height pass's range stays out). */
    clip?: [number, number, number, number];
    /**
     * Keep only what lies west of this line, [lat, lon] points ordered south to north (a road: Kraków's S7 eastern
     * bypass); beyond its ends it runs on due north and due south. The outline's cut edge follows the line.
     */
    westOf?: Array<[number, number]>;
    /**
     * The outline itself, committed: a JSON file of [lat, lon] rings in the region's folder (instead of `relations`, whose
     * OSM geometry changes with every extract). The map's edge, the region's borders and export's tile cut follow it.
     */
    ring?: string;
  };
}

/** [lat, lon] or [lat, lon, metres above the field (default `agl`)] */
type Fix = [number, number] | [number, number, number];

/**
 * A small airfield (Echo-class planes and ultralights), one runway direction. A flight is one of:
 *   departure  take off, `out`, one of `exits` (fades out)
 *   arrival    one of `entries` (fades in), `in`, land
 *   circuit    take off, `out`, `circuit`, `in`, land
 */
/** A three-pointed star in a ring on a mast, turning about the vertical (the Bonatzbau tower's). */
export interface RoofSign {
  /** foot of the mast: roof centre, ellipsoid height (m) */
  lat: number; lon: number; h: number;
  diameterM: number; mastM: number; rpm: number;
}

export interface Airfield {
  /** threshold of the landing/take-off direction and the far runway end: [lat, lon, ellipsoid h] */
  runway: [[number, number, number], [number, number, number]];
  /** height of the route legs above the threshold (m) */
  agl: number;
  out: Fix[]; exits: Fix[][]; circuit: Fix[]; in: Fix[]; entries: Fix[][];
}

export interface City {
  title: string;
  region: string;
  /** Opening view: centre and on-screen width in metres. */
  center: [number, number];
  widthM: number;
}

/** A link of a source list (the home page's cards). */
export type Link = { text: string; href?: string };
export const OSM: Link = { text: "© OpenStreetMap contributors", href: "https://www.openstreetmap.org/copyright" };
export const DEM: Link = { text: "Copernicus DEM © DLR, Airbus DS" };
/** Who built a region or a city: their slug in web/src/authors.ts and their name. */
export type Maker = { slug: string; name: string };

/** What the site says about a region, beyond the map itself. */
export interface RegionSite {
  /** every window repainted by an image model (the home page's "painted" mark) */
  painted: boolean;
  /** "Made by" in the map's footer */
  madeBy: Maker;
  /** the sources on the city's card of the home page, in order (OSM and DEM included) */
  sources: Link[];
  /** the region's own data credits in the map's footer (HTML), between "© OpenStreetMap contributors" and
   *  "Copernicus DEM": each source's wording and licence link as its licence asks (ATTRIBUTION.md) */
  credits: string[];
}

/** A city as its region's file lists it; `sources` and `madeBy` only where they differ from the region's. */
export type CityDef = Omit<City, "region"> & { sources?: Link[]; madeBy?: Maker };

/** regions/<id>/region.ts */
export interface RegionModule {
  /** the region's id: its folder's name, its tiles' path on R2, `region` of its cities and areas */
  id: string;
  region: Region;
  cities: Record<string, CityDef>;
  site: RegionSite;
}
export const defineRegion = (r: RegionModule): RegionModule => r;

/** A rendered patch of a region; all pipeline steps work per area. */
export interface Area {
  title: string;
  region: string;
  /** south, west, north, east (WGS84) */
  bbox: [number, number, number, number];
  /** a level of a salt mine (mine.ts, minedata.ts): drawn as a cutaway under the town, exported as its own layer */
  mine?: string;
}
/** regions/<id>/areas.ts: the region's areas by name (names are unique across regions), the test patch first. */
export const defineAreas = (a: Record<string, Omit<Area, "region">>): Record<string, Omit<Area, "region">> => a;

/**
 * Camera keyframes of a clip (film.ts): lat/lon (or global art px) + scale (output px per art px; 1 = native detail)
 * + hold (seconds the camera rests there, gently drifting in; omitted = fly through without stopping)
 * + out (how far the move into this shot zooms out on the way, in ln scale; default the film's moveZoomOut)
 * + title (the city name shows over this pose; default the last pose).
 */
export type Shot = { at: [number, number]; px?: boolean; scale: number; hold?: number; note: string; out?: number; title?: true };
/**
 * A clip, by city slug or by name (regions/<id>/shots.ts FILMS): the shots, and the shot whose hold an airliner
 * crosses (none: no plane placed). Options:
 * - settle: the camera comes to rest exactly on each pose (no overshoot where the route turns back) and every
 *   pose starts at its own framing (the slow push-in of a hold eases back out during the next move);
 * - moveZoomOut: every move zooms out by this much (ln scale) half-way and back in, so flights read calmer;
 * - loop: the clip ends by flying back to the first pose, its last frame one step before the first (seamless
 *   on X, which loops videos); the title fades out again before the return.
 * - groundH: the shots' ground height (ellipsoid m) when the city lies off the region's typical one (Kraków in the
 *   Wieliczka region)
 */
export type Film = { shots: Shot[]; planeShot?: number; settle?: true; moveZoomOut?: number; loop?: true; groundH?: number };

/** What differs per region in the painter's prompt (regions/<id>/paint.ts LOCAL), and the tree species sheet. */
export interface PaintLocal {
  ground: string; country: string; render: string; treesOf: string; treeHint: string; materials: string;
  /** the tree species sheet, a file of pipeline/style/ */
  trees: string;
  /**
   * Refuse paintings with invented roofs or far busier than the render (inventedRoofs, inventedStructure), and
   * leave the window unpainted after 3 tries. Thresholds tuned on Zagreb's render; other regions opt in after
   * checking them on their own paintings.
   */
  inventionChecks?: boolean;
  /** false: no OSM points of interest named in the prompt (pois.ts; Tel Aviv was painted without them) */
  pois?: boolean;
  /**
   * Optional second style reference: the house style of image 3 applied to this region's architecture (a file of
   * pipeline/style/). Attached as the last image; regions without it get exactly the prompt and inputs they had before.
   */
  styleLocal?: string;
  /** Extra rules for the geometry section of the prompt (one "- …" line each, ending in a newline). */
  rules?: string;
  /**
   * Refuse paintings that break the ground map (paintaudit.ts windowFlaws), repainting up to 3 times and keeping the
   * least flawed: m² of asphalt or of cars, stalls and shopfronts on pedestrian ground (OSM plazas, paving and
   * car-free streets), and the share of buildings painted brick or tile red where the render isn't red.
   */
  groundChecks?: {
    pedAsphalt: number; pedObjects: number; redWalls: number;
    /** red walls count only from this many red cells (~m²): a few red roofs in a window of fields are no flaw */
    redMinCells?: number;
    /** attempt 2 is kept up to this score (1 = the limits above): the third image only for clear failures */
    marginal?: number;
  };
  /**
   * The render's cast-shadow colour (style preset castShadow): divided out of shadowed pedestrian ground in the
   * painter's input, so a shadowed pedestrian street no longer looks like an asphalt road to the model.
   */
  liftShadows?: number[];
  /**
   * At assembly, bring each window's grass and tree crowns to the render's hue, saturation and value on the same
   * cells (vegetation.ts), so the painting and the styled map around it read as one. Statistics are pooled over the
   * 3×3 windows around each one (quiet seams) and cached in windows<-tag>-vegetation.json.
   */
  matchVegetation?: boolean;
  /**
   * Band steps evened out at assembly (unbandWindow): the straight tone step Codex leaves where a continued edge strip
   * ends. With TONE_CELLS=1 also a smooth correction field per window (8×8 cells, toneFields) instead of one offset.
   */
  toneField?: boolean;
  /**
   * Even surfaces brought to one tone at assembly (surfaceMatch): where the render shows a field (or water) and the
   * painting paints one there, the painting's local mean colour (blurred over ~32 px) is replaced by this RGB, its
   * texture kept. Codex paints the same field orange in one window and pale yellow in the next (Kraków); the render
   * gives every field one colour, so the painted map does too.
   */
  surfaces?: { field?: number[]; water?: number[] };
}
/** A facade the render can't know, named in the prompt of the windows it falls in (regions/<id>/paint.ts FACADES). */
export type Facade = { name: string; lat: number; lon: number; facade: string };
