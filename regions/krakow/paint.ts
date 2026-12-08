/** Kraków: Wieliczka's prompt (the Kraków areas are Wieliczka's), assembled with tone fields. */
import type { PaintLocal } from "../../pipeline/src/region.ts";
import { FACADES, LOCAL as WIELICZKA } from "../wieliczka/paint.ts";

// tone fields approved city-wide 2026-12-03 (TONE_FIELD=0: Wieliczka's single offsets). Fields: 250 random Kraków
// windows (132 with fields), the warmer quartile (the median looked washed out); water: the median of 67 mid-2
// windows with a good stretch of bright Wisła (the pilot's sample came out dark navy)
export const LOCAL: PaintLocal = process.env.TONE_FIELD !== "0"
  ? { ...WIELICZKA, toneField: true, surfaces: { field: [236, 200, 124], water: [6, 126, 191] } }
  : WIELICZKA;

export { FACADES };
