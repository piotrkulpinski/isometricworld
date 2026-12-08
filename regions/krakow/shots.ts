/** Kraków: camera shots of its clip (pipeline/src/film.ts `--city krakow`), as Wieliczka's file lists them. */
import type { Film } from "../../pipeline/src/region.ts";
import { FILMS as WIELICZKA } from "../wieliczka/shots.ts";

export const FILMS: Record<string, Film> = { krakow: WIELICZKA.krakow };
