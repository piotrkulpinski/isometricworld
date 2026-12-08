// One line per region, A to Z. Nothing else in the repository lists the regions: REGIONS and CITIES
// (pipeline/src/places.ts) are built from this file, and the pipeline finds a region's areas.ts, shots.ts, paint.ts
// and osm-fixes.json by its id. The order means nothing. (.gitattributes merges this file line by line, so two pull
// requests that each add a region do not conflict.)
export { default as brussels } from "./brussels/region.ts";
export { default as israelCenter } from "./israel-center/region.ts";
export { default as krakow } from "./krakow/region.ts";
export { default as munich } from "./munich/region.ts";
export { default as stuttgart } from "./stuttgart/region.ts";
export { default as tbilisiNorth } from "./tbilisi-north/region.ts";
export { default as wieliczka } from "./wieliczka/region.ts";
export { default as zagreb } from "./zagreb/region.ts";
