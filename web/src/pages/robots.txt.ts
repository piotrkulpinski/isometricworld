/** /robots.txt: everything may be crawled; the sitemap lists the pages (sitemap.xml on a home-only site, else
 *  @astrojs/sitemap's index). */
import type { APIContext } from "astro";
import { siteConfig } from "../../../pipeline/src/site.ts";

export function GET({ site }: APIContext) {
  const sitemap = new URL(siteConfig().homeOnly ? "/sitemap.xml" : "/sitemap-index.xml", site ?? new URL("http://localhost/")).href;
  return new Response(`User-agent: *\nAllow: /\n\nSitemap: ${sitemap}\n`, { headers: { "Content-Type": "text/plain" } });
}
