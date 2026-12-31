import { AGENTS, agentPath } from "@/lib/site";
import { directoryMarkdown, guideMarkdown } from "@/lib/agent-guides";
import { NextResponse, type NextRequest } from "next/server";
import { benchmarkMarkdown, comparisonIndexMarkdown } from "@/lib/llms";
import { PROBLEM_CONTENT_TYPE, notFoundMarkdown, notFoundProblem } from "@/lib/agent-responses";
import { preferredRepresentation, type Representation } from "@/lib/negotiate";
import { KNOWN_PATHS, PAGE_PATHS } from "@/lib/routes";
import { ABOUT, CONTACT, trustPageMarkdown } from "@/lib/trust-pages";
import { BUYING_GUIDES, buyingGuideMarkdown, buyingGuidePath } from "@/lib/buying-guides";
import { POSTS, RESEARCH_CATALOG, RESEARCH_LISTS, pageCount, parsePage, postMarkdown, postPath, researchIndexMarkdown } from "@/lib/research";

const MARKDOWN_PAGES: Partial<Record<string, () => string>> = {
  "/agents": directoryMarkdown,
  ...Object.fromEntries(AGENTS.map((agent) => [agentPath(agent), () => guideMarkdown(agent)])),
  "/benchmarks": benchmarkMarkdown,
  "/vs": comparisonIndexMarkdown,
  ...Object.fromEntries(BUYING_GUIDES.map((guide) => [buyingGuidePath(guide.slug), () => buyingGuideMarkdown(guide)])),
  [ABOUT.path]: () => trustPageMarkdown(ABOUT),
  [CONTACT.path]: () => trustPageMarkdown(CONTACT),
};

// The home page names the version on npm. Fetches are not cached here, so a route serves it, with its own Vary and cache headers.
const HOME_MARKDOWN = "/index.md";
const HOME_LINKS = [
  '</.well-known/api-catalog>; rel="api-catalog"',
  '</api/openapi.json>; rel="service-desc"; type="application/json"',
  '</.well-known/ai-catalog.json>; rel="ai-catalog"',
  '</llms.txt>; rel="describedby"; type="text/plain"',
].join(", ");

const ARTICLES = new Map(POSTS.map(p => [postPath(p), p]));

function normalize(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
}

function isKnownPath(path: string) {
  if (KNOWN_PATHS.has(path)) return true;
  const encodedId = path.match(/^\/api\/agents\/([^/]*%[^/]*)$/)?.[1];
  if (!encodedId) return false;
  try {
    const id = decodeURIComponent(encodedId);
    return !id.includes("/") && KNOWN_PATHS.has("/api/agents/" + id);
  } catch {
    return false;
  }
}

function markdownResponse(body: string, status: number, headers: Record<string, string>): NextResponse {
  return new NextResponse(body, {
    status,
    headers: { "content-type": "text/markdown; charset=utf-8", vary: "Accept", ...headers },
  });
}

export function proxy(request: NextRequest): NextResponse {
  const path = normalize(request.nextUrl.pathname);
  const explicit = /^\/(?:agents|research)(?:\/.*)?\.md$/.test(path);
  const canonical = explicit ? path.slice(0, -3) : path;
  const page = MARKDOWN_PAGES[canonical];
  const list = RESEARCH_LISTS.get(canonical);
  const post = ARTICLES.get(canonical);
  const hasMarkdown = Boolean(page || post || list || canonical === "/");
  const known = explicit ? hasMarkdown : isKnownPath(canonical);
  const isApi = path === "/api" || path.startsWith("/api/");
  const available: Representation[] = known ? (hasMarkdown ? ["html", "markdown"] : ["html"]) : ["html", "markdown", "json"];
  const wants = explicit ? "markdown" : preferredRepresentation(request.headers.get("accept"), available);

  if (!known && (isApi || wants === "json")) {
    return new NextResponse(JSON.stringify(notFoundProblem(path)), {
      status: 404,
      headers: { "content-type": PROBLEM_CONTENT_TYPE, vary: "Accept", "cache-control": "no-store" },
    });
  }

  if (wants === "markdown" && !known) {
    return markdownResponse(notFoundMarkdown(path), 404, { "cache-control": "no-store" });
  }

  const params = request.nextUrl.searchParams;
  const pages = params.getAll("page");
  const index = list ? parsePage(pages.length > 1 ? pages : pages[0], pageCount(list.posts)) : 1;
  const query = index && index > 1 ? "?page=" + index : "";
  if (wants === "markdown" && canonical === "/") {
    return NextResponse.rewrite(new URL(HOME_MARKDOWN, request.url), { headers: { link: HOME_LINKS } });
  }
  if (wants === "markdown" && hasMarkdown) {
    const sections = params.getAll("section");
    let body = page?.();
    if (list && index && !sections.length) body = researchIndexMarkdown(canonical, index);
    if (post && sections.length <= 1) body = postMarkdown(post, sections[0]) ?? undefined;
    if (!body) {
      return markdownResponse(notFoundMarkdown(path + request.nextUrl.search), 404, { "cache-control": "no-store" });
    }
    const original = post?.canonicalUrl ?? canonical + query;
    return markdownResponse(body, 200, {
      "cache-control": "public, max-age=3600",
      ...(explicit || post || list ? { link: `<${original}>; rel="canonical"` } : {}),
    });
  }

  const response = NextResponse.next();
  const trial = process.env.WEBMCP_ORIGIN_TRIAL_TOKEN?.trim();
  if (trial && PAGE_PATHS.has(path) && /^[a-zA-Z0-9+/]+={0,2}$/.test(trial)) {
    response.headers.set("Origin-Trial", trial);
  }
  if ((post || list) && index !== null) {
    response.headers.set("link", `<${canonical}.md${query}>; rel="alternate"; type="text/markdown", <${RESEARCH_CATALOG}>; rel="describedby"; type="application/json"`);
  }
  response.headers.set("vary", "Accept");
  if (path === "/") response.headers.set("link", HOME_LINKS);
  return response;
}

export const config = {
  matcher: ["/((?!_next/|docs(?:/|$)|.*\\.(?:png|jpe?g|gif|svg|ico|webp|avif|mp4|webm|vtt|woff2?|ttf|css|js|map)$).*)", "/api/:path*"],
};
