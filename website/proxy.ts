import { AGENTS, agentPath } from "@/lib/site";
import { directoryMarkdown, guideMarkdown } from "@/lib/agent-guides";
import { NextResponse, type NextRequest } from "next/server";
import { benchmarkMarkdown, homeMarkdown } from "@/lib/llms";
import { PROBLEM_CONTENT_TYPE, notFoundMarkdown, notFoundProblem } from "@/lib/agent-responses";
import { preferredRepresentation, type Representation } from "@/lib/negotiate";
import { KNOWN_PATHS } from "@/lib/routes";
import { ABOUT, CONTACT, trustPageMarkdown } from "@/lib/trust-pages";
import { POSTS, pageCount, parsePage, postMarkdown, postPath, researchIndexMarkdown } from "@/lib/research";

const MARKDOWN_PAGES: Partial<Record<string, () => string>> = {
  "/": homeMarkdown,
  "/agents": directoryMarkdown,
  ...Object.fromEntries(AGENTS.map((agent) => [agentPath(agent), () => guideMarkdown(agent)])),
  "/benchmarks": benchmarkMarkdown,
  [ABOUT.path]: () => trustPageMarkdown(ABOUT),
  [CONTACT.path]: () => trustPageMarkdown(CONTACT),
  "/research": researchIndexMarkdown,
  ...Object.fromEntries(POSTS.map((post) => [postPath(post), () => postMarkdown(post)])),
};

const HOME_LINKS = '</.well-known/api-catalog>; rel="api-catalog", </llms.txt>; rel="describedby"; type="text/plain"';

function validPage(params: URLSearchParams): boolean {
  const values = params.getAll("page");
  if (values.length === 0) return true;
  return values.length === 1 && parsePage(values[0], pageCount(POSTS)) !== null;
}

function normalize(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
}

function markdownResponse(body: string, status: number, headers: Record<string, string>): NextResponse {
  return new NextResponse(body, {
    status,
    headers: { "content-type": "text/markdown; charset=utf-8", vary: "Accept", ...headers },
  });
}

export function proxy(request: NextRequest): NextResponse {
  const path = normalize(request.nextUrl.pathname);
  const guide = path === "/agents.md" || (path.startsWith("/agents/") && path.endsWith(".md"));
  const canonical = guide ? path.slice(0, -3) : path;
  const known = KNOWN_PATHS.has(canonical);
  const isApi = path === "/api" || path.startsWith("/api/");
  const page = MARKDOWN_PAGES[canonical];
  const available: Representation[] = known ? (page ? ["html", "markdown"] : ["html"]) : ["html", "markdown", "json"];
  const wants = guide ? "markdown" : preferredRepresentation(request.headers.get("accept"), available);

  if (!known && (isApi || wants === "json")) {
    return new NextResponse(JSON.stringify(notFoundProblem(path)), {
      status: 404,
      headers: { "content-type": PROBLEM_CONTENT_TYPE, vary: "Accept", "cache-control": "no-store" },
    });
  }

  if (wants === "markdown" && !known) {
    return markdownResponse(notFoundMarkdown(path), 404, { "cache-control": "no-store" });
  }

  if (wants === "markdown" && path === "/research" && !validPage(request.nextUrl.searchParams)) {
    return markdownResponse(notFoundMarkdown(`${path}${request.nextUrl.search}`), 404, { "cache-control": "no-store" });
  }

  if (wants === "markdown" && page) {
    return markdownResponse(page(), 200, {
      "cache-control": "public, max-age=3600",
      ...(path === "/" ? { link: HOME_LINKS } : {}),
      ...(guide ? { link: `<${canonical}>; rel="canonical"` } : {}),
    });
  }

  const response = NextResponse.next();
  response.headers.set("vary", "Accept");
  if (path === "/") response.headers.set("link", HOME_LINKS);
  return response;
}

export const config = {
  matcher: ["/((?!_next/|docs(?:/|$)|.*\\.(?:png|jpe?g|gif|svg|ico|webp|avif|mp4|webm|woff2?|ttf|css|js|map)$).*)", "/api/:path*"],
};
