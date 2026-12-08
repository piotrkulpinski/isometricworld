/**
 * Presets of the procedural look (Region `look: "styled"`): what the renderer (page/renderer.ts) draws
 * for a region, as data. A region picks one by name (`style`, default "stuttgart"). Pure data, shared by
 * the renderer page and the pipeline.
 *
 * A new look feature is a field of StylePreset with its "off" value in OFF below: one line each, and no existing
 * preset changes (check a test patch pixel for pixel). The preset that wants it switches it on, in one more line.
 * A preset lists only what it has on; nothing is inherited from another preset, so a feature added to Stuttgart
 * never reaches Munich or Brussels unasked. Regions in the same country or climate share a preset; a region can
 * also carry its own (`style: preset({ … })` in its regions/<id>/region.ts).
 */
import type { BuildingKind } from "./lod2.ts";

export interface StylePreset {
  /**
   * Sun shadows cast by buildings and trees onto the ground, roofs and walls: the colour a fully shaded
   * surface is multiplied by. null: no cast shadows, only short soft contact shadows on the ground.
   */
  castShadow: [number, number, number] | null;
  /**
   * Wall colours per building style (scene.ts lod2Style: 0 homes with pitched roofs, 1 flat-roofed homes,
   * 2 public, 3 towers, 4 sheds and halls, 5 offices), RGB 0…1; each building picks one by its seed, so a
   * colour listed twice is twice as common. A style left out (or null) keeps the renderer's own palette.
   */
  walls: Partial<Record<number, number[][]>> | null;
  /**
   * Building kinds (lod2.ts BuildingKind) drawn as monumental walls (façade style 6, page/renderer.ts): laid
   * out on each wall rather than a floor grid: a stone plinth, pilasters at the corners and between bays,
   * one tall round-arched window per bay, a cornice at the eaves, an oculus in the gable, a portal in the
   * gable wall; towers in storeys with a clock and the belfry at the top. Two-tone: pilasters, cornices
   * and surrounds in a cream trim. No roof clutter. Empty: those kinds keep their usual style.
   */
  monumental: BuildingKind[];
  /**
   * Eaves (LoD2 roofs end flush with the walls): each pitched roof plane carried `overhang` m (in plan) past
   * its eaves and `verge` m past its gables, a gutter under the eaves and downpipes at their ends and corners
   * (page/renderer.ts eaves). null: roofs end at the walls.
   */
  eaves: { overhang: number; verge: number; gutters: boolean } | null;
  /** Broadleaf trees stand on a trunk (from the ground up into the crown); false: their crowns float (conifers and
   *  palms always have one). */
  trunks: boolean;
  /** Streets as OSM maps them (ground.ts): pavements only where its `sidewalk*` tags put them (default both),
   *  separately mapped sidewalks drawn as pavement, road and path surfaces (paving, setts, gravel, dirt, grass,
   *  concrete). false: a pavement along both sides of every street, roads asphalt. */
  streetDetail: boolean;
  /** Lawns and gardens where the orthophoto is green (ground.ts, lawns.ts; sources with an orthophoto: gugik),
   *  over the plain residential, commercial and campus land; false: that land is one flat colour. */
  lawns: boolean;
  /** Trees of several lobes, species shapes (birches, poplars, willows, spruces, pines, thujas…) and foliage
   *  shading (page/trees.ts); false: one lumpy ball per broadleaf crown. */
  richTrees: boolean;
  /** Bushes and hedges from the low surface model (0.7–3.5 m) where the orthophoto is green (gugik.ts bushes,
   *  drawn by page/trees.ts; sources gugik). */
  bushes: boolean;
  /** Bridges built out (ground.ts, page/renderer.ts): decks carried on to where the embankment tops out (an OSM
   *  bridge often ends over the gap under it). */
  bridgeDetail: boolean;
  /** Only the abutments of bridgeDetail (ground.ts): decks carried on to where the embankment tops out, so the road
   *  meets its deck instead of sagging into the dip under the bridge end; parapets stay as they are. */
  bridgeAbutments: boolean;
  /** Parapets of bridgeDetail: "both" edges of every bridge way, or only the "outer" ones (none where another deck runs
   *  beside it at the same height: the carriageways, tram and footway of one bridge mapped as separate ways). */
  bridgeParapets: "both" | "outer";
  /** High-voltage power lines from OSM (fetch.ts osm-power.json, power.ts): lattice pylons and sagging conductors. */
  powerLines: boolean;
  /** Playground equipment (fetch.ts osm-play.json, playgrounds.ts): what OSM maps, on public playgrounds without
   *  any a set by their size; rubber safety pads under it and sandpits on the ground. */
  playgrounds: boolean;
  /** Water drawn with depth (lighter shallows at the shore, a dark bank), ripples and glints, murky treatment
   *  basins, dry (intermittent) reservoirs as a grassy basin, and the streams, rivers, ditches and drains OSM maps
   *  as lines (fetch.ts osm-water.json). */
  waterDetail: boolean;
  /** Parked cars on the parking lots and bays OSM maps (fetch.ts osm-parking.json, parking.ts), with stall lines. */
  parkedCars: boolean;
  /** Fences, walls, noise barriers, guard rails and hedges OSM maps (fetch.ts osm-barriers.json, barriers.ts). */
  barriers: boolean;
  /** Street lamps OSM maps (fetch.ts osm-furniture.json, props.ts), arms reaching over the nearest road. */
  streetLamps: boolean;
  /** Roofs on posts (building=roof, carport: fuel station canopies, carports, shelters), at the surface model's height. */
  roofsOnPosts: boolean;
  /** Bus shelters and stop signs, benches, waste baskets, flagpoles, advertising columns and billboards, wayside
   *  shrines and crosses, memorials, traffic signals (props.ts streetFurniture, osm-furniture.json). */
  streetFurniture: boolean;
  /** Closed OSM ways drawn as lines (roundabouts mapped as one way, loop roads and paths) kept whole: the line
   *  simplification collapsed them to nothing (its chord from the first to the last point has no length). */
  closedLines: boolean;
  /** Roofs in detail (page/renderer.ts): pitched clay roofs in courses of staggered tiles, each tile its own shade, grey
   *  (sheet metal) ones with standing seams down the slope, brick chimneys on homes' pitched roofs; false: plain tile
   *  courses, no chimneys. */
  roofDetail: boolean;
  /** Big flat roofs read as what they are: no random green roof on footprints over 1,500 m², and big, low industrial
   *  buildings are halls (style 4: shed walls, skylight strips) instead of offices; big roofs carry one or two large
   *  air-handling units, or (flatRoofDetail) a few small units scattered over them (page/renderer.ts). */
  bigRoofs: boolean;
  /** Flat roofs as AI repaints draw them: membrane sheets along the building's axis, fine grain, green roofs a fine
   *  olive mottle; big roofs carry a few small scattered units instead of big plant (page/renderer.ts). */
  flatRoofDetail: boolean;
  /** Windows set into the wall (learned from an AI repaint): a shadow band inside the top of the frame, the glass
   *  lighter toward the sill (page/renderer.ts, the punched-window styles). */
  insetWindows: boolean;
  /** Only whole windows: none cut by a gable's slope or by a lower roof in front of the wall (the wall's clean band,
   *  wallFacts in page/renderer.ts). */
  wholeWindows: boolean;
  /** Construction sites (OSM landuse=construction) as sites (page/sites.ts plans them): earth pads, haul roads with
   *  ruts and a fence line, the hillshade damped over the earthworks; machines at work spots, container compounds,
   *  material yards and slabs being poured from AI sprite sheets (construction-sprites*.png), tower cranes beside the
   *  slabs (page/renderer.ts). Brownfields and the rest of "dirt" keep the plain fill. */
  constructionSites: boolean;
  /** Football pitches (OSM leisure=pitch, sport=soccer) marked out (page/ground.ts): touchlines, halfway line, centre
   *  circle, penalty and goal areas, spots, arcs and goals, scaled to the pitch, over mowing stripes. */
  pitchMarkings: boolean;
  /** Greenhouses (ALKIS 2740/2741) in glass (scene.ts style 13: Venlo ridges on flat roofs, glazed walls on a plinth) or,
   *  narrow and pitched, as foil tunnels (style 14: milky barrels with hoop ribs), as AI repaints draw them. */
  greenhouses: boolean;
  /** Industrial landuse as concrete yards (page/ground.ts): a neutral grey floor with a fine grain, soft mottling and
   *  faint stains, as AI repaints draw yards (no slab joints). */
  concreteYards: boolean;
  /** Industrial yards (src/yards.ts, sprites in renderer.ts): lorries backed onto the halls, a forklift, blocks of
   *  pallets, mesh cages, racks, pipes, cable drums and skips on the concrete, square to the halls with aisles. */
  industrialYards: boolean;
  /** Farm fields by what grows on them in mid-July (FIONA, regions with sources "lgl"; ground.ts, page/ground.ts):
   *  golden or harvested cereals, maize, beet, potatoes, vegetable beds, leys, meadows, vines down the fall line,
   *  orchards, each with its own rows along the field's long side. */
  crops: boolean;
  /** Generic grass (the open ground, lawns, meadows, gardens, allotments) as a calm grass texture tinted to sit with the
   *  crop fields (style/textures/grass-soft.png, page/crops.ts softGrass); parks, orchards, scrub and cemeteries keep
   *  their own colour with the grain faintly over it. Off: flat fills. */
  softGrass: boolean;
  /** Cemeteries (OSM landuse=cemetery, amenity=grave_yard) filled with rows of graves (page/ground.ts): planted beds
   *  with a headstone each, aligned to the cemetery's own path grid (ground.ts measures it); paths and trees on top. */
  graves: boolean;
  /** Footpaths, plazas, cycleways and parking lots with an ink outline and an inner shadow along the edge, like the
   *  streets' kerbs, and crisp stall lines (page/ground.ts; as the AI paints them: they pop out of the lawns). */
  pathInk: boolean;
  /** House gardens framed by hedges and fences along the ALKIS property lines (sources "lgl"; gardens.ts: laid out by
   *  ground.ts, shadows on the ground, 3D in scene.ts), as the AI paints every plot in Stuttgart. */
  gardens: boolean;
  /** Tree shadows on the ground drawn after paths and streets (they fall across them), as one shape (no darker
   *  overlaps), each touching its trunk's foot: `alpha`, and a soft edge `blur` (m) (page/ground.ts). null: the soft
   *  contact shadows under paths. */
  treeShadow: { alpha: number; blur: number } | null;
  /** Streets closed to ordinary traffic (roadspec isPedestrianised: a motor ban, an old-town living street for
   *  permit holders, residents or deliveries only) drawn as pedestrian paving, not as asphalt; false: as roads. */
  carFreePaving: boolean;
  /** Historic and religious buildings (OSM historic, heritage, church/castle/palace…, place_of_worship, start_date
   *  before 1945; BDOT10k churches) never get the glass tower (3) or office (5) façade: stone (2) for churches,
   *  castles and palaces, old plaster (0) for the rest; false: the façade the height and function give. */
  historicFacades: boolean;
  /** Vehicles over painted tiles (with life.foreground; export.ts): the foreground layer takes the painting's pixels
   *  and a mask fitted to its buildings and crowns, cars and trams fade out under painted crowns, and the viewer draws
   *  them in the painted style; false: the foreground from the render's mask for every region (export.ts). */
  paintedForeground: boolean;
  /** Lessons from AI repaints of the render (Stuttgart): the ground in the painted house style (green gardens and
   *  parks, one dark asphalt with an ink kerb line, kerb shadows, bold markings, rounded inside corners; ponds with a
   *  shore path; runways with markings and lights, mown grass strips; tracks on shared gravel beds with bold rails,
   *  rail yards, platforms; page/ground.ts), bigger two-casement windows with stone surrounds and storey cornices,
   *  darker bark and (without `trunks`) crowns stretched into ovals over a short trunk (page/renderer.ts). */
  repaint: boolean;
  /** The post pass's ink: outlines darken a pixel by up to `strength` where the depth creases by `from` m (none) to `to`
   *  m (full) over 2 px; ambient occlusion darkens a fully occluded corner by `ao`. */
  ink: { strength: number; from: number; to: number; ao: number };
  /** The darkest an OSM `roof:colour` given as a hex value may be drawn (mean of RGB 0…1): darker ones are lifted to it,
   *  their hue kept. Munich's mappers tagged whole quarters #4a0505 (a near-black maroon for dark red tiles). 0: as
   *  mapped (pulled 25 % towards their grey, as every hex roof colour). */
  roofFloor: number;
  /** Ink also where the surface turns (ridges, hips, roof meets wall, wall meets ground), not only at depth steps:
   *  up to this strength, as AI repaints line every edge of a house. 0: depth steps only. */
  creaseInk: number;
  /** A soft shadow on the wall under the roof's edge (eaves and gable verges) of pitched roofs. */
  eavesShadow: boolean;
  /** Industrial halls (facade style 4) whose flat roof is at least this big (m²) get sawtooth roofs: rows of sheds
   *  along the building axis closer to east-west, north-light glazing on their steep side (most big halls are built
   *  so; neither LoD2 nor OSM records it). 0: off. */
  sawtoothRoofs: number;
  /** Regions built from OSM alone (scene.ts): low houses without a `roof:shape` get a hipped or gabled roof in one of
   *  these colours, and every mapped shape is drawn on any outline (osmroof.ts). null: flat unless four-cornered. */
  osmRoofs: number[][] | null;
  /** Regions built from OSM alone: buildings mapped as building:parts (osm-building-parts.json) drawn part by part. */
  osmParts: boolean;
  /** Regions built from OSM alone: storeys of a building without `height` and `building:levels`, by its kind and
   *  footprint ([up to m², storeys] …; kinds left out: `other`). null: 14 m over 1500 m², small houses 5 m, else 13 m. */
  osmLevels: Record<string, Array<[number, number]>> | null;
  /** Regions on Copernicus terrain alone (ground.ts): river surfaces smoothed along their fall (the DSM steps across
   *  a narrow river) and the banks eased down to the water over ~30 m, a slope instead of a cliff. */
  softBanks: boolean;
  /**
   * Roofs of OSM buildings without `roof:shape` (scene.ts osmMesh, regions without a 3D source): homes and old-town
   * blocks up to `maxHeight` m tall and `maxArea` m² get a gabled roof on any outline, not only on four-cornered
   * houses; its ridge runs along the walls not shared with a neighbour (along the street on a row of terraced houses),
   * else along the footprint's length. Pitched roofs are dark slate for a `slate` share of them, brown or red tile
   * otherwise. null: gabled only on four-cornered houses, sheds and barns, as Zagreb fills its model's gaps.
   */
  townRoofs: { maxHeight: number; maxArea: number; slate: number } | null;
}

/** Polish town plaster: mostly white, ecru and beige, some sand, pale yellow, salmon and grey, a little old pale green. */
const PL_HOMES = [
  [0.96, 0.95, 0.93], [0.96, 0.95, 0.93], [0.96, 0.95, 0.93], [0.95, 0.91, 0.82], [0.95, 0.91, 0.82],
  [0.91, 0.86, 0.76], [0.91, 0.86, 0.76], [0.89, 0.82, 0.68], [0.96, 0.90, 0.70], [0.95, 0.83, 0.74],
  [0.86, 0.86, 0.85], [0.86, 0.86, 0.85], [0.80, 0.78, 0.74], [0.92, 0.80, 0.58], [0.86, 0.90, 0.78],
  [0.66, 0.67, 0.69],
];

/**
 * Every feature off: what a preset is before it switches anything on. A new field gets its "off" value here (the
 * value that draws what was drawn before the field existed), so no preset has to be touched for it.
 */
const OFF: StylePreset = {
  castShadow: null,
  walls: null,
  monumental: [],
  eaves: null,
  trunks: false,
  streetDetail: false,
  lawns: false,
  richTrees: false,
  bushes: false,
  bridgeDetail: false,
  bridgeAbutments: false,
  bridgeParapets: "both",
  powerLines: false,
  playgrounds: false,
  waterDetail: false,
  parkedCars: false,
  barriers: false,
  streetLamps: false,
  roofsOnPosts: false,
  streetFurniture: false,
  closedLines: false,
  roofDetail: false,
  bigRoofs: false,
  flatRoofDetail: false,
  insetWindows: false,
  wholeWindows: false,
  constructionSites: false,
  pitchMarkings: false,
  greenhouses: false,
  concreteYards: false,
  industrialYards: false,
  crops: false,
  softGrass: false,
  graves: false,
  pathInk: false,
  gardens: false,
  treeShadow: null,
  carFreePaving: false,
  historicFacades: false,
  paintedForeground: false,
  repaint: false,
  ink: { strength: 0.75, from: 0.35, to: 1.2, ao: 0.38 },
  roofFloor: 0,
  creaseInk: 0,
  eavesShadow: false,
  sawtoothRoofs: 0,
  osmRoofs: null,
  osmParts: false,
  osmLevels: null,
  softBanks: false,
  townRoofs: null,
};

/** A preset: OFF with the listed fields switched on. */
export const preset = (on: Partial<StylePreset>): StylePreset => ({ ...OFF, ...on });

export const STYLES = {
  /** Stuttgart (the first styled region): contact shadows only. */
  stuttgart: preset({
    eaves: { overhang: 0.4, verge: 0.25, gutters: false },
    streetDetail: true,
    bridgeDetail: true,
    bridgeAbutments: true,
    bridgeParapets: "outer",
    powerLines: true,
    playgrounds: true,
    waterDetail: true,
    parkedCars: true,
    streetLamps: true,
    closedLines: true,
    roofDetail: true,
    bigRoofs: true,
    flatRoofDetail: true,
    insetWindows: true,
    wholeWindows: true,
    constructionSites: true,
    pitchMarkings: true,
    greenhouses: true,
    concreteYards: true,
    industrialYards: true,
    crops: true,
    softGrass: true,
    graves: true,
    pathInk: true,
    gardens: true,
    treeShadow: { alpha: 0.6, blur: 0.4 },
    repaint: true,
    creaseInk: 0.55,
    eavesShadow: true,
    sawtoothRoofs: 10000,
  }),
  /** Zagreb: Stuttgart's look as it was before parked cars and big roofs (the input its painter repaints). */
  zagreb: preset({
    bridgeParapets: "outer",
    closedLines: true,
    repaint: true,
  }),
  /** Polish towns (Wieliczka): cool, soft cast shadows, the shade side of a sunny day. */
  poland: preset({
    castShadow: [0.60, 0.64, 0.80],
    walls: {
      0: PL_HOMES,
      1: [[0.95, 0.95, 0.94], [0.88, 0.88, 0.87], [0.94, 0.90, 0.81], [0.95, 0.91, 0.74], [0.84, 0.87, 0.90], [0.90, 0.85, 0.76]],
      // Galician public buildings: ochre yellow (the Habsburg Schönbrunn yellow), cream
      2: [[0.93, 0.80, 0.47], [0.93, 0.80, 0.47], [0.94, 0.89, 0.78], [0.90, 0.78, 0.58], [0.95, 0.94, 0.91]],
      // outbuildings, garages, halls: plaster, red brick, weathered wood, sheet metal
      4: [[0.78, 0.78, 0.76], [0.84, 0.80, 0.72], [0.70, 0.42, 0.33], [0.86, 0.86, 0.84], [0.62, 0.50, 0.38]],
      5: [[0.93, 0.93, 0.92], [0.86, 0.87, 0.88], [0.94, 0.91, 0.84], [0.66, 0.67, 0.69]],
      // churches: white, cream, Galician ochre, salmon pink, pale yellow plaster
      6: [[0.96, 0.95, 0.92], [0.95, 0.91, 0.82], [0.93, 0.82, 0.55], [0.94, 0.82, 0.78], [0.96, 0.90, 0.70]],
    },
    monumental: ["church"],
    eaves: { overhang: 0.5, verge: 0.3, gutters: true },
    trunks: true,
    streetDetail: true,
    lawns: true,
    richTrees: true,
    bushes: true,
    bridgeDetail: true,
    bridgeAbutments: true,
    powerLines: true,
    playgrounds: true,
    waterDetail: true,
    parkedCars: true,
    barriers: true,
    streetLamps: true,
    roofsOnPosts: true,
    streetFurniture: true,
    closedLines: true,
    roofDetail: true,
    // Kraków's Old Town and Kazimierz: living streets for permit holders only (strefa ograniczonego ruchu)
    carFreePaving: true,
    // Wawel (a 45 m tower got the glass tower façade), Dębniki's Salesian church, Old Town tenements as offices
    historicFacades: true,
    // Kraków's painted tiles: vehicles behind the painted buildings and crowns, in the painted style
    paintedForeground: true,
    // crisper: lines from smaller creases and darker, deeper corners
    ink: { strength: 0.9, from: 0.2, to: 0.75, ao: 0.55 },
  }),
  /** Tbilisi: Stuttgart's look as it was when Tbilisi was rendered (Zagreb's: before parked cars, big roofs, crease ink
   *  and construction sites), with roof detail; sheet-metal roofs on the low houses, storeys from the city's own
   *  tagged buildings. */
  tbilisi: preset({
    closedLines: true,
    roofDetail: true,
    repaint: true,
    // galvanised and weathered sheet, painted rust-red, brown and green, some new clay tile
    osmRoofs: [
      [0.68, 0.69, 0.70], [0.68, 0.69, 0.70], [0.60, 0.61, 0.63], [0.60, 0.61, 0.63], [0.72, 0.70, 0.66],
      [0.63, 0.45, 0.40], [0.63, 0.45, 0.40], [0.56, 0.41, 0.36], [0.54, 0.46, 0.40], [0.50, 0.58, 0.51], [0.74, 0.39, 0.28],
    ],
    osmParts: true,
    // medians of the buildings tagged with levels (OSM extract of November 2026)
    osmLevels: {
      house: [[120, 1], [Infinity, 2]], detached: [[60, 1], [Infinity, 2]], yes: [[60, 1], [350, 2], [700, 3], [Infinity, 4]],
      apartments: [[200, 2], [350, 3], [1500, 8], [Infinity, 9]], residential: [[60, 1], [350, 2], [Infinity, 5]],
      other: [[700, 1], [1500, 3], [Infinity, 4]],
    },
    softBanks: true,
  }),
  /**
   * Brussels (UrbIS 3D, OSM for the rest): Stuttgart's look as it was when Brussels was rendered, with slate and tile
   * roofs, the town houses OSM adds gabled, and Brussels walls: white and cream painted fronts, beige and blue stone,
   * red and brown brick.
   */
  brussels: preset({
    walls: {
      // town houses (maisons bourgeoises): painted plaster, stone and brick fronts
      0: [
        [0.95, 0.94, 0.90], [0.95, 0.94, 0.90], [0.93, 0.90, 0.83], [0.93, 0.90, 0.83], [0.89, 0.84, 0.74],
        [0.86, 0.79, 0.66], [0.80, 0.80, 0.78], [0.70, 0.40, 0.31], [0.70, 0.40, 0.31], [0.60, 0.37, 0.28],
        [0.92, 0.84, 0.66], [0.88, 0.86, 0.82],
      ],
      // flat-roofed homes and 1930s–70s blocks: light brick, white, pale grey
      1: [[0.93, 0.92, 0.89], [0.86, 0.80, 0.70], [0.82, 0.82, 0.80], [0.74, 0.52, 0.40], [0.90, 0.88, 0.84]],
      // public buildings: white and beige stone, blue stone
      2: [[0.92, 0.89, 0.82], [0.88, 0.83, 0.72], [0.72, 0.73, 0.74]],
      // offices: light stone and pale concrete
      5: [[0.90, 0.90, 0.88], [0.84, 0.84, 0.84], [0.88, 0.85, 0.78]],
    },
    eaves: { overhang: 0.4, verge: 0.25, gutters: false },
    streetDetail: true,
    bridgeDetail: true,
    bridgeAbutments: true,
    bridgeParapets: "outer",
    powerLines: true,
    playgrounds: true,
    waterDetail: true,
    parkedCars: true,
    streetLamps: true,
    closedLines: true,
    roofDetail: true,
    bigRoofs: true,
    flatRoofDetail: true,
    insetWindows: true,
    wholeWindows: true,
    constructionSites: true,
    pitchMarkings: true,
    graves: true,
    pathInk: true,
    gardens: true,
    treeShadow: { alpha: 0.6, blur: 0.4 },
    repaint: true,
    creaseInk: 0.55,
    eavesShadow: true,
    sawtoothRoofs: 10000,
    townRoofs: { maxHeight: 24, maxArea: 900, slate: 0.6 },
  }),
  /** Munich: Stuttgart's look as of 2026-11-30; mapped roof colours no darker than a named "black" roof. */
  munich: preset({
    eaves: { overhang: 0.4, verge: 0.25, gutters: false },
    streetDetail: true,
    bridgeDetail: true,
    bridgeAbutments: true,
    bridgeParapets: "outer",
    powerLines: true,
    playgrounds: true,
    waterDetail: true,
    parkedCars: true,
    streetLamps: true,
    closedLines: true,
    roofDetail: true,
    bigRoofs: true,
    flatRoofDetail: true,
    insetWindows: true,
    wholeWindows: true,
    constructionSites: true,
    pitchMarkings: true,
    graves: true,
    pathInk: true,
    gardens: true,
    treeShadow: { alpha: 0.6, blur: 0.4 },
    repaint: true,
    roofFloor: 0.3,
    creaseInk: 0.55,
    eavesShadow: true,
    sawtoothRoofs: 10000,
  }),
} satisfies Record<string, StylePreset>;

export type StyleName = keyof typeof STYLES;

/** The preset of a region's `style`: a name in STYLES (default "stuttgart") or the region's own preset. */
export const styleOf = (style: StyleName | StylePreset | undefined): StylePreset =>
  typeof style === "object" ? style : STYLES[style ?? "stuttgart"];
