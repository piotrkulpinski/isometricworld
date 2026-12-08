/** Wieliczka: what the painter is told about this region (pipeline/src/paint.ts builds the prompt around it). */
import type { Facade, PaintLocal } from "../../pipeline/src/region.ts";

// Kraków and Wieliczka (one region): painted like Tel Aviv and Zagreb. The house style is image 3, the Polish building
// character comes from styleLocal; named buildings go to FACADES or landmarks, never here.
export const LOCAL: PaintLocal = {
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
  trees: "trees-poland.png",
  styleLocal: "reference-poland.png",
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
};

export const FACADES: Facade[] = [
  {
    // the scene gives it the glass "tower" facade (height ≥ 45 m): the painter copied the glass
    name: "Salesian church of St Stanislaus Kostka in Dębniki (1930s)", lat: 50.04968, lon: 19.92728,
    facade: "it is a CHURCH, not an office tower, although image 1 draws its walls as blue glass (a data error): walls of \
pale beige-grey plaster and light stone with tall narrow round-arched windows, no glass curtain wall, no window grid of an \
office; the tall square bell tower in the same pale stone with louvred openings near the top and a green copper cap with a \
cross; dark grey or green copper roofs",
  },
];
