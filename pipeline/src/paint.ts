/**
 * Repaint the open-data 3D render into crisp, realistic isometric art with the local Codex CLI
 * (ChatGPT login, built-in image generation; no API key).
 *
 * Painting happens in overlapping 1024px windows on a global grid (stride 896). Each window gets
 * its already-painted neighbours (any side) pasted into the 128 px overlap, then windows are feather-blended
 * into 1024px art tiles aligned with the render tiles.
 *
 *   npm run paint -- tlv-core --plan
 *   npm run paint -- tlv-core --window 4,-3
 *   npm run paint -- tlv-core --near 32.064,34.775 --radius 2   # a patch of windows
 *   npm run paint -- tlv-core -j 3                              # everything, centre first (--center lat,lon)
 *   npm run paint -- tlv-core --parts                           # windows over the buildings scene.ts gave OSM 3D shapes
 *   npm run paint -- tlv-core --window=-1,-2 --model=<codex model> --effort=low
 * (--model / --effort: the Codex model that drives the image tool, when the one in ~/.codex/config.toml isn't
 * available to the logged-in ChatGPT account; negative window or centre values need the `=` form)
 */
import { appendFileSync, copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import sharp, { type OverlayOptions } from "sharp";
import { AREAS, openArea } from "./areas.ts";
import { CAMERA, llhToPixel } from "./camera.ts";
import { DERIVED, PIPELINE, readJson, writeAtomic } from "./paths.ts";
import { groundPixel, seaH, readHeights } from "./heights.ts";
import { areaPois } from "./pois.ts";
import { applyRegistration, register } from "./register.ts";
import { codex } from "./codex.ts";
import { lowDisk } from "./diskguard.ts";
import { REGIONS } from "./places.ts";
import { regionWindows } from "./windowplan.ts";
/** --min-buildings: a window with this many buildings (≥ 40 m² each) is painted whatever its share (a hamlet's edge). */
const MIN_BUILDINGS_N = 10;
/** --min-buildings: a window with this share of tree crowns is painted too (woods and parks; only fields and water stay styled). */
const MIN_TREES = 0.1;
import { auditContext, crop, hsv, PED, windowClasses, windowFlaws } from "./paintaudit.ts";
import { bandInvented, bandSides, bandSteps, MAX_BAND_INVENTED } from "./seams.ts";
import { matchedWindow, VegetationCache } from "./vegetation.ts";

const WIN = 1024, OVERLAP = 128, STRIDE = WIN - OVERLAP, T = CAMERA.tile;
/** Blend band in the middle of each overlap; outside it a window's own pixels win outright. */
const FEATHER = 64;
const STYLE = join(PIPELINE, "style", "reference.png");
/** --look simple: a crop of the procedural Stuttgart render (flat fills, outlines, low-poly trees). */
const STYLE_SIMPLE = join(PIPELINE, "style", "reference-simple.png");
const TREES = join(PIPELINE, "style", "trees.png"); // species sheet (painted once with Codex)
const SEA = join(PIPELINE, "style", "sea.png");
/** Minimum edge-map correlation between render and painted window (pilot range 0.58–0.90). */
const MIN_MATCH = 0.45;
/** Below this share of strong edges in the render (sea, sand, empty lots) the match check is skipped. */
const MIN_TEXTURE = 0.05;

const PROMPT = `Use your image generation tool. {count} images are attached:
1. input.png: an orthographic aerial render (camera tilted 45° down, no perspective) of a simple 3D model \
of {title}, {country}, built from map data. ~256 m across. {render}
2. height.png: the height map from the SAME camera, pixel-aligned with image 1. Black = ground \
(streets, squares, sea), grey→white = buildings and trees, brighter = taller. Use it to find exact \
building footprints, edges and heights; open black areas are streets/plazas, not trees.
3. style.png: the STYLE REFERENCE.
4. trees.png: what each tree species looks like ({treesOf} street and park trees), in the same style.
{aerialImage}
{style}

Geometry comes ONLY from images 1 and 2 — this is a tracing job:
- Same orthographic camera, framing and scale: the output overlays image 1 pixel-for-pixel.
- Every building keeps its exact footprint, position, height and roof outline. {materials} \
Do not add, remove, merge or move buildings or trees; do not invent trees over open streets.
- {ground} stay exactly where they are; {groundLook}.
- Layering is exactly as in image 1: where a road bridge crosses rail tracks, a river or another road, the \
bridge deck is continuous and on top, and whatever passes underneath is hidden beneath it — never draw \
rails or lane markings across a bridge deck.
- Image 3 is only for style. Do not copy its buildings, layout or architecture.
{aerialRule}{facades}{continuation}Output: one square 1024x1024 image, no text, no labels, no border, no vignette.

First load EVERY attached image FROM THIS FOLDER with the view_image tool, one call per file, all {count} of them ({files}), so \
the image tool sees them all; use \
ONLY those files: never search, list or open any other file or folder (no /tmp, no other windows' files). When done, copy the final PNG to {out} and reply only with that path. If the image tool fails, refuses, or cannot see \
the attached images, do not create that file in any other way (never copy or edit the attached images): reply only FAILED.
`;
const PAINTED_STYLE = `Redraw image 1 as detailed isometric pixel-art-style city illustration in EXACTLY the style of image 3: \
clean crisp 3D blocks with straight vertical walls, every facade drawn with regular window grids and \
balconies, flat roofs with rooftop details, saturated but natural colours, realistic varied trees \
drawn as the species of image 4 seen from above{treeHint}, smooth grey asphalt with lane markings, clean pavements, soft even daylight, light ambient \
occlusion, no long shadows, no haze, no photographic noise.`;
const PAINTED_GROUND = `give them real texture \
(pale grey/cream stone paving — not orange or terracotta —, crosswalks at junctions, grass, sand, water ripples, parked cars along kerbs only, \
no cars in the driving lanes)`;
/**
 * --look simple: readable at every zoom. Painted detail turned to noise up close (and cost twice the bytes)
 * and to mush zoomed out; the procedural look's flat fills and outlines survive both.
 */
const SIMPLE_STYLE = `Redraw image 1 as a clean, SIMPLE isometric city illustration in EXACTLY the style of image 3: \
flat-shaded 3D blocks with straight vertical walls and a thin dark outline along every building and roof edge, \
each surface ONE flat colour with at most a soft gradient, facades as simple even window grids, \
tree crowns as LOW-POLY FACETED balls with a dark outline and a soft round shadow on the ground (shaped like the \
trees in image 3, coloured like the species of image 4), smooth flat asphalt with crisp white markings, soft even \
daylight, light ambient occlusion. Few large, clearly separated shapes: it must read clearly when shown small. \
NO fine texture: no gravel or grass speckle, no plant noise on green roofs (flat green), no roof clutter, \
no photographic noise, haze, blur or long shadows.`;
const SIMPLE_GROUND = `draw each as one clean flat colour \
(pale grey/cream paving, flat green lawns, flat grey asphalt with crisp white markings, blue water) with only the \
markings that matter (lanes, crosswalks, aircraft stand and taxiway lines). No vehicles in driving lanes, \
no aircraft anywhere (the map animates traffic and planes); parked cars only in car parks`;

/** What differs per region in the prompt (and the tree species sheet). */
interface Local {
  ground: string; country: string; render: string; treesOf: string; treeHint: string; materials: string; trees: string;
  /**
   * Optional second style reference: the house style of image 3 applied to this region's architecture. Attached as
   * the last image; regions without it get exactly the prompt and inputs they had before.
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
   * Refuse paintings with invented roofs or far busier than the render (inventedRoofs, inventedStructure), and
   * leave the window unpainted after 3 tries. Thresholds tuned on Zagreb's render; other regions opt in after
   * checking them on their own paintings.
   */
  inventionChecks?: boolean;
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
const LOCAL: Record<string, Local> = {
  "israel-center": {
    ground: "Streets, squares, parks, beach and sea",
    country: "Israel",
    render: `The layout is exact; the colours are flat \
placeholders (grey = asphalt with lane markings, pale = pavement/plaza, green = grass/park, sand = beach, \
blue = water, brown dashes = rail, terracotta = bike path) and the window patterns are schematic hints. \
Tree crowns are colour-coded by species (see image 4): dark green = ficus, light green = tipuana, \
lilac = jacaranda in bloom, red-orange = flame tree, grey-green = olive, dark teal = Aleppo pine, \
blue-green tall = eucalyptus, small crown on a thin brown trunk = date palm (shorter) or Washingtonia fan palm (taller).`,
    treesOf: "Tel Aviv",
    treeHint: " (palms as star-shaped frond crowns with a visible trunk)",
    materials: `Draw believable Tel Aviv \
materials: white/cream plaster Bauhaus blocks with rounded balconies, stone public buildings, glass towers, \
real window grids, balconies, shutters, rooftop solar heaters and AC units. Tall towers stay tall.`,
    trees: TREES,
  },
  stuttgart: {
    ground: "Streets, squares, parks, vineyards, rail yards, airport aprons and the river",
    country: "Germany",
    render: `The layout and every roof shape are exact (real \
pitched, hipped and flat roofs from the city's 3D building data); the colours and window patterns are stylised hints \
(grey = asphalt with lane markings, pale = pavement/plaza, green = grass/park, olive with fine stripes = vineyard, \
blue = water, brown lines = rail, terracotta = bike path). Tree crowns are colour-coded by species (see image 4): \
yellow-green = plane tree, lime or maple, dark green = horse chestnut, oak or beech, pale yellow-green small = birch, \
pink = ornamental cherry in bloom, dark blue-green narrow = spruce.`,
    treesOf: "Stuttgart",
    treeHint: " (broad rounded deciduous crowns in late-spring green, spruces as narrow dark cones)",
    materials: `Draw believable Stuttgart \
materials: yellow-beige and red sandstone (Schlossplatz palaces, churches, public buildings), pale plaster \
Gründerzeit and post-war blocks, red and brown clay-tile pitched roofs, grey slate, green copper on churches and \
palaces, glass and concrete offices, dormers, chimneys, real window grids, solar panels where the render shows them. \
Tall towers stay tall.`,
    trees: join(PIPELINE, "style", "trees-stuttgart.png"),
  },
  zagreb: {
    ground: "Streets, squares, the market, parks and tram tracks",
    country: "Croatia",
    render: `The layout and every roof shape are exact (real \
pitched, hipped and flat roofs from the city's 3D building data); the colours and window patterns are a stylised draft \
of the real ones (ochre, yellow, cream and pastel plaster, red-brown tile, green copper). Grey = asphalt, pale = \
pavement/plaza, green = grass/park, brown lines = tram tracks, the rows of red discs = the red market umbrellas of Dolac. \
Tree crowns are round deciduous crowns.`,
    treesOf: "Zagreb",
    treeHint: " (broad rounded deciduous crowns: plane trees, horse chestnuts, limes, in summer green)",
    materials: `Draw believable Zagreb \
materials: Austro-Hungarian blocks in ochre, Maria-Theresa yellow, cream, salmon and pastel plaster with cornices and \
tall windows, red and brown clay-tile roofs with dormers and chimneys, green copper on churches and public buildings. \
Keep every building's colour from image 1, and draw a church, tower or market only where image 1 shows one. Woods, \
parks, fields and water stay exactly that: never add buildings, streets or squares where image 1 shows trees, grass or \
water. Tall towers stay tall. Draw no trains, trams or buses anywhere (they are animated on top of the map): leave rail \
and tram tracks empty.`,
    trees: join(PIPELINE, "style", "trees-stuttgart.png"),
    inventionChecks: true,
  },
  // Kraków and Wieliczka (one region): painted like Tel Aviv and Zagreb. The house style is image 3, the Polish building
  // character comes from styleLocal; named buildings go to FACADES or landmarks, never here.
  wieliczka: {
    ground: "Streets, squares, parks, the river and its boulevards, fields, rail, tram tracks and streams",
    country: "Poland",
    render: `The layout and every roof shape are exact (real \
pitched, hipped and flat roofs from Poland's national 3D building models) and the roof colours come from the aerial \
photo; the walls' colours and window patterns are stylised hints (grey = asphalt with lane markings, pale = pavement/plaza, \
green = grass/park, beige-yellow = fields, blue = water, brown lines = rail and tram tracks). Tree crowns show the \
species of image 4 by shape: rounded crowns in several greens = lime, maple, oak, horse chestnut, ash; narrow airy \
pale crowns on white trunks = birch; small round crowns = fruit trees; tall narrow columns = poplar; broad drooping \
pale crowns = willow; dark tiered cones = spruce; a high flat crown on a bare trunk = pine; short dark columns = thuja.`,
    treesOf: "Kraków",
    treeHint: " (broad rounded deciduous crowns in the fresh green of image 1, spruces as dark cones, pines with high flat crowns)",
    materials: `Draw believable Kraków \
and Lesser Poland materials: historic tenement houses (kamienice) in cream, ochre, salmon, pale yellow and grey plaster with \
cornices, tall windows and red clay-tile roofs with dormers around courtyards; older districts mixing exposed red brick and \
plaster; Gothic churches in dark red brick with steep red tile or green copper roofs; 19th-century Austrian-era public \
buildings and villas in plaster and stone; interwar modernist blocks with plain pale walls and flat roofs; 1960s–80s \
prefabricated concrete blocks of flats in grey and pastel with long window bands and flat roofs; 1950s socialist-realist \
blocks in warm grey and beige with heavy cornices and arcades; small towns of plastered houses with red, brown or grey \
pitched roofs. Keep every building's colour and roof from image 1, and draw a church, tower or market only where image 1 \
shows one. Woods, parks, fields and water stay exactly that: never add buildings, streets or squares where image 1 shows \
trees, grass or water. Tall towers stay tall. Draw no trains, trams or buses anywhere (they are animated on top of the \
map): leave rail and tram tracks empty.`,
    trees: join(PIPELINE, "style", "trees-poland.png"),
    styleLocal: join(PIPELINE, "style", "reference-poland.png"),
    // Piotr's review of the Kraków pilots: asphalt, cars and shopfronts on the Old Town's pedestrian streets (the
    // render's blue cast shadows read as asphalt), plaster turned brick, greens that don't match the styled map
    rules: `- Pale cream, beige or stone-coloured ground in image 1 is PEDESTRIAN PAVING: squares, pedestrian streets, \
passages and courtyards (in Kraków's Old Town and Kazimierz most streets are car-free). Paint it as pale stone slabs or \
setts in the colour of image 1, with no asphalt, no lane markings, no crosswalks, no kerbs, no parked or moving cars, \
vans or bikes, and no market stalls, umbrellas, café gardens or shopfronts that image 1 doesn't show. Only the darker \
grey asphalt of image 1 is a road; cars only on asphalt and in car parks.
- Image 1 has soft blue-grey cast shadows on the ground and on walls. A shadow is not a surface: never paint a shadowed \
strip as asphalt, a road, water or another material; paint the surface under it in even daylight.
- Keep each wall's material and colour from image 1: plastered walls (white, cream, grey, yellow, ochre, pink, pastel) \
stay plaster in that colour; draw red brick only where image 1's wall is red-brown. Keep each roof's colour: grey metal \
roofs stay grey, red tile stays red, green copper stays green.
- Grass, lawns, parks and tree crowns keep the fresh, cool green of image 1: a clear mid green, never yellow-green, \
olive or late-summer brown.
`,
    // red 6 % (was 3.5 %): flagged windows at 3.5–6 % were suburbs with a few grey roofs painted red, or a window of
    // fields where one house made the share; invented red ground and brick-turned plaster run 13–24 %
    groundChecks: { pedAsphalt: 120, pedObjects: 40, redWalls: 0.06, redMinCells: 150, marginal: 1.5 },
    liftShadows: [0.60, 0.64, 0.80], // styles.ts poland castShadow
    matchVegetation: true,
  },
};

/** Optional image 5: a real orthophoto draped onto the same view (aerial.ts). */
const AERIAL_IMAGE = `5. aerial.png: a real aerial photo of the same place, draped onto the SAME camera view and pixel-aligned \
with image 1. Flat mid-grey areas are walls (the photo has no information there); black = nothing.
`;
const AERIAL_RULE = `- Image 5 is a guide for COLOURS AND MATERIALS of roofs and ground only: copy roof colours (clay tile, slate, \
copper, gravel, green roofs), solar panels, skylights, rooftop plant rooms, courtyard planting, paving colours and \
patterns, and where trees and lawns really are. Where it disagrees with images 1 and 2 about geometry \
(buildings, roof outlines, streets), images 1 and 2 win. Never copy its photographic look: no blur, haze, \
noise, photo shadows, smeared edges or tiny cars. Walls and facades come from image 1, drawn in the style of image 3.
`;

/** --ref: photos of what stands here (rides, tents…), for looks only. */
const REF_IMAGES = (from: number, n: number) => Array.from({ length: n }, (_, k) => `${from + k}. ref${k + 1}.png: a ground-level \
photo of the kind of objects that stand at this place (see the notes below). Use it ONLY for what those objects look like \
(shapes, colours, details), redrawn in the style of image 3. It says nothing about where anything stands, and never copy its \
photographic look.
`).join("");

/** Region's second style reference (Local.styleLocal): the local building character, in the house style. */
const STYLE_LOCAL_IMAGE = (n: number) => `${n}. style-local.png: a second STYLE REFERENCE showing the local architecture of \
{country}, drawn in the style of image 3.
`;
const STYLE_LOCAL_RULE = (n: number) => `- Take the rendering style (line, detail, colour, light) from image 3 and the local building \
character (roof shapes, materials, facade details, colours) from image ${n}. Like image 3, image ${n} is only a reference: \
never copy its buildings, layout or architecture into the painting.
`;

/** --aerial-input: roofs, ground and trees of image 1 are the draped orthophoto, walls the render. */
const HYBRID_RENDER = `Walls and facades come from the 3D model (exact \
geometry; their colours and window patterns are stylised hints). Streets, rail tracks, bridges, pedestrian \
squares, fountains and water are drawn from the map in flat clean colours: that is exact geometry. Everything \
else seen from above (roofs, courtyards, lawns, woods, tree crowns, car parks) is a REAL AERIAL PHOTO draped onto \
that model, so its colours and materials are true: green roofs, gravel roofs, solar panel arrays, skylights, \
rooftop plant rooms, paving, planting. The photo part is hazy and blurred and has photographic shadows, parked and moving cars and slightly \
ragged roof edges: none of that is wanted.`;
const HYBRID_RULE = `- Keep the real colours and materials of every roof and ground surface in image 1 (a green roof stays a \
green roof, a solar array stays a solar array in the same place, gravel stays gravel, lawns stay lawns) but redraw \
them crisply in the style of image 3, with clean straight roof edges from image 2. No photo shadows, haze, blur or \
noise; cars only parked along kerbs.
- The flat map-drawn streets, rail tracks, bridges, tunnel mouths, squares, fountains and water in image 1 are exact: \
keep every one where it is, at its width, with its kerbs, lanes, turning loops and outlines. Never move, narrow, \
straighten or redraw them to follow the photo, and never cover them with photo objects.
`;

/**
 * Facades the render can't know (no OSM colour/material, invisible from above): named in the prompt when the
 * building's footprint centre (OSM) falls inside the window.
 */
const FACADES: Array<{ region: string; name: string; lat: number; lon: number; facade: string }> = [
  {
    region: "stuttgart", name: "Stadtbibliothek am Mailänder Platz", lat: 48.79016, lon: 9.18312,
    facade: "a plain cube; all four facades are pale grey-white concrete with a strict grid of identical small square \
glass-block windows, no balconies, no colour",
  },
  {
    // the scene gives it the glass "tower" facade (height ≥ 45 m): the painter copied the glass
    region: "wieliczka", name: "Salesian church of St Stanislaus Kostka in Dębniki (1930s)", lat: 50.04968, lon: 19.92728,
    facade: "it is a CHURCH, not an office tower, although image 1 draws its walls as blue glass (a data error): walls of \
pale beige-grey plaster and light stone with tall narrow round-arched windows, no glass curtain wall, no window grid of an \
office; the tall square bell tower in the same pale stone with louvred openings near the top and a green copper cap with a \
cross; dark grey or green copper roofs",
  },
];

const CONTINUATION = `- The strip(s) along the {edges} edge(s) of image 1 are ALREADY-PAINTED neighbouring artwork. \
Reproduce them unchanged and continue the same palette and detail seamlessly into the rest.
`;

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    plan: { type: "boolean", default: false },
    window: { type: "string" },
    near: { type: "string" },
    radius: { type: "string", default: "1" },
    // repaint the windows over the buildings scene.ts swapped for OSM 3D shapes (data/derived/<area>/osm-parts.json)
    parts: { type: "boolean", default: false },
    force: { type: "boolean", default: false },
    // repaint windows painted before this time (e.g. after a style change); runs alongside a normal paint
    older: { type: "string" },
    assemble: { type: "boolean", default: false }, // only rebuild every art tile from the windows (with --near: those under these windows)
    changed: { type: "boolean", default: false }, // with --assemble: only tiles under windows painted since they were built
    out: { type: "string" }, // with --assemble: write the art tiles here instead of paint/ (a preview to compare)
    j: { type: "string", default: "3" },
    model: { type: "string" },
    effort: { type: "string" },
    center: { type: "string", default: "32.0715,34.7745" }, // lat,lon painted first (Rothschild / Dizengoff / beach)
    // aerial source (aerial.ts): add its draped orthophoto as image 5 (colour/material guide)
    aerial: { type: "string" },
    // with --aerial: bake the orthophoto into image 1 (roofs/ground/trees) instead of attaching it as image 5
    "aerial-input": { type: "boolean", default: false },
    // coarse-to-fine: a low-res painting of a whole block (e.g. one Codex image of the Wasen) becomes image 1 of every
    // window, upscaled, so all windows refine ONE agreed layout instead of each inventing its own;
    // --guide-frame x,y,w,h = the global art-px box the guide image covers
    guide: { type: "string" },
    "guide-frame": { type: "string" },
    // experiments: windows/paint/work go to <dir>-<tag> (export only reads paint/)
    tag: { type: "string" },
    // painted (detailed, the Tel Aviv look) | simple (flat fills, outlines, low-poly trees; see SIMPLE_STYLE)
    look: { type: "string", default: "painted" },
    // extra prompt line for this run (cutouts: what the building at the window centre is and how it looks)
    hint: { type: "string" },
    // extra reference photos, comma-separated (public domain / CC0 only: their pixels reach the painting): what the
    // objects of this place look like (e.g. fairground rides), never where they stand
    ref: { type: "string" },
    // only windows that touch the region's outline (places.ts outline; a grid region's city boundary)
    outline: { type: "boolean", default: false },
    // skip unpainted windows whose building footprint share (windowplan.ts) is below this, that hold fewer than
    // MIN_BUILDINGS_N buildings and less than MIN_TREES tree cover: open fields and water keep the styled render, faded into the painted
    // neighbours across the overlap (Kraków: 0.02)
    "min-buildings": { type: "string" },
    // seam previews (with --tag and --assemble): treat these windows as skipped, e.g. "-17_-29,-22_-33"
    skip: { type: "string" },
  },
});
const GUIDE = args.guide ? { file: args.guide, box: args["guide-frame"]!.split(",").map(Number) } : null;
if (GUIDE && (GUIDE.box.length !== 4 || !existsSync(GUIDE.file))) throw new Error("--guide <png> needs --guide-frame x,y,w,h");
const GUIDE_IMAGE = `1. input.png: a LOW-RESOLUTION PAINTING of this exact place, upscaled (so it looks soft and blurry): the APPROVED \
DESIGN of this area, orthographic camera tilted 45° down, ~256 m across. Redraw it SHARP at full resolution.
`;
const GUIDE_RULE = `- Image 1 is the approved layout: keep every tent, ride, stall row, path, tree and building exactly where and as \
large as it is in image 1; only make it crisp and detailed. Where image 2 (the ground before the event) disagrees with \
image 1, follow image 1.
`;
const REFS = args.ref ? args.ref.split(",").map((f) => f.trim()).filter(Boolean) : [];
for (const f of REFS) if (!existsSync(f)) throw new Error(`--ref: ${f} not found`);
const areaName = positionals[0] ?? "tlv-core";
const base = join(DERIVED, areaName);
const manifest = readJson(join(base, "manifest.json"));
const AREA = openArea(areaName), title = AREA.title;
// Kraków: Wieliczka's prompt, assembled with tone fields (Wieliczka's own tiles keep the single offsets)
LOCAL.krakow ??= process.env.TONE_FIELD !== "0" // approved city-wide 2026-12-03
  // fields: 250 random Kraków windows (132 with fields), the warmer quartile (the median looked washed out); water: the
  // median of 67 mid-2 windows with a good stretch of bright Wisła (the pilot's sample came out dark navy)
  ? { ...LOCAL.wieliczka, toneField: true, surfaces: { field: [236, 200, 124], water: [6, 126, 191] } }
  : LOCAL.wieliczka;
const local = LOCAL[AREA.region] ?? LOCAL[REGIONS[AREA.region].gridOf ?? ""];
if (!local) throw new Error(`paint: no prompt for region ${AREA.region} (LOCAL in paint.ts)`);
const OLDER = args.older ? new Date(args.older).getTime() : 0;
const mtime = (f: string) => (existsSync(f) ? statSync(f).mtimeMs : 0);
/** painted in the current style (with --older, windows painted before the cut-off don't count) */
const current = (i: number, j: number) => existsSync(winFile(i, j)) && mtime(winFile(i, j)) >= OLDER;
const tileSet = new Set<string>(manifest.tiles.map((t: any) => `${t.x}_${t.y}`));
const SUFFIX = args.tag ? `-${args.tag}` : "";
const winDir = join(base, `windows${SUFFIX}`);
mkdirSync(winDir, { recursive: true });

/** A render or height tile of this area, else of any other area of the region (all share the region's grid). */
const SIBLINGS = Object.entries(AREAS).filter(([n, a]) => a.region === AREA.region && n !== areaName).map(([n]) => join(DERIVED, n));
function regionFile(kind: "render" | "height", tx: number, ty: number) {
  const own = join(base, kind, `${tx}_${ty}.png`);
  if (existsSync(own)) return own;
  return SIBLINGS.map((d) => join(d, kind, `${tx}_${ty}.png`)).find((f) => existsSync(f)) ?? own;
}
const renderFile = (tx: number, ty: number) => regionFile("render", tx, ty);
const winFile = (i: number, j: number) => join(winDir, `${i}_${j}.png`);

/** Crop a global-pixel box out of tiles produced by `load(tx, ty)` (1024² PNG buffers or null). */
async function cropGlobal(x: number, y: number, w: number, h: number,
  load: (tx: number, ty: number) => Promise<Buffer | null> = async (tx, ty) =>
    existsSync(renderFile(tx, ty)) ? sharp(renderFile(tx, ty)).png().toBuffer() : null) {
  const comps: OverlayOptions[] = [];
  for (let ty = Math.floor(y / T); ty <= Math.floor((y + h - 1) / T); ty++)
    for (let tx = Math.floor(x / T); tx <= Math.floor((x + w - 1) / T); tx++) {
      const buf = await load(tx, ty);
      if (!buf) continue;
      const left = tx * T - x, top = ty * T - y;
      const sx = Math.max(0, -left), sy = Math.max(0, -top);
      const width = Math.min(T - sx, w - Math.max(0, left)), height = Math.min(T - sy, h - Math.max(0, top));
      comps.push({ input: await sharp(buf).extract({ left: sx, top: sy, width, height }).toBuffer(), left: Math.max(0, left), top: Math.max(0, top) });
    }
  return sharp({ create: { width: w, height: h, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } } }).composite(comps);
}

/** Height pass as a grayscale structure image: black = ground, white = 60 m above `ground`. */
async function heightTile(tx: number, ty: number, ground: number): Promise<Buffer | null> {
  const f = regionFile("height", tx, ty);
  if (!existsSync(f)) return null;
  const h = await readHeights(f);
  const g = Buffer.alloc(h.length);
  for (let i = 0; i < h.length; i++) g[i] = Number.isNaN(h[i]) ? 0 : Math.max(0, Math.min(255, Math.sqrt(Math.max(0, h[i] - ground) / 60) * 255));
  return sharp(g, { raw: { width: 256, height: 256, channels: 1 } }).resize(T, T, { kernel: "cubic" }).png().toBuffer();
}

/** Local ground level of a window: low percentile of all surface heights it covers. */
async function windowGround(x: number, y: number) {
  const all: number[] = [];
  for (let ty = Math.floor(y / T); ty <= Math.floor((y + WIN - 1) / T); ty++)
    for (let tx = Math.floor(x / T); tx <= Math.floor((x + WIN - 1) / T); tx++) {
      const f = regionFile("height", tx, ty);
      if (existsSync(f)) for (const v of await readHeights(f)) if (!Number.isNaN(v) && v > seaH() - 0.5) all.push(v);
    }
  all.sort((a, b) => a - b);
  return all[Math.floor(all.length * 0.05)] ?? seaH();
}

function windows(): Array<[number, number]> {
  const out = new Set<string>();
  for (const k of tileSet) {
    const [tx, ty] = k.split("_").map(Number);
    for (let j = Math.floor((ty * T - WIN) / STRIDE) + 1; j * STRIDE < (ty + 1) * T; j++)
      for (let i = Math.floor((tx * T - WIN) / STRIDE) + 1; i * STRIDE < (tx + 1) * T; i++)
        out.add(`${i}_${j}`);
  }
  return [...out].map((s) => s.split("_").map(Number) as [number, number]);
}

const HYBRID = !!args.aerial && args["aerial-input"];
if (!["painted", "simple"].includes(args.look!)) throw new Error(`--look painted|simple (got ${args.look})`);
const SIMPLE = args.look === "simple";
/** Hybrid paintings follow the photo, not the render, so they correlate less with it (0.48-0.57 when right). */
const minMatch = HYBRID ? 0.35 : MIN_MATCH;
/** Render tile with the draped orthophoto on every surface that isn't a wall (aerial.ts marks walls 128 grey)
 *  or masked map geometry (aerial.ts mask/). */
async function hybridTile(tx: number, ty: number): Promise<Buffer | null> {
  if (!existsSync(renderFile(tx, ty))) return null;
  const af = join(base, `aerial-${args.aerial}`, `${tx}_${ty}.png`);
  if (!existsSync(af)) return sharp(renderFile(tx, ty)).png().toBuffer();
  const r = await sharp(renderFile(tx, ty)).removeAlpha().raw().toBuffer(), a = await sharp(af).removeAlpha().raw().toBuffer();
  // simple look: a median (2.25 m) flattens photo grain (gravel, cars, roof clutter) but keeps surface edges
  const flat = SIMPLE ? await sharp(af).removeAlpha().median(9).raw().toBuffer() : a;
  // data mask (aerial.ts): streets, rails, squares, water and bridge decks keep the render's exact OSM geometry
  const mf = join(base, "mask", `${tx}_${ty}.png`);
  const mask = existsSync(mf) ? await sharp(mf).extractChannel(0).raw().toBuffer() : null;
  for (let k = 0; k < a.length; k += 3) {
    const wall = a[k] === 128 && a[k + 1] === 128 && a[k + 2] === 128, none = !a[k] && !a[k + 1] && !a[k + 2];
    if (!wall && !none && !mask?.[k / 3]) { r[k] = flat[k]; r[k + 1] = flat[k + 1]; r[k + 2] = flat[k + 2]; }
  }
  return sharp(r, { raw: { width: T, height: T, channels: 3 } }).png().toBuffer();
}

async function composeInput(i: number, j: number, file: string, heightFile: string) {
  const ground = await windowGround(i * STRIDE, j * STRIDE);
  await (await cropGlobal(i * STRIDE, j * STRIDE, WIN, WIN, (tx, ty) => heightTile(tx, ty, ground))).png().toFile(heightFile);
  // lift baked photogrammetry shadows so footprints and streets read clearly
  // (not in the simple look: the contrast lift turns photo grain into texture the model copies)
  let render = await (await cropGlobal(i * STRIDE, j * STRIDE, WIN, WIN, HYBRID ? hybridTile : undefined)).png().toBuffer();
  if (local.liftShadows) render = await liftShadows(render, i, j, local.liftShadows);
  const crop = sharp(render).removeAlpha();
  const lifted = await (SIMPLE ? crop : crop.clahe({ width: 128, height: 128, maxSlope: 2 }).modulate({ saturation: 1.1 })).png().toBuffer();
  let img = sharp(lifted);
  if (GUIDE) { // the guide's part of this window, upscaled to art px, over the render (outside the guide's box)
    const [gx, gy, gw, gh] = GUIDE.box, gm = await sharp(GUIDE.file).metadata(), s = gm.width! / gw;
    const x0 = Math.max(gx, i * STRIDE), y0 = Math.max(gy, j * STRIDE), x1 = Math.min(gx + gw, i * STRIDE + WIN), y1 = Math.min(gy + gh, j * STRIDE + WIN);
    if (x1 > x0 && y1 > y0) {
      const part = await sharp(GUIDE.file).removeAlpha()
        .extract({ left: Math.floor((x0 - gx) * s), top: Math.floor((y0 - gy) * s), width: Math.max(1, Math.round((x1 - x0) * s)), height: Math.max(1, Math.round((y1 - y0) * s)) })
        .resize(x1 - x0, y1 - y0, { kernel: "lanczos3", fit: "fill" }).png().toBuffer();
      img = sharp(await img.composite([{ input: part, left: x0 - i * STRIDE, top: y0 - j * STRIDE }]).png().toBuffer());
    }
  }
  const comps: OverlayOptions[] = [];
  const edges: string[] = [];
  // already-painted neighbours on any side: paste their overlap strip so this window continues them
  const sides: Array<[string, number, number, { left: number; top: number; width: number; height: number }, number, number]> = [
    ["left", i - 1, j, { left: STRIDE, top: 0, width: OVERLAP, height: WIN }, 0, 0],
    ["right", i + 1, j, { left: 0, top: 0, width: OVERLAP, height: WIN }, STRIDE, 0],
    ["top", i, j - 1, { left: 0, top: STRIDE, width: WIN, height: OVERLAP }, 0, 0],
    ["bottom", i, j + 1, { left: 0, top: 0, width: WIN, height: OVERLAP }, 0, STRIDE],
  ];
  for (const [side, ni, nj, box, left, top] of sides) {
    if (!current(ni, nj)) continue; // old-style neighbours are being repainted too: don't continue them
    comps.push({ input: await sharp(winFile(ni, nj)).resize(WIN, WIN).extract(box).toBuffer(), left, top });
    edges.push(side);
  }
  await sharp(await img.png().toBuffer()).composite(comps).png().toFile(file);
  return edges;
}

/** Is `out` (nearly) the same picture as `input`? Mean channel difference below 2 at 256 px. */
async function copiedInput(out: string, input: string) {
  const px = (f: string) => sharp(f).removeAlpha().resize(256, 256, { fit: "fill" }).raw().toBuffer();
  const [a, b] = await Promise.all([px(out), px(input)]);
  let d = 0;
  for (let k = 0; k < a.length; k++) d += Math.abs(a[k] - b[k]);
  return d / a.length < 2;
}

/** Codex/ChatGPT usage or rate limit: every worker pauses until `resumeAt`, then retries. */
let resumeAt = 0, backoff = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LIMIT = /usage limit|rate.?limit|too many requests|\b429\b|quota/i;

/** How long a limit message asks us to wait (ms); falls back to exponential backoff 5 → 60 min. */
function limitWait(log: string) {
  const resets = log.match(/resets_in_seconds\\?":\s*(\d+)/); // image tool: JSON error with the exact reset
  if (resets) return Number(resets[1]) * 1000 + 60_000;
  const at = log.match(/try again at ([0-9]{1,2}:[0-9]{2}\s*(?:[AP]M)?)/i);
  if (at) {
    const [, t] = at, [h, m] = t.match(/\d+/g)!.map(Number), pm = /pm/i.test(t), am = /am/i.test(t);
    const d = new Date();
    d.setHours(pm && h < 12 ? h + 12 : am && h === 12 ? 0 : h, m, 0, 0);
    if (d.getTime() < Date.now()) d.setDate(d.getDate() + 1);
    return d.getTime() - Date.now() + 60_000;
  }
  const inMin = log.match(/try again in (\d+)\s*(second|minute|hour)/i);
  if (inMin) return Number(inMin[1]) * ({ second: 1e3, minute: 6e4, hour: 36e5 } as Record<string, number>)[inMin[2].toLowerCase()] + 30_000;
  backoff = Math.min(60, backoff ? backoff * 2 : 5);
  return backoff * 60_000;
}

/**
 * Painter: the Codex CLI (ChatGPT plan, the default) or an image model through fal.ai (PAINT_BACKEND=fal: pay per
 * call, many windows at once). The bake-off on Zagreb (Nov 2026) picked openai/gpt-image-2.6/sunburst/edit at "high".
 * google/nano-banana-2.1/edit changes the layout least (a retouched render more than a painting, ~$0.03): Zagreb's
 * last windows, where gpt-image kept inventing buildings on fields and woods, were filled with it.
 * Every fal call's billed cost (x-fal-billable-units, USD) goes to paint-spend.jsonl; PAINT_BUDGET_USD stops new calls.
 */
const BACKEND = process.env.PAINT_BACKEND ?? "codex";
const FAL_ENDPOINT = process.env.PAINT_FAL_ENDPOINT ?? "openai/gpt-image-2.6/sunburst/edit";
const FAL_QUALITY = process.env.PAINT_QUALITY ?? "high";
/** Google's image models on fal (Nano Banana) take an aspect ratio and a resolution, not a size and a quality */
const GOOGLE = /nano-banana|gemini/.test(FAL_ENDPOINT);
const BUDGET = Number(process.env.PAINT_BUDGET_USD) || Infinity;
const SPEND = join(base, "paint-spend.jsonl");
const spendLog: Array<{ usd?: number }> = existsSync(SPEND) ? readFileSync(SPEND, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
let spent = spendLog.reduce((a, l) => a + (l.usd || 0), 0);
/** cost held back for calls in flight (-j workers call at once): the most one call has cost so far, $0.20 before any */
let reserved = 0, perCall = Math.max(0.2, ...spendLog.map((l) => l.usd || 0));
const overBudget = () => BACKEND === "fal" && spent + reserved + perCall > BUDGET;

/**
 * USD per billable unit of the endpoint (fal's pricing API): gpt-image-2.6 and Nano Banana 2.1 bill in dollar units,
 * Nano Banana Pro per image ($0.15). Unknown: 1 (the units are logged too, so the ledger can be corrected).
 */
let price: Promise<number> | undefined;
function unitPrice(): Promise<number> {
  price ??= fetch(`https://api.fal.ai/v1/models/pricing?endpoint_id=${encodeURIComponent(FAL_ENDPOINT)}`,
    { headers: { Authorization: `Key ${process.env.FAL_KEY}` }, signal: AbortSignal.timeout(30_000) })
    .then((r) => r.json()).then((j: any) => Number(j.prices?.[0]?.unit_price) || 1).catch(() => 1);
  return price;
}

async function falPaint(cwd: string, prompt: string, id: string): Promise<void> {
  const log = join(cwd, "codex.log");
  if (overBudget()) { writeFileSync(log, `budget of $${BUDGET} reached`); return; }
  // the API gets the images directly: drop the Codex-only instructions (use the tool, copy the file)
  let text = prompt.replace(/^Use your image generation tool\. /, "").replace(/\s*When done, copy[\s\S]*$/, "").trim();
  // Google's models keep the render's own look unless told otherwise: paint like the painted edge strips
  if (GOOGLE && text.includes("ALREADY-PAINTED")) text += "\nRepaint ALL of image 1 in the exact style of its already-painted edge strips: the same small, "
    + "finely drawn tree crowns, the same light ground showing between them, the same colours and brightness. No part of the "
    + "result may keep the flat, chunky look of the 3D render: it must be impossible to tell where the strips end.";
  const uri = (f: string) => `data:image/png;base64,${readFileSync(join(cwd, f)).toString("base64")}`;
  let r: Response | undefined, j: any = {}, usd = 0;
  for (let attempt = 1; attempt <= 5; attempt++) {
    if (overBudget()) { writeFileSync(log, `budget of $${BUDGET} reached`); return; }
    const hold = perCall;
    reserved += hold;
    try {
      r = await fetch(`https://fal.run/${FAL_ENDPOINT}`, {
        method: "POST", headers: { Authorization: `Key ${process.env.FAL_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: text, image_urls: ["input.png", "height.png", "style.png", "trees.png", ...(local.styleLocal ? ["style-local.png"] : [])].map(uri),
          num_images: 1, output_format: "png",
          ...(GOOGLE ? { aspect_ratio: "1:1", resolution: "1K", ...(process.env.PAINT_THINKING ? { thinking_level: process.env.PAINT_THINKING } : {}) } : { image_size: { width: WIN, height: WIN }, quality: FAL_QUALITY }) }),
        signal: AbortSignal.timeout(600_000),
      });
      const units = Number(r.headers.get("x-fal-billable-units") ?? 0);
      usd = units * (await unitPrice());
      spent += usd;
      perCall = Math.max(perCall, usd);
      appendFileSync(SPEND, JSON.stringify({ window: id, usd, units, status: r.status, request: r.headers.get("x-fal-request-id"), at: new Date().toISOString() }) + "\n");
      j = await r.json().catch(() => ({}));
    } catch (err) { // no response: nothing billed, call again
      writeFileSync(log, String(err));
      r = undefined;
      await sleep(10_000 * attempt);
      continue;
    } finally {
      reserved -= hold;
    }
    if (r.status === 429 || r.status >= 500) { writeFileSync(log, JSON.stringify(j)); await sleep(20_000 * attempt); continue; }
    break;
  }
  if (!r || !r.ok || !j.images?.[0]?.url) { if (r) writeFileSync(log, JSON.stringify(j)); return; }
  // the image is paid for: retry only its download, never the generation
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const d = await fetch(j.images[0].url, { signal: AbortSignal.timeout(120_000) });
      if (!d.ok) throw new Error(`HTTP ${d.status}`);
      const img = Buffer.from(await d.arrayBuffer());
      // Google's models pick their own pixel size for 1:1 at 1K: back to the window's
      const meta = await sharp(img).metadata();
      writeFileSync(join(cwd, "out.png"), meta.width === WIN && meta.height === WIN ? img : await sharp(img).resize(WIN, WIN, { fit: "fill" }).png().toBuffer());
      writeFileSync(log, `fal ${FAL_ENDPOINT} ${FAL_QUALITY} $${usd} request ${r.headers.get("x-fal-request-id")}`);
      return;
    } catch (err) {
      writeFileSync(log, `paid image ${j.images[0].url} not downloaded: ${String(err)}`);
      await sleep(5_000 * attempt);
    }
  }
}

function codexWindow(cwd: string, prompt: string): Promise<void> {
  const images = ["input.png", "height.png", "style.png", "trees.png", ...(args.aerial && !HYBRID ? ["aerial.png"] : []), ...REFS.map((_, k) => `ref${k + 1}.png`),
    ...(local.styleLocal ? ["style-local.png"] : [])];
  return codex(cwd, images, prompt.replace("{files}", images.join(", ")).replace("{count}", String(images.length)), { model: args.model, effort: args.effort });
}

/** Share of a window's surface at sea level (from the height pass). */
async function seaFraction(i: number, j: number) {
  let wet = 0, n = 0;
  for (let y = j * STRIDE; y < j * STRIDE + WIN; y += 32)
    for (let x = i * STRIDE; x < i * STRIDE + WIN; x += 32) {
      const tx = Math.floor(x / T), ty = Math.floor(y / T), f = regionFile("height", tx, ty);
      if (!existsSync(f)) continue;
      const h = (await readHeights(f))[Math.floor((y - ty * T) / 4) * 256 + Math.floor((x - tx * T) / 4)];
      n++;
      if (h <= seaH() + 0.3) wet++;
    }
  return n ? wet / n : 0;
}

/** Mean brightness of each cell of an 8×8 grid (catches black bands or patches a mean over the image hides). */
async function cells(file: string | Buffer) {
  const d = await sharp(file).removeAlpha().resize(8, 8, { fit: "fill" }).raw().toBuffer();
  return Array.from({ length: 64 }, (_, k) => (d[k * 3] + d[k * 3 + 1] + d[k * 3 + 2]) / 3);
}

/**
 * Share of a painting's area that is roof tile (red/orange, saturated) with no roof in the render within ~16 m:
 * buildings the model invented. Normal paintings stay under ~3 %; invented towns in woods reach 10–16 %.
 */
async function inventedRoofs(out: string, input: string) {
  const mask = async (f: string) => {
    const d = await sharp(f).removeAlpha().resize(128, 128, { fit: "fill" }).raw().toBuffer(), m = new Uint8Array(128 * 128);
    for (let k = 0; k < m.length; k++) { const r = d[k * 3], g = d[k * 3 + 1], b = d[k * 3 + 2]; m[k] = r > 120 && r > g * 1.35 && r > b * 1.6 ? 1 : 0; }
    return m;
  };
  const [pm, rm] = [await mask(out), await mask(input)];
  let invented = 0;
  for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) {
    if (!pm[y * 128 + x]) continue;
    let near = false;
    for (let dy = -3; dy <= 3 && !near; dy++) for (let dx = -3; dx <= 3 && !near; dx++) {
      const yy = y + dy, xx = x + dx;
      near = yy >= 0 && xx >= 0 && yy < 128 && xx < 128 && rm[yy * 128 + xx] === 1;
    }
    if (!near) invented++;
  }
  return invented / (128 * 128);
}
const MAX_INVENTED = 0.04;

/** Share of pixels with a strong edge (256 px greyscale): good paintings stay within ~1.0–1.4× their render's. */
async function edgeDensity(f: string) {
  const N = 256, g = await sharp(f).removeAlpha().greyscale().resize(N, N, { fit: "fill" }).raw().toBuffer();
  let e = 0;
  for (let y = 1; y < N - 1; y++) for (let x = 1; x < N - 1; x++)
    if (Math.hypot(g[y * N + x + 1] - g[y * N + x - 1], g[(y + 1) * N + x] - g[(y - 1) * N + x]) > 40) e++;
  return e / ((N - 2) * (N - 2));
}
/**
 * Open land painted built-up (Kraków, Dec 2026): per 32 px cell, the share of "open" pixels (vegetation green, field
 * yellow, water blue) in the render, built-up pixels (greys, red tile) in the painting. `invented` is the share of
 * cells at least 70 % open in the render and at least 50 % built-up in the painting: a town painted over meadows, woods
 * or a river (a call that painted another place, or from its own prompt). Good paintings stay ≤ 3.3 %, the invented
 * towns found on the live map scored 7–36 %. The whole-window
 * match (register.ts) and edge densities missed them: the render's trees and fields have structure of their own.
 */
async function openLandInvented(out: string, input: string) {
  const N = 256, C = 8, G = N / C;
  const open = (r: number, g: number, b: number) => {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), sat = mx ? (mx - mn) / mx : 0;
    if (sat < 0.22) return false;
    return (b > r && b > g * 0.95) || (g >= r * 0.9 && g > b * 1.15);
  };
  // built-up in the painting: greys (roofs, walls, streets) and red tile; not the saturated orange it paints fields in
  const built = (r: number, g: number, b: number) => {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), sat = mx ? (mx - mn) / mx : 0, v = mx / 255, d = mx - mn;
    const h = d ? 60 * (mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4) : 0;
    return (sat < 0.18 && v > 0.3 && v < 0.93) || ((h <= 18 || h >= 345) && sat > 0.45 && v > 0.35 && v < 0.88);
  };
  const cellsOf = async (f: string, test: (r: number, g: number, b: number) => boolean) => {
    const d = await sharp(f).removeAlpha().resize(N, N, { fit: "fill" }).raw().toBuffer(), c = new Float32Array(G * G);
    for (let p = 0; p < N * N; p++) if (test(d[p * 3], d[p * 3 + 1], d[p * 3 + 2])) c[Math.floor(Math.floor(p / N) / C) * G + Math.floor((p % N) / C)]++;
    for (let k = 0; k < c.length; k++) c[k] /= C * C;
    return c;
  };
  const [p, r] = [await cellsOf(out, built), await cellsOf(input, open)];
  let inv = 0;
  for (let c = 0; c < G * G; c++) if (r[c] >= 0.7 && p[c] >= 0.5) inv++;
  return inv / (G * G);
}

/** openLandInvented limit: above it a painting is refused (every region). */
export const MAX_OPEN_INVENTED = 0.06;

/** Structure invented on a nearly blank render (fields, tracks, squares): much busier painting than render. */
async function inventedStructure(out: string, input: string) {
  const [p, r] = [await edgeDensity(out), await edgeDensity(input)];
  return p - r > 0.15 && p > 2 * r;
}

/** Codex sometimes returns black bands or near-black images: any cell much darker than the render. */
async function hasDarkPatch(out: string | Buffer, input: string | Buffer) {
  const [o, n] = [await cells(out), await cells(input)];
  return o.some((v, k) => v < 40 && v < 0.5 * n[k]);
}

/** Blue everywhere and not dark (checked per cell). */
async function looksLikeSea(file: string) {
  const d = await sharp(file).removeAlpha().resize(8, 8, { fit: "fill" }).raw().toBuffer();
  for (let k = 0; k < 64; k++) if (d[k * 3 + 2] < 80 || d[k * 3 + 2] < d[k * 3] + 25) return false;
  return true;
}

/** Delete finished windows with a black band or patch the render doesn't have, so they get repainted. */
async function dropDarkWindows(wins: Array<[number, number]>) {
  let n = 0;
  for (const [i, j] of wins) {
    if (!existsSync(winFile(i, j))) continue;
    const render = await (await cropGlobal(i * STRIDE, j * STRIDE, WIN, WIN)).png().toBuffer();
    if (await hasDarkPatch(winFile(i, j), render)) { rmSync(winFile(i, j)); n++; console.warn(`  ${i}_${j}: black patch, will repaint`); }
  }
  if (n) console.log(`  dropped ${n} windows with black patches`);
}

const MAX_USES = 12;

async function facadeNotes(i: number, j: number) {
  const here = FACADES.filter((f) => f.region === AREA.region || f.region === REGIONS[AREA.region].gridOf);
  const pois = AREA.region === "israel-center" ? [] : await areaPois(areaName, AREA);
  if (!here.length && !pois.length) return "";
  const ground = await windowGround(i * STRIDE, j * STRIDE);
  const at = (lat: number, lon: number) => {
    const [x, y] = llhToPixel(lat, lon, ground), lx = Math.round(x - i * STRIDE), ly = Math.round(y - j * STRIDE);
    return lx >= 32 && ly >= 32 && lx < WIN - 32 && ly < WIN - 32 ? `(${lx}, ${ly})` : null;
  };
  const facades = here.map((f) => {
    const p = at(f.lat, f.lon);
    return p ? `- The building whose footprint is centred at about ${p} px in image 1 is the ${f.name}: ${f.facade}.\n` : "";
  }).join("");
  const uses = pois.map((p) => ({ ...p, px: at(p.lat, p.lon) })).filter((p) => p.px)
    .sort((a, b) => a.rank - b.rank).slice(0, MAX_USES).map((p) => `  - at about ${p.px} px: ${p.what}\n`).join("");
  return facades + (uses ? `- What some places in image 1 are (OpenStreetMap). Give each the look such a place has in \
reality (roof, canopy, colours, car park, yard), in the house style, on the building or ground already there; never \
add or move buildings, never write text, names or logos:\n${uses}` : "");
}

async function paintWindow(i: number, j: number) {
  if (existsSync(winFile(i, j)) && !args.force && !(OLDER && !current(i, j))) return;
  // open sea: reuse the painted sea texture (mirrored per window so repeats don't line up)
  if (existsSync(SEA) && (await seaFraction(i, j)) >= 0.995) {
    let img = sharp(SEA).resize(WIN, WIN);
    if ((i + j) & 1) img = img.flop();
    if (j & 1) img = img.flip();
    await writeAtomic(img.png(), winFile(i, j));
    console.log(`  ${i}_${j}: sea texture`);
    return;
  }
  const work = join(base, `work${SUFFIX}`, `${i}_${j}`);
  mkdirSync(work, { recursive: true });
  const edges = await composeInput(i, j, join(work, "input.png"), join(work, "height.png"));
  copyFileSync(SIMPLE ? STYLE_SIMPLE : STYLE, join(work, "style.png"));
  copyFileSync(local.trees, join(work, "trees.png"));
  if (local.styleLocal) copyFileSync(local.styleLocal, join(work, "style-local.png"));
  for (const [k, f] of REFS.entries()) await sharp(f).resize(1024, 1024, { fit: "inside" }).png().toFile(join(work, `ref${k + 1}.png`));
  if (args.aerial && !HYBRID) {
    const dir = join(base, `aerial-${args.aerial}`);
    const load = async (tx: number, ty: number) => (existsSync(join(dir, `${tx}_${ty}.png`)) ? sharp(join(dir, `${tx}_${ty}.png`)).png().toBuffer() : null);
    await (await cropGlobal(i * STRIDE, j * STRIDE, WIN, WIN, load)).removeAlpha().png().toFile(join(work, "aerial.png"));
  }
  const extra = (args.aerial && !HYBRID ? 1 : 0) + REFS.length, localN = 5 + extra; // style-local.png comes last
  let prompt = PROMPT.replace("{style}", SIMPLE ? SIMPLE_STYLE : PAINTED_STYLE).replace("{groundLook}", SIMPLE ? SIMPLE_GROUND : PAINTED_GROUND)
    .replace("{title}", title).replace("{country}", local.country).replace("{render}", HYBRID ? HYBRID_RENDER : local.render)
    .replace("{treesOf}", local.treesOf).replace("{treeHint}", local.treeHint).replace("{materials}", local.materials).replace("{ground}", local.ground).replace("{out}", join(work, "out.png"))
    .replace("{continuation}", edges.length ? CONTINUATION.replace("{edges}", edges.join(" and ")) : "")
    .replace("{count}", ["Four", "Five", "Six", "Seven", "Eight", "Nine"][extra + (local.styleLocal ? 1 : 0)])
    .replace("{aerialImage}", (args.aerial && !HYBRID ? AERIAL_IMAGE : "") + REF_IMAGES(args.aerial && !HYBRID ? 6 : 5, REFS.length)
      + (local.styleLocal ? STYLE_LOCAL_IMAGE(localN).replace("{country}", local.country) : ""))
    .replace("{facades}", (await facadeNotes(i, j)) + (args.hint ? `- ${args.hint}\n` : ""))
    .replace("{aerialRule}", (HYBRID ? HYBRID_RULE : args.aerial ? AERIAL_RULE : "") + (GUIDE ? GUIDE_RULE : "")
      + (local.styleLocal ? STYLE_LOCAL_RULE(localN) : "") + (local.rules ?? ""));
  if (GUIDE) prompt = prompt.replace(/1\. input\.png:[^\n]*\n/, GUIDE_IMAGE);
  let best: { score: number; file: string; note: string } | null = null; // groundChecks: the least flawed attempt so far
  let lostImages = 0;
  for (let attempt = 1; attempt <= 3; attempt++) {
    while (Date.now() < resumeAt) await sleep(Math.min(60_000, resumeAt - Date.now()));
    if (overBudget()) { console.warn(`  ${i}_${j}: paint budget of $${BUDGET} reached ($${spent.toFixed(2)} spent), skipped`); return; }
    rmSync(join(work, "out.png"), { force: true });
    const t0 = Date.now();
    if (BACKEND === "fal") await falPaint(work, prompt, `${i}_${j}`);
    else await codexWindow(work, prompt);
    // a call that went looking for images outside its folder (other calls' inputs in /private/tmp) painted another place
    if (existsSync(join(work, "out.png")) && /rg --files[^\n]*\/(private\/)?tmp|krakow_refs|\/private\/tmp\/[\w-]+\.png/.test(readFileSync(join(work, "codex.log"), "utf8"))) {
      renameSync(join(work, "out.png"), join(work, "out-foreign-refs.png"));
      console.warn(`  ${i}_${j}: Codex read images outside its folder, output refused`);
    }
    // under a usage limit Codex has "finished" by copying input.png to out.png: that is no painting
    if (existsSync(join(work, "out.png")) && (await copiedInput(join(work, "out.png"), join(work, "input.png")))) {
      renameSync(join(work, "out.png"), join(work, "out-copied-input.png"));
      console.warn(`  ${i}_${j}: the output is a copy of the input, not a painting`);
    }
    if (!existsSync(join(work, "out.png"))) {
      const log = readFileSync(join(work, "codex.log"), "utf8"); // the whole log: the limit error comes before Codex's final reply
      if (LIMIT.test(log)) {
        const wait = limitWait(log);
        resumeAt = Math.max(resumeAt, Date.now() + wait);
        console.warn(`  ${i}_${j}: Codex limit reached, pausing all workers until ${new Date(resumeAt).toLocaleTimeString()}`);
        attempt--; // a limit is not the window's fault: retry without using up an attempt
        continue;
      }
      // the image tool lost the attached images, or Codex loaded only some of them with view_image ("requested the last
      // 5 conversation images, but only 3 were available": Kraków south-1, Dec 2026). No image made, nothing billed:
      // retry, without using up an attempt
      if (/conversation images, but only \d+ were available|only 0 were available/.test(log) && ++lostImages <= 10) {
        console.warn(`  ${i}_${j}: Codex lost the attached images, retrying (${lostImages})`);
        await sleep(3_000);
        attempt--;
        continue;
      }
    } else backoff = 0;
    if (existsSync(join(work, "out.png"))) {
      // geometric QA: undo any shift/scale drift; repaint if the output doesn't follow the render
      const r = await register(join(work, "input.png"), join(work, "out.png"));
      writeFileSync(join(work, "qa.json"), JSON.stringify(r));
      if ((await hasDarkPatch(join(work, "out.png"), join(work, "input.png"))) && attempt < 3) {
        console.warn(`  ${i}_${j}: black band or patch in the paint, repainting`);
        continue;
      }
      if (local.inventionChecks) {
        const invented = await inventedRoofs(join(work, "out.png"), join(work, "input.png"));
        if (invented > MAX_INVENTED && attempt < 3) {
          console.warn(`  ${i}_${j}: ${(invented * 100).toFixed(1)} % invented roofs (buildings the render doesn't have), repainting`);
          continue;
        }
        if (invented > MAX_INVENTED) { console.warn(`  ${i}_${j}: still inventing buildings after 3 attempts, left unpainted`); return; }
        if (await inventedStructure(join(work, "out.png"), join(work, "input.png"))) {
          if (attempt < 3) { console.warn(`  ${i}_${j}: painting far busier than its render (invented structure), repainting`); continue; }
          console.warn(`  ${i}_${j}: still inventing structure after 3 attempts, left unpainted`); return;
        }
      }
      const structured = r.texture >= MIN_TEXTURE; // open sea / empty land: correlation is meaningless
      if (structured && r.score < minMatch && attempt < 3) {
        console.warn(`  ${i}_${j}: match ${r.score.toFixed(2)} < ${minMatch}, repainting`);
        continue;
      }
      // below this it is another place, not a sloppy tracing: never kept, the window stays unpainted for a later run
      if (structured && r.score < 0.25) { console.warn(`  ${i}_${j}: match ${r.score.toFixed(2)} after 3 attempts: not this place, left unpainted`); return; }
      // another place or a town painted over open land (openLandInvented): refused on every attempt, never kept
      const openInv = await openLandInvented(join(work, "out.png"), join(work, "input.png"));
      // the bands against the plain render (input.png carries the neighbours' pasted strips)
      const plain = await (await cropGlobal(i * STRIDE, j * STRIDE, WIN, WIN)).png().toBuffer();
      const bandInv = await bandInvented(join(work, "out.png"), plain);
      writeFileSync(join(work, "layout.json"), JSON.stringify({ openInvented: openInv, bandInvented: bandInv }));
      if (openInv > MAX_OPEN_INVENTED || bandInv > MAX_BAND_INVENTED) {
        const why = openInv > MAX_OPEN_INVENTED ? `${(openInv * 100).toFixed(0)} % of open land painted built-up (another place or an invented town)`
          : `an edge band ${(bandInv * 100).toFixed(0)} % built-up over open land (a neighbour's invented strip carried over)`;
        if (attempt < 3) { console.warn(`  ${i}_${j}: ${why}, repainting`); continue; }
        console.warn(`  ${i}_${j}: ${why} after 3 attempts: left unpainted`); return;
      }
      const warp = structured && r.score > r.identity + 0.01;
      let note = "";
      if (local.groundChecks) {
        const reg = join(work, "registered.png"), g = local.groundChecks;
        await applyRegistration(join(work, "out.png"), reg, warp ? r : { ...r, scale: 1, dx: 0, dy: 0 });
        const { flaws: f } = await windowFlaws(await groundContext(), i, j, reg);
        const red = f.redWalls * f.walls >= (g.redMinCells ?? 0) ? f.redWalls / g.redWalls : 0;
        const score = Math.max(f.pedAsphaltCells! / g.pedAsphalt, f.pedObjectCells! / g.pedObjects, red);
        const limit = attempt === 2 && g.marginal ? g.marginal : 1; // a marginal second attempt is kept
        note = ` ground: ${f.pedAsphaltCells} m² asphalt, ${f.pedObjectCells} m² objects on pedestrian ground, ${(f.redWalls * 100).toFixed(1)} % red`;
        writeFileSync(join(work, "ground.json"), JSON.stringify({ attempt, score, ...f }));
        if (score > 1 && (!best || score < best.score)) { best = { score, file: join(work, "best.png"), note }; copyFileSync(reg, best.file); }
        if (score > limit && attempt < 3) { console.warn(`  ${i}_${j}: breaks the ground map (${note.trim()}), repainting`); continue; }
        if (score > 1 && score <= limit) console.warn(`  ${i}_${j}: marginal ground flaws on attempt 2 (${note.trim()}), kept`);
        if (score > limit && best && best.score < score) { copyFileSync(best.file, reg); note = best.note; }
        if (score > limit) console.warn(`  ${i}_${j}: still breaks the ground map after 3 attempts, kept the least flawed`);
        await writeAtomic(sharp(reg).png(), winFile(i, j));
        rmSync(reg, { force: true }); rmSync(join(work, "best.png"), { force: true });
      } else await applyRegistration(join(work, "out.png"), winFile(i, j), warp ? r : { ...r, scale: 1, dx: 0, dy: 0 });
      console.log(`  ${i}_${j}: ${((Date.now() - t0) / 1000).toFixed(0)}s edges=${edges.join("+") || "-"} match=${r.score.toFixed(2)}`
        + (structured ? "" : " (low texture)") + (warp ? ` shift=(${r.dx},${r.dy}) scale=${r.scale.toFixed(2)}` : "") + note);
      // keep qa.json + codex.log for debugging; the images are ~6 MB per window
      for (const f of ["input.png", "height.png", "style.png", "trees.png", "style-local.png", "aerial.png", "out.png", ...REFS.map((_, k) => `ref${k + 1}.png`)]) rmSync(join(work, f), { force: true });
      return;
    }
    console.error(`  ${i}_${j}: attempt ${attempt} failed, see ${join(work, "codex.log")}`);
  }
  // groundChecks: the last attempt gave no painting, keep the least flawed earlier one
  const kept = best as { file: string; note: string } | null;
  if (kept && existsSync(kept.file)) {
    await writeAtomic(sharp(kept.file).png(), winFile(i, j));
    rmSync(kept.file, { force: true });
    console.warn(`  ${i}_${j}: kept the least flawed attempt (${kept.note.trim()})`);
  }
}

/** Local.liftShadows: undo the render's cast shadow on pedestrian ground (bluish pixels of the paving). */
async function liftShadows(png: Buffer, i: number, j: number, shade: number[]) {
  const cls = await windowClasses(await groundContext(), i, j, false), N = WIN / 4;
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  for (let y = 0; y < WIN; y++) for (let x = 0; x < WIN; x++) {
    if (cls[Math.floor(y / 4) * N + Math.floor(x / 4)] !== PED) continue;
    const k = (y * WIN + x) * 3, blue = data[k + 2] - data[k];
    if (blue <= 4) continue; // sunlit paving is warm (red ≥ blue)
    const t = Math.min(1, (blue - 4) / 12); // soft shadow edges: partly
    for (let c = 0; c < 3; c++) data[k + c] = Math.min(255, Math.round(data[k + c] / (1 - t * (1 - shade[c]))));
  }
  return sharp(data, { raw: info }).png().toBuffer();
}

let vegCache: VegetationCache | null = null;
const vegetationCache = async () => (vegCache ??= new VegetationCache(await groundContext(), winDir));

/** Ground classes of the area for groundChecks (built once, on the first window that needs them). */
let groundCtx: ReturnType<typeof auditContext> | null = null;
const groundContext = () => (groundCtx ??= auditContext(areaName));

/** Feather-blend painted windows into 1024 art tiles; partly covered tiles fade into the render. */
// ---- sea colour harmonisation -------------------------------------------------------------------
// Codex paints open water in slightly different blues per window, which shows as window-sized
// rectangles. In each window, deep water (sea level, far from land) is shifted to the median
// deep-water colour of all windows, fading in from the shore so surf and harbours keep their colours.
const CELL = 8, PAD = 256, NEAR = 12, FULL = 28; // 8 px cells; fade from 12 to 28 cells (24 → 56 m) off the coast
const heightCache = new Map<string, Float32Array | null>();
async function heightAt(x: number, y: number) {
  const tx = Math.floor(x / T), ty = Math.floor(y / T), k = `${tx}_${ty}`;
  if (!heightCache.has(k)) {
    const f = regionFile("height", tx, ty);
    heightCache.set(k, existsSync(f) ? await readHeights(f) : null);
  }
  const h = heightCache.get(k);
  return h ? h[Math.floor((y - ty * T) / 4) * 256 + Math.floor((x - tx * T) / 4)] : NaN;
}

/** Per window cell (WIN/CELL)²: 0 on land or near the coast → 1 in open water. Null if no open water. */
async function deepWater(i: number, j: number) {
  const n = (WIN + 2 * PAD) / CELL, x0 = i * STRIDE - PAD, y0 = j * STRIDE - PAD;
  const d = new Float32Array(n * n);
  let any = false;
  for (let cy = 0; cy < n; cy++) for (let cx = 0; cx < n; cx++) {
    const h = await heightAt(x0 + cx * CELL + CELL / 2, y0 + cy * CELL + CELL / 2);
    const land = !Number.isNaN(h) && h > seaH() + 0.3;
    d[cy * n + cx] = land ? 0 : 1e9;
    if (!land && !Number.isNaN(h)) any = true;
  }
  if (!any) return null;
  // chamfer distance to land, in cells
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    let v = d[y * n + x];
    if (x) v = Math.min(v, d[y * n + x - 1] + 1);
    if (y) v = Math.min(v, d[(y - 1) * n + x] + 1);
    if (x && y) v = Math.min(v, d[(y - 1) * n + x - 1] + 1.414);
    if (y && x < n - 1) v = Math.min(v, d[(y - 1) * n + x + 1] + 1.414);
    d[y * n + x] = v;
  }
  for (let y = n - 1; y >= 0; y--) for (let x = n - 1; x >= 0; x--) {
    let v = d[y * n + x];
    if (x < n - 1) v = Math.min(v, d[y * n + x + 1] + 1);
    if (y < n - 1) v = Math.min(v, d[(y + 1) * n + x] + 1);
    if (x < n - 1 && y < n - 1) v = Math.min(v, d[(y + 1) * n + x + 1] + 1.414);
    if (y < n - 1 && x) v = Math.min(v, d[(y + 1) * n + x - 1] + 1.414);
    d[y * n + x] = v;
  }
  const m = WIN / CELL, w = new Float32Array(m * m), p = PAD / CELL;
  let deep = 0;
  for (let y = 0; y < m; y++) for (let x = 0; x < m; x++) {
    const h = await heightAt(i * STRIDE + x * CELL + CELL / 2, j * STRIDE + y * CELL + CELL / 2);
    if (Number.isNaN(h)) continue;
    const v = Math.min(1, Math.max(0, (d[(y + p) * n + x + p] - NEAR) / (FULL - NEAR)));
    w[y * m + x] = v;
    if (v >= 1) deep++;
  }
  return deep >= 64 ? w : null;
}

/** window -> [cell weights, RGB offset to the reference deep-water colour] */
const seaFix = new Map<string, [Float32Array, number[]]>();
async function harmoniseSea(saved?: number[]) {
  const means: Array<[string, Float32Array, number[]]> = [];
  for (const [i, j] of windows()) {
    if (!existsSync(winFile(i, j))) continue;
    const w = await deepWater(i, j);
    if (!w) continue;
    const m = WIN / CELL, px = await sharp(winFile(i, j)).removeAlpha().resize(m, m, { kernel: "cubic" }).raw().toBuffer();
    const sum = [0, 0, 0];
    let n = 0;
    for (let k = 0; k < m * m; k++) if (w[k] >= 1) { for (let c = 0; c < 3; c++) sum[c] += px[k * 3 + c]; n++; }
    means.push([`${i}_${j}`, w, sum.map((v) => v / n)]);
  }
  const ref = saved ?? [0, 1, 2].map((c) => means.map((m) => m[2][c]).sort((a, b) => a - b)[Math.floor(means.length / 2)]);
  for (const [k, w, mean] of means) seaFix.set(k, [w, mean.map((v, c) => ref[c] - v)]);
  console.log(`  sea: ${means.length} windows with open water, ${saved ? "saved " : ""}reference rgb(${ref.map(Math.round).join(",")})`);
  return ref;
}

/**
 * Window colour matching. Codex gives every window its own slight colour cast (measured: up to ±11 per channel
 * between neighbours in the strip they share), which the 64 px feather can't hide. One constant RGB offset per
 * window, solved so that neighbours agree in their overlaps (least squares, pulled weakly toward 0 so the
 * overall colour stays the painter's).
 */
/**
 * Colour offset per window, solved over every painted window of the REGION (all its areas), not this area alone: areas
 * overlap and export takes each tile from one of them, so offsets solved per area gave the same window different
 * colours in neighbouring areas, a checkerboard of tile-sized tint steps on the live map (Kraków, Dec 2026). The strip
 * means are cached per window (by file mtime) in data/derived/strips-<region>.json.
 */
async function windowOffsets(): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  const cacheFile = join(DERIVED, `strips-${AREA.region}${SUFFIX}.json`);
  const cache: Record<string, { mt: number; m: number[][] }> = existsSync(cacheFile) ? readJson(cacheFile) : {};
  // every painted window of the region: this area's folder first, then the siblings'
  const files = new Map<string, string>();
  for (const d of [winDir, ...SIBLINGS.map((s) => join(s, `windows${SUFFIX}`))]) {
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d)) if (f.endsWith(".png") && !files.has(f.slice(0, -4))) files.set(f.slice(0, -4), join(d, f));
  }
  // mean colour of each painted window's four overlap strips
  const strips = new Map<string, number[][]>(); // left, right, top, bottom
  let fresh = 0;
  for (const [key, file] of files) {
    const mt = statSync(file).mtimeMs;
    let m = cache[key]?.mt === mt ? cache[key].m : null;
    if (!m) {
      const px = await sharp(file).resize(WIN, WIN).removeAlpha().raw().toBuffer();
      m = [0, 1, 2, 3].map(() => [0, 0, 0]);
      for (let y = 0; y < WIN; y++) for (let x = 0; x < WIN; x++) {
        const s = (y * WIN + x) * 3;
        const which = [x < OVERLAP, x >= STRIDE, y < OVERLAP, y >= STRIDE];
        for (let k = 0; k < 4; k++) if (which[k]) for (let c = 0; c < 3; c++) m[k][c] += px[s + c];
      }
      m = m.map((v) => v.map((c) => c / (OVERLAP * WIN)));
      cache[key] = { mt, m }; fresh++;
    }
    strips.set(key, m);
    out.set(key, [0, 0, 0]);
  }
  for (const k of Object.keys(cache)) if (!files.has(k)) delete cache[k];
  if (fresh) writeAtomicJson(cacheFile, cache);
  // d: how much brighter window w is than neighbour n in their shared strip
  const links = new Map<string, Array<[string, number[]]>>();
  for (const [k, m] of strips) {
    const [i, j] = k.split("_").map(Number);
    for (const [n, mine, theirs] of [[`${i + 1}_${j}`, 1, 0], [`${i}_${j + 1}`, 3, 2]] as const) {
      const o = strips.get(n);
      if (!o) continue;
      const d = [0, 1, 2].map((c) => m[mine][c] - o[theirs][c]);
      links.set(k, [...(links.get(k) ?? []), [n, d]]);
      links.set(n, [...(links.get(n) ?? []), [k, d.map((v) => -v)]]);
    }
  }
  const PULL = 0.25; // weight of the pull toward 0 (vs 1 per neighbour)
  for (let it = 0; it < 400; it++)
    for (const [k, ls] of links) {
      const sum = [0, 0, 0];
      for (const [n, d] of ls) for (let c = 0; c < 3; c++) sum[c] += out.get(n)![c] - d[c];
      out.set(k, sum.map((v) => v / (ls.length + PULL)));
    }
  const worst = Math.max(0, ...[...out.values()].flat().map(Math.abs));
  if (out.size) console.log(`  colour match: ${out.size} windows, largest offset ${worst.toFixed(1)}`);
  return out;
}

/** Render pixel classes for surfaceMatch: the styled render's flat field and water colours. */
const renderField = (h: number, s: number, v: number) => h >= 38 && h <= 62 && s >= 0.25 && s <= 0.6 && v >= 0.6 && v <= 0.92;
const renderWater = (h: number, s: number) => h >= 190 && h <= 225 && s > 0.3;

/** Fields and water of a window brought to local.surfaces (see there); everything else untouched. */
async function surfaceMatch(i: number, j: number, px: Buffer): Promise<Buffer> {
  const sf = local.surfaces;
  if (!sf) return px;
  const R = (await crop(await groundContext(), "render", i * STRIDE, j * STRIDE)) as Buffer;
  const out = Buffer.from(px);
  for (const [kind, target] of [["field", sf.field], ["water", sf.water]] as const) {
    if (!target) continue;
    const m = Buffer.alloc(WIN * WIN), pm = Buffer.alloc(WIN * WIN * 3);
    let n = 0;
    for (let p = 0; p < WIN * WIN; p++) {
      const o = p * 3, [h, s, v] = hsv(R[o], R[o + 1], R[o + 2]), [ph, ps, pv] = hsv(px[o], px[o + 1], px[o + 2]);
      const hit = kind === "field"
        // the render decides where the surface is; the painting only has to not paint something else there (trees are
        // green, roads and paths grey), so pale field pixels count too (left out, they stayed as faint lighter patches)
        ? renderField(h, s, v) && ph >= 10 && ph <= 72 && ps > 0.08 && pv > 0.4
        : renderWater(h, s) && ph >= 170 && ph <= 240 && ps > 0.15;
      if (!hit) continue;
      m[p] = 255; pm[o] = px[o]; pm[o + 1] = px[o + 1]; pm[o + 2] = px[o + 2]; n++;
    }
    if (n < 2000) continue;
    // (a one-channel raw input comes back from sharp as three channels unless extracted)
    const blur = (b: Buffer, ch: 1 | 3, sigma: number) => {
      const img = sharp(b, { raw: { width: WIN, height: WIN, channels: ch } }).blur(sigma);
      return (ch === 1 ? img.extractChannel(0) : img).raw().toBuffer();
    };
    const [mb, pb, soft, wide] = await Promise.all([blur(m, 1, 32), blur(pm, 3, 32), blur(m, 1, 3), blur(m, 1, 128)]);
    for (let p = 0; p < WIN * WIN; p++) {
      // fields: only open farmland (a third or more field around), not the small lots in town Codex paints as pale ground
      const big = kind === "field" ? Math.min(1, Math.max(0, (wide[p] / 255 - 0.25) / 0.2)) : 1;
      const w = (soft[p] / 255) * big;
      if (w <= 0.01 || mb[p] < 8) continue;
      const o = p * 3, k = 255 / mb[p];
      for (let c = 0; c < 3; c++) out[o + c] = Math.max(0, Math.min(255, Math.round(out[o + c] + (target[c] - pb[o + c] * k) * w)));
    }
  }
  return out;
}

/**
 * Band steps (local.toneField): a window continues the neighbours painted before it from their 128 px edge strips in
 * its input, and Codex keeps those strips in the neighbour's tone, then switches to its own tone with a straight step
 * along the strip's inner edge (Kraków's fields: window-sized orange and pale squares). Per side, the step across that
 * line is measured per row (blurred colour just inside minus just outside), its running median over ±64 rows taken
 * (a house or road crossing the line doesn't count; a straight 128+ px tone step is never real content on this rotated
 * grid) and the strip shifted by it, so the strip carries the window's own tone and the overlap blend fades between
 * the two windows instead of a hard edge.
 */
async function unbandWindow(px: Buffer): Promise<Buffer> {
  const out = Buffer.from(px), steps = await bandSteps(px), sides = bandSides(WIN);
  for (let side = 0; side < 4; side++) {
    const at = sides[side], sm = steps[side];
    for (let t = 0; t < WIN; t++) {
      const dt = [sm[0][t], sm[1][t], sm[2][t]];
      if (Math.hypot(...dt) < 2) continue;
      for (let k = 0; k < OVERLAP; k++) {
        // full shift across the strip, eased over the last 8 px before the line so the shift itself leaves no edge
        const w = Math.min(1, (OVERLAP - 0.5 - k) / 8), s = at(t, k) * 3;
        for (let c = 0; c < 3; c++) out[s + c] = Math.max(0, Math.min(255, Math.round(out[s + c] + dt[c] * w)));
      }
    }
  }
  return out;
}

/** Cells per window side in the tone field: 128 px each, so the 128 px overlap is exactly one cell row or column. */
const TCELLS = WIN / OVERLAP;
/**
 * Tone field per window (local.toneField): a correction for each of its 8×8 cells, solved over every painted window
 * of the region so that the cells two neighbours share (the overlap) get the same mean colour, while the field stays
 * smooth inside each window and weakly pulled toward 0. Bilinear between cell centres when applied. Cell means are
 * cached per window (by file mtime) in data/derived/cells3-<region>.json, measured on the pixels assembly uses
 * (vegetation match, surfaces, band steps).
 */
async function toneFields(): Promise<Map<string, Float32Array>> {
  const N = TCELLS, NC = N * N, out = new Map<string, Float32Array>();
  const cacheFile = join(DERIVED, `cells3-${AREA.region}${SUFFIX}.json`); // cells3: measured on the pixels assembly uses
  const cache: Record<string, { mt: number; m: number[] }> = existsSync(cacheFile) ? readJson(cacheFile) : {};
  const files = new Map<string, string>();
  for (const d of [winDir, ...SIBLINGS.map((s) => join(s, `windows${SUFFIX}`))]) {
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d)) if (f.endsWith(".png") && !files.has(f.slice(0, -4))) files.set(f.slice(0, -4), join(d, f));
  }
  const means = new Map<string, number[]>();
  let fresh = 0;
  for (const [key, file] of files) {
    const mt = statSync(file).mtimeMs;
    let m = cache[key]?.mt === mt ? cache[key].m : null;
    if (!m) { // mean colour of each 128 px cell
      const [i, j] = key.split("_").map(Number);
      let big: Buffer = await sharp(file).resize(WIN, WIN).removeAlpha().raw().toBuffer();
      if (local.matchVegetation) big = await matchedWindow(await groundContext(), await vegetationCache(), i, j, big);
      if (local.surfaces) big = await surfaceMatch(i, j, big);
      big = await unbandWindow(big);
      m = new Array(NC * 3).fill(0);
      for (let y = 0; y < WIN; y++) for (let x = 0; x < WIN; x++) {
        const s = (y * WIN + x) * 3, c = (Math.floor(y / OVERLAP) * N + Math.floor(x / OVERLAP)) * 3;
        m[c] += big[s]; m[c + 1] += big[s + 1]; m[c + 2] += big[s + 2];
      }
      m = m.map((v) => Math.round((v / (OVERLAP * OVERLAP)) * 100) / 100);
      cache[key] = { mt, m }; fresh++;
      if (fresh % 200 === 0) { writeAtomicJson(cacheFile, cache); console.log(`  tone fields: ${fresh} windows measured`); } // the first pass is long
    }
    means.set(key, m);
    out.set(key, new Float32Array(NC * 3));
  }
  for (const k of Object.keys(cache)) if (!files.has(k)) delete cache[k];
  if (fresh) writeAtomicJson(cacheFile, cache);
  // links between cells two windows share: [other window's field, its cell, d = mine - theirs, weight]
  type Link = [Float32Array, number, number[], number];
  const links = new Map<string, Link[][]>();
  const linksOf = (k: string) => { let l = links.get(k); if (!l) links.set(k, (l = Array.from({ length: NC }, () => []))); return l; };
  const link = (a: string, ca: number, b: string, cb: number) => {
    const ma = means.get(a)!, mb = means.get(b)!;
    const d = [0, 1, 2].map((c) => ma[ca * 3 + c] - mb[cb * 3 + c]);
    // a cell where the two paintings differ in content (a house in one only) says little about tone: down-weighted
    const w = 1 / (1 + (Math.hypot(...d) / 40) ** 2);
    linksOf(a)[ca].push([out.get(b)!, cb, d, w]);
    linksOf(b)[cb].push([out.get(a)!, ca, d.map((v) => -v), w]);
  };
  for (const k of means.keys()) {
    const [i, j] = k.split("_").map(Number);
    const R = `${i + 1}_${j}`, D = `${i}_${j + 1}`, RD = `${i + 1}_${j + 1}`, RU = `${i + 1}_${j - 1}`;
    if (means.has(R)) for (let r = 0; r < N; r++) link(k, r * N + N - 1, R, r * N);
    if (means.has(D)) for (let c = 0; c < N; c++) link(k, (N - 1) * N + c, D, c);
    if (means.has(RD)) link(k, NC - 1, RD, 0);
    if (means.has(RU)) link(k, N - 1, RU, (N - 1) * N);
  }
  const SMOOTH = 1, PULL = 0.02; // weight of each in-window neighbour cell, and of the pull toward 0
  const keys = [...links.keys()];
  for (let it = 0; it < 600; it++)
    for (const k of keys) {
      const f = out.get(k)!, ls = links.get(k)!;
      for (let p = 0; p < NC; p++) {
        const px = p % N, py = Math.floor(p / N);
        let den = PULL, s0 = 0, s1 = 0, s2 = 0;
        for (const [g, q, d, w] of ls[p]) { s0 += w * (g[q * 3] - d[0]); s1 += w * (g[q * 3 + 1] - d[1]); s2 += w * (g[q * 3 + 2] - d[2]); den += w; }
        for (const [qx, qy] of [[px - 1, py], [px + 1, py], [px, py - 1], [px, py + 1]]) {
          if (qx < 0 || qy < 0 || qx >= N || qy >= N) continue;
          const q = (qy * N + qx) * 3;
          s0 += SMOOTH * f[q]; s1 += SMOOTH * f[q + 1]; s2 += SMOOTH * f[q + 2]; den += SMOOTH;
        }
        f[p * 3] = s0 / den; f[p * 3 + 1] = s1 / den; f[p * 3 + 2] = s2 / den;
      }
    }
  let worst = 0;
  for (const f of out.values()) for (let p = 0; p < f.length; p++) { f[p] = Math.max(-48, Math.min(48, f[p])); worst = Math.max(worst, Math.abs(f[p])); }
  if (out.size) console.log(`  tone fields: ${out.size} windows, largest correction ${worst.toFixed(1)}`);
  return out;
}

/**
 * Painted tone match (TONE_MATCH_PAINTED=1, off by default): neighbouring paintings give one field or lawn different
 * yellows or greens (Kraków's Bronowice: vertical strips one window wide). Per window, on its open ground (fields and
 * lawns), a low-frequency correction on its 8×8 cells, solved over the windows round the tiles being built so that the cells two
 * neighbours share (the overlap) get the same mean colour of open ground, measured on those pixels only. Applied
 * through a soft mask of the surface, so roads, roofs, water and trees keep their colour and the texture stays.
 */
// one class for fields and lawns: two paintings often give one field different crops (yellow in one, pale green in the
// other), so a field/grass split never linked them (tried: Bronowice unchanged)
type Surf = "open";
const SURFS: Surf[] = ["open"];
function paintedSurface(r: number, g: number, b: number): Surf | null {
  const [h, s, v] = hsv(r, g, b);
  if (s <= 0.15 || v <= 0.45) return null; // greys (roads, roofs, paths) and dark pixels (tree crowns, shadows)
  return h >= 15 && h <= 150 ? "open" : null;
}
/** Soft masks (0..1) of the two surfaces on a window's pixels, blurred 2 px so the correction has no edge. */
async function surfaceMasks(px: Buffer): Promise<Record<Surf, Buffer>> {
  const m = { open: Buffer.alloc(WIN * WIN) };
  for (let p = 0; p < WIN * WIN; p++) { const s = paintedSurface(px[p * 3], px[p * 3 + 1], px[p * 3 + 2]); if (s) m[s][p] = 255; }
  const blur = (b: Buffer) => sharp(b, { raw: { width: WIN, height: WIN, channels: 1 } }).blur(2).extractChannel(0).raw().toBuffer();
  return { open: await blur(m.open) };
}
/** Minimum surface pixels in a 128 px cell for its mean to count (of 16384). */
const MATCH_MIN = 1500;
async function paintedToneMatch(keys: Set<string>, pixelsOf: (i: number, j: number) => Promise<Buffer>) {
  const N = TCELLS, NC = N * N;
  const out = new Map<string, Record<Surf, Float32Array>>();
  // [mean r, g, b, count] per cell and surface
  const means = new Map<string, Record<Surf, Float32Array>>();
  let n = 0;
  for (const key of keys) {
    const [i, j] = key.split("_").map(Number);
    if (!existsSync(winFile(i, j))) continue;
    const px = await pixelsOf(i, j), m = { open: new Float32Array(NC * 4) };
    for (let y = 0; y < WIN; y++) for (let x = 0; x < WIN; x++) {
      const s = (y * WIN + x) * 3, k = paintedSurface(px[s], px[s + 1], px[s + 2]);
      if (!k) continue;
      const c = (Math.floor(y / OVERLAP) * N + Math.floor(x / OVERLAP)) * 4;
      m[k][c] += px[s]; m[k][c + 1] += px[s + 1]; m[k][c + 2] += px[s + 2]; m[k][c + 3]++;
    }
    for (const k of SURFS) for (let c = 0; c < NC; c++) { const f = m[k], cnt = f[c * 4 + 3]; if (cnt) for (let q = 0; q < 3; q++) f[c * 4 + q] /= cnt; }
    means.set(key, m);
    out.set(key, { open: new Float32Array(NC * 3) });
    if (++n % 100 === 0) console.log(`  painted tone match: ${n} windows measured`);
  }
  let worst = 0;
  for (const surf of SURFS) {
    type Link = [Float32Array, number, number[], number];
    const links = new Map<string, Link[][]>();
    const linksOf = (k: string) => { let l = links.get(k); if (!l) links.set(k, (l = Array.from({ length: NC }, () => []))); return l; };
    const link = (a: string, ca: number, b: string, cb: number) => {
      const ma = means.get(a)![surf], mb = means.get(b)![surf], na = ma[ca * 4 + 3], nb = mb[cb * 4 + 3];
      if (na < MATCH_MIN || nb < MATCH_MIN) return;
      const d = [0, 1, 2].map((c) => ma[ca * 4 + c] - mb[cb * 4 + c]);
      // weight: how much of the cell is open ground in both (the same ground: a difference here is tone, not content;
      // only very large ones are let go, a house or crowns the class let through)
      const w = (Math.min(na, nb) / (OVERLAP * OVERLAP)) / (1 + (Math.hypot(...d) / 120) ** 2);
      linksOf(a)[ca].push([out.get(b)![surf], cb, d, w]);
      linksOf(b)[cb].push([out.get(a)![surf], ca, d.map((v) => -v), w]);
    };
    for (const k of means.keys()) {
      const [i, j] = k.split("_").map(Number), R = `${i + 1}_${j}`, D = `${i}_${j + 1}`;
      if (means.has(R)) for (let r = 0; r < N; r++) link(k, r * N + N - 1, R, r * N);
      if (means.has(D)) for (let c = 0; c < N; c++) link(k, (N - 1) * N + c, D, c);
    }
    const SMOOTH = 0.5, PULL = 0.02;
    const ks = [...links.keys()];
    for (let it = 0; it < 600; it++)
      for (const k of ks) {
        const f = out.get(k)![surf], ls = links.get(k)!;
        for (let p = 0; p < NC; p++) {
          const x = p % N, y = Math.floor(p / N);
          let den = PULL, s0 = 0, s1 = 0, s2 = 0;
          for (const [g, q, d, w] of ls[p]) { s0 += w * (g[q * 3] - d[0]); s1 += w * (g[q * 3 + 1] - d[1]); s2 += w * (g[q * 3 + 2] - d[2]); den += w; }
          for (const [qx, qy] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
            if (qx < 0 || qy < 0 || qx >= N || qy >= N) continue;
            const q = (qy * N + qx) * 3;
            s0 += SMOOTH * f[q]; s1 += SMOOTH * f[q + 1]; s2 += SMOOTH * f[q + 2]; den += SMOOTH;
          }
          f[p * 3] = s0 / den; f[p * 3 + 1] = s1 / den; f[p * 3 + 2] = s2 / den;
        }
      }
    for (const r of out.values()) { const f = r[surf]; for (let p = 0; p < f.length; p++) { f[p] = Math.max(-60, Math.min(60, f[p])); worst = Math.max(worst, Math.abs(f[p])); } }
  }
  console.log(`  painted tone match: ${out.size} windows, largest correction ${worst.toFixed(1)}`);
  return out;
}
/** Adds a window's painted tone match: each surface's cell field, bilinear between cell centres, through its soft mask. */
async function applyToneMatch(px: Buffer, corr: Record<Surf, Float32Array>) {
  const masks = await surfaceMasks(px), N = TCELLS;
  const at = (k: number) => { const f = Math.min(N - 1, Math.max(0, (k + 0.5) / OVERLAP - 0.5)), a = Math.min(N - 2, Math.floor(f)); return [a, f - a] as const; };
  for (let y = 0; y < WIN; y++) {
    const [y0, ay] = at(y);
    for (let x = 0; x < WIN; x++) {
      const p = y * WIN + x, [x0, ax] = at(x), s = p * 3;
      for (const surf of SURFS) {
        const w = masks[surf][p] / 255;
        if (w <= 0.01) continue;
        const tf = corr[surf], p00 = (y0 * N + x0) * 3, p01 = p00 + 3, p10 = p00 + N * 3, p11 = p10 + 3;
        for (let c = 0; c < 3; c++) {
          const v = (tf[p00 + c] * (1 - ax) + tf[p01 + c] * ax) * (1 - ay) + (tf[p10 + c] * (1 - ax) + tf[p11 + c] * ax) * ay;
          px[s + c] = Math.max(0, Math.min(255, Math.round(px[s + c] + v * w)));
        }
      }
    }
  }
}

/** Width (px) of the cross-fade along a seam cut through the overlap of two neighbouring windows. */
const SEAM_FEATHER = 8;

/** Rebuild art tiles: every one (all), those under the given windows (only), else those a newer window covers. */
async function assemble(all = false, only?: Set<string>) {
  const fields = local.toneField && process.env.TONE_CELLS === "1" ? await toneFields() : null; // off: barely helped once surfaces and band steps were fixed
  const offsets = fields ? new Map<string, number[]>() : await windowOffsets();
  const ramp = new Float32Array(WIN);
  // a 64 px cross-fade centred in the overlap: only as the tiny floor for corners no seam claims (below)
  const edge = (k: number) => Math.min(1, Math.max(0, (k + 0.5 - (OVERLAP - FEATHER) / 2) / FEATHER));
  for (let k = 0; k < WIN; k++) ramp[k] = Math.min(edge(k), edge(WIN - 1 - k));

  /** a window's pixels with its colour-match offset and sea fix applied (cached: seams and tiles both need them) */
  const pixCache = new Map<string, Promise<Buffer>>();
  const windowPixels = (i: number, j: number) => {
    const key = `${i}_${j}`;
    if (!pixCache.has(key)) {
      if (pixCache.size >= 48) pixCache.delete(pixCache.keys().next().value!);
      pixCache.set(key, (async () => {
        let px: Buffer = await sharp(winFile(i, j)).resize(WIN, WIN).removeAlpha().raw().toBuffer();
        if (local.matchVegetation && !process.env.NO_MATCHVEG) px = await matchedWindow(await groundContext(), await vegetationCache(), i, j, px);
        if (local.surfaces) px = await surfaceMatch(i, j, px);
        if (local.toneField && process.env.UNBAND !== "0") px = await unbandWindow(px);
        const tf = fields?.get(key);
        if (tf) { // bilinear between cell centres, held flat beyond the outer ones
          const at = (k: number) => { const f = Math.min(TCELLS - 1, Math.max(0, (k + 0.5) / OVERLAP - 0.5)), a = Math.min(TCELLS - 2, Math.floor(f)); return [a, f - a] as const; };
          for (let y = 0; y < WIN; y++) {
            const [y0, ay] = at(y);
            for (let x = 0; x < WIN; x++) {
              const [x0, ax] = at(x), s = (y * WIN + x) * 3;
              const p00 = (y0 * TCELLS + x0) * 3, p01 = p00 + 3, p10 = p00 + TCELLS * 3, p11 = p10 + 3;
              for (let c = 0; c < 3; c++) {
                const v = (tf[p00 + c] * (1 - ax) + tf[p01 + c] * ax) * (1 - ay) + (tf[p10 + c] * (1 - ax) + tf[p11 + c] * ax) * ay;
                px[s + c] = Math.max(0, Math.min(255, Math.round(px[s + c] + v)));
              }
            }
          }
        }
        const off = offsets.get(key);
        if (off && off.some((v) => Math.abs(v) >= 0.5))
          for (let s = 0; s < px.length; s += 3) for (let c = 0; c < 3; c++) px[s + c] = Math.max(0, Math.min(255, Math.round(px[s + c] + off[c])));
        const fix = seaFix.get(key);
        if (fix) { // bilinear cell weights × colour offset
          const [w, off] = fix, m = WIN / CELL;
          for (let y = 0; y < WIN; y++) {
            const fy = Math.min(m - 1, Math.max(0, (y + 0.5) / CELL - 0.5)), y0 = Math.floor(fy), y1 = Math.min(m - 1, y0 + 1), ay = fy - y0;
            for (let x = 0; x < WIN; x++) {
              const fx = Math.min(m - 1, Math.max(0, (x + 0.5) / CELL - 0.5)), x0 = Math.floor(fx), x1 = Math.min(m - 1, x0 + 1), ax = fx - x0;
              const a = (w[y0 * m + x0] * (1 - ax) + w[y0 * m + x1] * ax) * (1 - ay) + (w[y1 * m + x0] * (1 - ax) + w[y1 * m + x1] * ax) * ay;
              if (a <= 0) continue;
              const s = (y * WIN + x) * 3;
              for (let c = 0; c < 3; c++) px[s + c] = Math.max(0, Math.min(255, px[s + c] + off[c] * a));
            }
          }
        }
        const tc = toneMatch?.get(key);
        if (tc) await applyToneMatch(px, tc);
        return px;
      })());
    }
    return pixCache.get(key)!;
  };
  // painted tone match (off by default): measured on the pixels above, then the cache is emptied so tiles get the corrected ones
  let toneMatch: Map<string, Record<Surf, Float32Array>> | null = null;
  if (process.env.TONE_MATCH_PAINTED === "1") {
    const keys = new Set<string>();
    if (only) for (const k of only) { const [i, j] = k.split("_").map(Number); for (let dj = -2; dj <= 2; dj++) for (let di = -2; di <= 2; di++) keys.add(`${i + di}_${j + dj}`); }
    else for (const f of readdirSync(winDir)) if (f.endsWith(".png")) keys.add(f.slice(0, -4));
    const measured = await paintedToneMatch(keys, windowPixels);
    pixCache.clear();
    toneMatch = measured;
  }

  /** a window's tone: its pixels blurred (σ 24 px), cached like windowPixels */
  const lowCache = new Map<string, Promise<Buffer>>();
  const windowLow = (i: number, j: number) => {
    const key = `${i}_${j}`;
    if (!lowCache.has(key)) {
      if (lowCache.size >= 48) lowCache.delete(lowCache.keys().next().value!);
      lowCache.set(key, windowPixels(i, j).then((px) => sharp(px, { raw: { width: WIN, height: WIN, channels: 3 } }).blur(24).raw().toBuffer()));
    }
    return lowCache.get(key)!;
  };
  /** tone weight across the overlap toward a painted neighbour: 0 at the window's edge, 1 past the overlap (smooth) */
  const toneRamp = (k: number) => { const t = Math.min(1, Math.max(0, (k + 0.5) / OVERLAP)); return t * t * (3 - 2 * t); };

  /**
   * Seam between window (i,j) and its right (dx=1) or lower (dy=1) neighbour: per row (or column) the band position
   * where the switch happens, found by dynamic programming as the path of least colour difference through the
   * overlap. Two windows rarely paint the overlap identically (a road a few px apart, cars in one only); a cut where
   * they agree avoids the ghost double images a wide cross-fade makes.
   */
  const seams = new Map<string, Int16Array>();
  const seam = async (i: number, j: number, vertical: boolean) => {
    const key = `${i}_${j}_${vertical ? "v" : "h"}`;
    if (seams.has(key)) return seams.get(key)!;
    const A = await windowPixels(i, j), B = await windowPixels(vertical ? i + 1 : i, vertical ? j : j + 1);
    // cost[t][b]: along the seam t (0..WIN), across the band b (0..OVERLAP)
    const cost = new Float32Array(WIN * OVERLAP);
    for (let t = 0; t < WIN; t++) for (let b = 0; b < OVERLAP; b++) {
      const sa = vertical ? (t * WIN + STRIDE + b) * 3 : ((STRIDE + b) * WIN + t) * 3;
      const sb = vertical ? (t * WIN + b) * 3 : (b * WIN + t) * 3;
      cost[t * OVERLAP + b] = Math.abs(A[sa] - B[sb]) + Math.abs(A[sa + 1] - B[sb + 1]) + Math.abs(A[sa + 2] - B[sb + 2]);
    }
    // the feather around the cut must fit in the band; the cut may move 1 px per step
    const lo = SEAM_FEATHER, hi = OVERLAP - SEAM_FEATHER;
    const acc = new Float32Array(WIN * OVERLAP).fill(Infinity), from = new Int8Array(WIN * OVERLAP);
    for (let b = lo; b < hi; b++) acc[b] = cost[b];
    for (let t = 1; t < WIN; t++) for (let b = lo; b < hi; b++) {
      let best = acc[(t - 1) * OVERLAP + b], d = 0;
      if (b > lo && acc[(t - 1) * OVERLAP + b - 1] < best) { best = acc[(t - 1) * OVERLAP + b - 1]; d = -1; }
      if (b < hi - 1 && acc[(t - 1) * OVERLAP + b + 1] < best) { best = acc[(t - 1) * OVERLAP + b + 1]; d = 1; }
      acc[t * OVERLAP + b] = best + cost[t * OVERLAP + b]; from[t * OVERLAP + b] = d;
    }
    const path = new Int16Array(WIN);
    let b = lo;
    for (let k = lo; k < hi; k++) if (acc[(WIN - 1) * OVERLAP + k] < acc[(WIN - 1) * OVERLAP + b]) b = k;
    for (let t = WIN - 1; t >= 0; t--) { path[t] = b; b += from[t * OVERLAP + b]; }
    seams.set(key, path);
    return path;
  };
  /** 0 → 1 across the cut at band position `cut` (the far window's share) */
  const across = (b: number, cut: number) => Math.min(1, Math.max(0, (b - cut + SEAM_FEATHER / 2 + 0.5) / SEAM_FEATHER));
  const isPainted = (i: number, j: number) => existsSync(winFile(i, j));
  /** per-pixel weight map of window (i,j): cut against each painted neighbour */
  const weightCache = new Map<string, Promise<Float32Array>>();
  const windowWeights = (i: number, j: number) => {
    const key = `${i}_${j}`;
    if (!weightCache.has(key)) {
      if (weightCache.size >= 48) weightCache.delete(weightCache.keys().next().value!);
      weightCache.set(key, (async () => {
      const w = new Float32Array(WIN * WIN);
      for (let y = 0; y < WIN; y++) for (let x = 0; x < WIN; x++) w[y * WIN + x] = 1;
      const L = isPainted(i - 1, j) ? await seam(i - 1, j, true) : null, R = isPainted(i + 1, j) ? await seam(i, j, true) : null;
      const U = isPainted(i, j - 1) ? await seam(i, j - 1, false) : null, D = isPainted(i, j + 1) ? await seam(i, j, false) : null;
      // over an even surface the least-different cut runs straight and leaves a tone step (Kraków's Vistula, lakes,
      // fields and the Błonia), so even pixels cross-fade smoothly over the whole overlap instead
      const px = await windowPixels(i, j);
      // even surfaces (water, lawns, fields: little change to the pixel 2 px right and below) fade; trees, roofs and
      // streets keep the cut, where a wide fade would show double images
      const water = (k: number) => {
        const x = k % WIN, y = (k - x) / WIN;
        if (x + 2 >= WIN || y + 2 >= WIN) return false;
        let g = 0;
        for (const o of [k + 2, k + 2 * WIN]) for (let c = 0; c < 3; c++) g += Math.abs(px[k * 3 + c] - px[o * 3 + c]);
        return g < 24;
      };
      const ease = (t: number) => { const c = Math.min(1, Math.max(0, t)); return c * c * (3 - 2 * c); };
      for (let y = 0; y < WIN; y++) for (let x = 0; x < WIN; x++) {
        let v = 1;
        const wet = (L || R || U || D) && (x < OVERLAP || x >= STRIDE || y < OVERLAP || y >= STRIDE) && water(y * WIN + x);
        if (L && x < OVERLAP) v *= wet ? ease((x + 0.5) / OVERLAP) : across(x, L[y]);
        if (R && x >= STRIDE) v *= wet ? 1 - ease((x - STRIDE + 0.5) / OVERLAP) : 1 - across(x - STRIDE, R[y]);
        if (U && y < OVERLAP) v *= wet ? ease((y + 0.5) / OVERLAP) : across(y, U[x]);
        if (D && y >= STRIDE) v *= wet ? 1 - ease((y - STRIDE + 0.5) / OVERLAP) : 1 - across(y - STRIDE, D[x]);
        w[y * WIN + x] = v;
      }
      return w;
    })());
    }
    return weightCache.get(key)!;
  };

  /**
   * Painted share of each pixel of tile (tx,ty) near windows that are not painted (skipped for good, or not yet): a
   * distance field to the nearest such window, eased over SKIP_FEATHER px, so the painting fades into the render with rounded corners and no
   * window edges in it. Null when no skipped window is that close.
   */
  const SKIP_FEATHER = 192;
  const smooth = (t: number) => { const c = Math.min(1, Math.max(0, t)); return c * c * (3 - 2 * c); };
  const skipFade = (tx: number, ty: number) => {
    const x0 = tx * T - SKIP_FEATHER, y0 = ty * T - SKIP_FEATHER, x1 = (tx + 1) * T + SKIP_FEATHER, y1 = (ty + 1) * T + SKIP_FEATHER;
    const rects: Array<[number, number, number, number]> = [];
    for (let j = Math.floor((y0 - WIN) / STRIDE) + 1; j * STRIDE < y1; j++)
      for (let i = Math.floor((x0 - WIN) / STRIDE) + 1; i * STRIDE < x1; i++)
        // skipped for good, or not painted (yet): a frontier mid-run fades too, so an upload never shows a hard box
        if (SKIP.has(`${i}_${j}`) || !existsSync(winFile(i, j))) rects.push([i * STRIDE, j * STRIDE, i * STRIDE + WIN, j * STRIDE + WIN]);
    if (!rects.length) return null;
    const f = new Float32Array(T * T);
    for (let y = 0; y < T; y++) for (let x = 0; x < T; x++) {
      const gx = tx * T + x + 0.5, gy = ty * T + y + 0.5;
      let d = Infinity;
      for (const [a, b, c, e] of rects) d = Math.min(d, Math.hypot(Math.max(a - gx, 0, gx - c), Math.max(b - gy, 0, gy - e)));
      f[y * T + x] = smooth(d / SKIP_FEATHER);
    }
    return f;
  };

  const outDir = args.out ?? join(base, `paint${SUFFIX}`);
  mkdirSync(outDir, { recursive: true });
  let written = 0, withdrawn: string | undefined;
  // tile -> the windows a partial tile was assembled from (a full tile uses all that cover it: not listed)
  const partialFile = join(base, `paint${SUFFIX}-partial.json`);
  const partialTiles: Record<string, string> = existsSync(partialFile) ? readJson(partialFile) : {};
  for (const k of tileSet) {
    const [tx, ty] = k.split("_").map(Number);
    const covering: Array<[number, number]> = [];
    for (let j = Math.floor((ty * T - WIN) / STRIDE) + 1; j * STRIDE < (ty + 1) * T; j++)
      for (let i = Math.floor((tx * T - WIN) / STRIDE) + 1; i * STRIDE < (tx + 1) * T; i++) covering.push([i, j]);
    // a tile is painted as soon as one window covers it; where windows are missing the render shows through,
    // faded in across the window feather (no hard edge between the painted and the unpainted map)
    // (only): nothing outside the given windows is touched
    if (only && !covering.some(([i, j]) => only.has(`${i}_${j}`))) continue;
    const have = covering.filter(([i, j]) => existsSync(winFile(i, j)));
    const tile = join(outDir, `${tx}_${ty}.png`);
    if (!have.length && args.out) continue;
    if (!have.length) { // windows withdrawn: back to the render; the old tile moves aside, never deleted
      if (existsSync(tile)) {
        withdrawn ??= join(base, `paint${SUFFIX}-withdrawn`, new Date().toISOString().slice(0, 19).replace(/:/g, "-"));
        mkdirSync(withdrawn, { recursive: true });
        renameSync(tile, join(withdrawn, `${tx}_${ty}.png`));
      }
      delete partialTiles[k];
      continue;
    }
    const partial = have.length < covering.length;
    // rebuilt when any covering window was (re)painted since, the set of windows changed (one withdrawn or added),
    // or, for a partial tile, the render showing through was re-rendered
    const used = have.map(([i, j]) => `${i}_${j}`).join(" ");
    const usedBefore = partialTiles[k] ?? covering.map(([i, j]) => `${i}_${j}`).join(" ");
    // windows near the tile count too: one painted after the tile was built ends the fade it left towards the render
    // (skipFade reaches SKIP_FEATHER px past a missing window, into tiles that window does not cover)
    const near: Array<[number, number]> = [];
    for (let j = Math.floor((ty * T - SKIP_FEATHER - WIN) / STRIDE) + 1; j * STRIDE < (ty + 1) * T + SKIP_FEATHER; j++)
      for (let i = Math.floor((tx * T - SKIP_FEATHER - WIN) / STRIDE) + 1; i * STRIDE < (tx + 1) * T + SKIP_FEATHER; i++)
        if (existsSync(winFile(i, j))) near.push([i, j]);
    if (!only && existsSync(tile) && !args.force && !all && used === usedBefore
      && near.every(([i, j]) => mtime(winFile(i, j)) <= mtime(tile))
      && !(partial && existsSync(renderFile(tx, ty)) && mtime(renderFile(tx, ty)) > mtime(tile))) continue;
    const acc = new Float32Array(T * T * 3), wsum = new Float32Array(T * T);
    // two bands: detail (pixels minus their blur) is cut along the seams; tone (the blur) fades across the whole
    // overlap, so two windows that disagree in colour meet in a soft gradient, not a step (fields, water, lawns)
    const lacc = new Float32Array(T * T * 3), lsum = new Float32Array(T * T);
    // painted share per pixel near windows skipped for good (the render shows the rest)
    const fade = skipFade(tx, ty);
    for (const [i, j] of have) {
      const px = await windowPixels(i, j), ww = await windowWeights(i, j), lp = await windowLow(i, j);
      const nb = [isPainted(i - 1, j), isPainted(i + 1, j), isPainted(i, j - 1), isPainted(i, j + 1)];
      const ox = i * STRIDE - tx * T, oy = j * STRIDE - ty * T;
      for (let y = Math.max(0, oy); y < Math.min(T, oy + WIN); y++)
        for (let x = Math.max(0, ox); x < Math.min(T, ox + WIN); x++) {
          // the tiny ramp floor fills corners no seam claims: where four windows meet, the two vertical (and the two
          // horizontal) cuts can disagree and leave a patch with weight 0 in all of them (a black hole at the Wilhelma)
          const wx = x - ox, wy = y - oy, s = (wy * WIN + wx) * 3, d = y * T + x;
          const w = Math.max(ww[wy * WIN + wx], 1e-4 * ramp[wx] * ramp[wy]);
          if (w <= 0) continue;
          acc[d * 3] += (px[s] - lp[s]) * w; acc[d * 3 + 1] += (px[s + 1] - lp[s + 1]) * w; acc[d * 3 + 2] += (px[s + 2] - lp[s + 2]) * w;
          wsum[d] += w;
          const lw = Math.max(1e-4, (nb[0] ? toneRamp(wx) : 1) * (nb[1] ? toneRamp(WIN - 1 - wx) : 1) * (nb[2] ? toneRamp(wy) : 1) * (nb[3] ? toneRamp(WIN - 1 - wy) : 1));
          lacc[d * 3] += lp[s] * lw; lacc[d * 3 + 1] += lp[s + 1] * lw; lacc[d * 3 + 2] += lp[s + 2] * lw;
          lsum[d] += lw;
        }
    }
    const out = Buffer.alloc(T * T * 3);
    // seam cuts end hard at a patch edge: there the render only fills where no window paints
    const render = (partial || fade) && existsSync(renderFile(tx, ty)) ? await sharp(renderFile(tx, ty)).removeAlpha().raw().toBuffer() : null;
    for (let d = 0; d < T * T; d++) {
      const w = wsum[d];
      for (let c = 0; c < 3; c++) {
        const v = acc[d * 3 + c] / Math.max(w, 1e-6) + lacc[d * 3 + c] / Math.max(lsum[d], 1e-6);
        out[d * 3 + c] = Math.max(0, Math.min(255, render && w < 1e-3 ? v * w + render[d * 3 + c] * (1 - w) : v));
      }
      if (render && fade && w >= 1e-3 && fade[d] < 1)
        for (let c = 0; c < 3; c++) out[d * 3 + c] = Math.round(out[d * 3 + c] * fade[d] + render[d * 3 + c] * (1 - fade[d]));
    }
    await writeAtomic(sharp(out, { raw: { width: T, height: T, channels: 3 } }).png(), tile);
    if (args.out) { written++; continue; }
    if (partial) partialTiles[k] = used; else delete partialTiles[k];
    writeFileSync(partialFile, JSON.stringify(partialTiles));
    written++;
  }
  if (!args.out) writeFileSync(partialFile, JSON.stringify(partialTiles));
  vegCache?.save();
  console.log(`  assembled ${written} art tiles`);
}

/** Windows left unpainted for good (--outline, --min-buildings): painted neighbours fade into the render towards them. */
let SKIP = new Set<string>();

function writeAtomicJson(file: string, data: unknown) { writeFileSync(`${file}.tmp`, JSON.stringify(data)); renameSync(`${file}.tmp`, file); }

/** Set when free disk space ran out: no new window starts, the run ends after the ones in flight (exit code 3). */
let diskStop: string | null = null;
const diskOk = () => !(diskStop ??= lowDisk());
function exitOnDisk() {
  if (!diskStop) return;
  console.error(`  STOPPED: ${diskStop}. Windows in flight finished; free space and run again to resume.`);
  process.exit(3);
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
  const q = [...items];
  await Promise.all(Array.from({ length: n }, async () => { while (q.length && diskOk()) await fn(q.shift()!); }));
  exitOnDisk();
}

async function main() {
  let wins = windows();
  for (const k of args.skip?.split(",") ?? []) SKIP.add(k.trim());
  if (args.outline || args["min-buildings"]) {
    const info = regionWindows(areaName), min = Number(args["min-buildings"] ?? 0);
    const painted = (k: string) => existsSync(join(winDir, `${k}.png`)) || SIBLINGS.some((d) => existsSync(join(d, "windows", `${k}.png`)));
    for (const [k, w] of info) if (((args.outline && !w.inside) || (w.share < min && w.buildings < MIN_BUILDINGS_N && w.trees < MIN_TREES)) && !painted(k)) SKIP.add(k);
    const before = wins.length;
    wins = wins.filter(([i, j]) => !SKIP.has(`${i}_${j}`));
    console.log(`  ${before - wins.length} of ${before} windows skipped (${args.outline ? "outside the outline, " : ""}building share < ${(min * 100).toFixed(1)} %)`);
  }
  if (args.near) {
    const [lat, lon] = args.near.split(",").map(Number);
    const [x, y] = await groundPixel(join(base, "height"), lat, lon);
    const ci = Math.floor(x / STRIDE), cj = Math.floor(y / STRIDE), r = Number(args.radius);
    wins = wins.filter(([i, j]) => Math.abs(i - ci) <= r && Math.abs(j - cj) <= r);
  }
  if (args.window) wins = args.window.split(";").map((w) => w.split(",").map(Number) as [number, number]); // "i,j" or "i,j;i,j;…" (painted in that order)
  if (args.parts) {
    const boxes: number[][] = readJson(join(base, "osm-parts.json")).map((p: { px: number[] }) => p.px), m = 16;
    wins = wins.filter(([i, j]) => boxes.some(([x0, y0, x1, y1]) => i * STRIDE < x1 + m && i * STRIDE + WIN > x0 - m && j * STRIDE < y1 + m && j * STRIDE + WIN > y0 - m));
  }
  if (OLDER) { // windows painted before the cut-off or not yet at all (skip sea-texture windows: no trees)
    const old: Array<[number, number]> = [];
    for (const [i, j] of wins) if (!current(i, j) && !(existsSync(winFile(i, j)) && await looksLikeSea(winFile(i, j)))) old.push([i, j]);
    wins = old;
  }
  if (args.plan) return console.log(`${wins.length} windows`);
  if (args.parts) { // the old paintings move aside (not deleted), so neighbours in the set don't continue them
    const keep = join(base, "windows-replaced", new Date().toISOString().slice(0, 19).replace(/:/g, "-"));
    mkdirSync(keep, { recursive: true });
    for (const [i, j] of wins) if (existsSync(winFile(i, j))) renameSync(winFile(i, j), join(keep, `${i}_${j}.png`));
    console.log(`  ${wins.length} windows over OSM 3D buildings; old paintings in ${keep}`);
  }
  // --assemble too: an area finished earlier picks up the windows its neighbours painted since, so its edge tiles are
  // rebuilt with them (export takes each tile from one area: a stale edge tile showed as a hard seam on the live map)
  if (!args.window && !OLDER && !args.parts) {
    // reuse what other areas of the region painted: this area's windows and their neighbours (for continuation).
    // Each window is considered once (windows-reused.json): one this area has or had is never linked back, so a
    // window deleted on purpose (a seam fix, a dark window dropped) is repainted, not restored from a sibling.
    const want = new Set<string>();
    for (const [i, j] of wins) for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) want.add(`${i + di}_${j + dj}`);
    const ledgerFile = join(base, "windows-reused.json");
    const ledger = new Set<string>(existsSync(ledgerFile) ? readJson(ledgerFile) : []);
    let linked = 0;
    for (const k of want) {
      if (ledger.has(k)) continue;
      const own = join(winDir, `${k}.png`);
      if (existsSync(own)) { ledger.add(k); continue; }
      const sib = SIBLINGS.map((d) => join(d, "windows", `${k}.png`)).find((f) => existsSync(f));
      if (!sib) continue; // not painted anywhere yet: a sibling may still paint it
      try { linkSync(sib, own); } catch { copyFileSync(sib, own); }
      ledger.add(k);
      linked++;
    }
    writeFileSync(ledgerFile, JSON.stringify([...ledger].sort()));
    if (linked) console.log(`  reused ${linked} windows painted by other areas of the region`);
  }
  if (args.assemble) {
    const seaRef = await harmoniseSea();
    if (args.out) return assemble(true, args.near ? new Set(wins.map(([i, j]) => `${i}_${j}`)) : undefined);
    await assemble(!args.changed);
    return writeFileSync(join(base, `paint${SUFFIX}.json`), JSON.stringify({ updated: new Date().toISOString(), seaRef }));
  }
  if (args.window) { // listed windows, painted directly in order (each continues those painted before it); a cutout window may sit off the grid (16.5,2.5), so no rings round it
    if (existsSync(SEA) && !(await looksLikeSea(SEA))) { console.warn("  sea texture is bad, repainting it"); rmSync(SEA); }
    for (const [i, j] of wins) await paintWindow(i, j);
    // windows this run painted were skipped when it started (open fields): no longer skipped, or the assembly below
    // fades their own tiles into the render (the pale boxes of the 2026-12-07 field run)
    for (const [i, j] of wins) if (existsSync(winFile(i, j))) SKIP.delete(`${i}_${j}`);
    const prev =existsSync(join(base, `paint${SUFFIX}.json`)) ? readJson(join(base, `paint${SUFFIX}.json`)) : {};
    const seaRef = await harmoniseSea(prev.seaRef); // the saved sea colour: nothing outside these windows changes
    await assemble(false, new Set(wins.map(([i, j]) => `${i}_${j}`)));
    writeFileSync(join(base, `paint${SUFFIX}.json`), JSON.stringify({ updated: new Date().toISOString(), seaRef }));
    return;
  }
  // centre first: square rings around the city centre. Each ring runs in two passes over its
  // perimeter (even, then odd positions) so every window continues its painted inner/ring neighbours.
  const [cx, cy] = args.center.split(",").map(Number);
  const [px, py] = await groundPixel(join(base, "height"), cx, cy);
  const ci = Math.floor(px / STRIDE), cj = Math.floor(py / STRIDE);
  const have = new Set(wins.map(([i, j]) => `${i}_${j}`));
  const maxR = Math.max(...wins.map(([i, j]) => Math.max(Math.abs(i - ci), Math.abs(j - cj))));
  console.log(`${wins.length} windows in ${maxR + 1} rings around ${ci}_${cj}`);
  // first: paint one open-sea window and keep it as the reusable sea texture
  // (validated: a bad paint would otherwise be stamped over every open-sea window)
  // a bad sea texture (or windows painted with black bands) never survives a restart: drop and redo them
  if (existsSync(SEA) && !(await looksLikeSea(SEA))) { console.warn("  sea texture is bad, repainting it"); rmSync(SEA); }
  if (!args.window && !OLDER) await dropDarkWindows(wins);
  if (!existsSync(SEA) && !args.window && !OLDER) {
    const open = [];
    for (const [i, j] of windows()) if ((await seaFraction(i, j)) >= 0.995) open.push([i, j]);
    for (const [i, j] of open.slice(0, 3)) {
      rmSync(winFile(i, j), { force: true });
      await paintWindow(i, j);
      if (existsSync(winFile(i, j)) && (await looksLikeSea(winFile(i, j)))) {
        copyFileSync(winFile(i, j), SEA);
        console.log(`  sea texture from ${i}_${j}`);
        break;
      }
      console.warn(`  ${i}_${j}: painted sea doesn't look like sea, trying another window`);
      rmSync(winFile(i, j), { force: true });
    }
  }
  // Each window gets a rank, ring by ring and within a ring two passes (even, then odd perimeter positions), so it
  // continues the window's painted inner and ring neighbours. A window starts as soon as its lower-ranked
  // neighbours are done, not when the whole pass is: the same neighbours are painted when it starts as with a barrier
  // per pass (a higher-ranked neighbour waits for it), but no worker idles while one slow window retries.
  const rank = new Map<string, number>(), order: Array<[number, number]> = [];
  for (let r = 0; r <= maxR; r++) {
    const ring: Array<[number, number]> = [];
    if (r === 0) ring.push([ci, cj]);
    else {
      for (let k = 0; k < 2 * r; k++) ring.push([ci - r + k, cj - r]);  // top, left → right
      for (let k = 0; k < 2 * r; k++) ring.push([ci + r, cj - r + k]);  // right, top → bottom
      for (let k = 0; k < 2 * r; k++) ring.push([ci + r - k, cj + r]);  // bottom, right → left
      for (let k = 0; k < 2 * r; k++) ring.push([ci - r, cj + r - k]);  // left, bottom → top
    }
    for (const pass of [0, 1]) ring.forEach(([i, j], k) => {
      if (k % 2 === pass && have.has(`${i}_${j}`)) { rank.set(`${i}_${j}`, 2 * r + pass); order.push([i, j]); }
    });
  }
  const done = new Set<string>(), started = new Set<string>(), J = Number(args.j);
  const ready = ([i, j]: [number, number]) => {
    const own = rank.get(`${i}_${j}`)!;
    return [[i - 1, j], [i + 1, j], [i, j - 1], [i, j + 1]].every(([a, b]) => {
      const k = `${a}_${b}`, rk = rank.get(k);
      return rk === undefined || rk >= own || done.has(k);
    });
  };
  // finished tiles become visible as rings complete: one assembly at a time, never more than one waiting
  let assembling: Promise<void> = Promise.resolve(), queued = false, lastRing = -1;
  const assembleSoon = () => {
    if (queued) return;
    queued = true;
    assembling = assembling.then(async () => { queued = false; await assemble(); });
  };
  await new Promise<void>((resolve, reject) => {
    let running = 0;
    const next = () => {
      if (!diskOk()) { if (!running) resolve(); return; } // finish what is in flight, start nothing new
      for (const w of order) {
        if (running >= J) break;
        const k = `${w[0]}_${w[1]}`;
        if (started.has(k) || !ready(w)) continue;
        started.add(k);
        running++;
        paintWindow(w[0], w[1]).then(() => {
          running--;
          done.add(k);
          // rings before the one holding the first unfinished window are complete
          const open = order.find(([a, b]) => !done.has(`${a}_${b}`));
          const ringDone = open ? Math.floor(rank.get(`${open[0]}_${open[1]}`)! / 2) - 1 : maxR;
          if (ringDone > lastRing) { lastRing = ringDone; assembleSoon(); }
          if (done.size === order.length || (diskStop && !running)) resolve(); else next();
        }, reject);
      }
    };
    if (!order.length) resolve(); else next();
  });
  await assembling;
  exitOnDisk();
  // then the tiles are rebuilt with the harmonised sea: all of them after a full run; after a partial one
  // (--window, --near, --parts) only those under its windows, with the saved sea colour, so nothing else changes
  const partial = !!(args.window || args.near || args.parts);
  const prev = existsSync(join(base, `paint${SUFFIX}.json`)) ? readJson(join(base, `paint${SUFFIX}.json`)) : {};
  const seaRef = await harmoniseSea(partial ? prev.seaRef : undefined);
  await assemble(!partial, partial ? new Set(wins.map(([i, j]) => `${i}_${j}`)) : undefined);
  writeFileSync(join(base, `paint${SUFFIX}.json`), JSON.stringify({ updated: new Date().toISOString(), seaRef }));
}

main();
