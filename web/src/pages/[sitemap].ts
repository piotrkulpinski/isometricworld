/** /sitemap.xml of a home-only site (SITE_HOME_ONLY, pipeline/src/site.ts): `/` alone. Other sites get
 *  @astrojs/sitemap's sitemap-index.xml (astro.config.mjs). */
import type { APIContext } from "astro";
import { siteConfig } from "../../../pipeline/src/site.ts";

export const getStaticPaths = () => siteConfig().homeOnly ? [{ params: { sitemap: "sitemap.xml" } }] : [];

export function GET({ site }: APIContext) {
  const url = new URL("/", site ?? new URL("http://localhost/")).href;
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${url}</loc></url>
</urlset>
`;
  return new Response(body, { headers: { "Content-Type": "application/xml" } });
}
