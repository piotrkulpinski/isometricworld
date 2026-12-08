/**
 * Kraków alone (isometrickrakow.com): the city of Kraków (gmina Kraków, OSM relation 449696, admin_level 8) on the
 * Wieliczka region's grid (`gridOf`), without the town of Wieliczka and its salt mine. Its areas are Wieliczka's
 * `krakow-*` areas: run a CLI with REGION=krakow (or `npm run export -- krakow`).
 */
import { DEM, OSM, defineRegion } from "../../pipeline/src/region.ts";
import wieliczka from "../wieliczka/region.ts";

const W = wieliczka.region;
// GUGiK (PZGiK material, CC BY 4.0) requires its notice wherever the map is published
const GUGIK = { text: "Opracowano na podstawie materiałów państwowego zasobu geodezyjnego i kartograficznego (GUGiK, CC BY 4.0)", href: "https://www.geoportal.gov.pl/" };

export default defineRegion({
  id: "krakow",
  region: {
    ...W,
    title: "Kraków",
    gridOf: "wieliczka",
    areas: "^krakow-",
    municipalities: ["Kraków"],
    credits: W.credits.slice(0, 2),
    life: {
      ...W.life,
      coaches: undefined, // the salt mine's coach parks
      pigeons: W.life!.pigeons!.filter((p) => p.name.startsWith("Rynek Główny")),
    },
    // the city of Kraków without its rural east (Piotr, 2026-12-02): relation 449696 minus the OSM admin_level 11
    // osiedla Wyciąże, Ruszcza, Branice, Kościelniki, Przylasek Rusiecki, Wolica, Łuczanowice, Węgrzynowice, Wadów,
    // Kantorowice, Zesławice and Wróżenice (malopolskie extract of 2026-11), closed by 60 m (buffer +0.0006°, -0.0012°,
    // +0.0006°), largest part, simplified 0.0001°. The steelworks, Pleszów, Kujawy, Krzesławice, Grębałów, Lubocza stay.
    outline: {
      relations: [449696],
      ring: "outline.json",
    },
  },
  cities: {
    krakow: { title: "Kraków", center: [50.0585, 19.9365], widthM: 1600 },
  },
  site: {
    painted: true,
    madeBy: { slug: "piotr-kulpinski", name: "Piotr Kulpiński" },
    // Kraków's view has no salt mine
    sources: [OSM, GUGIK, DEM],
    credits: wieliczka.site.credits,
  },
});
