import { CLI_BIN, CONTACT_URL, MAINTAINER, NPM_PACKAGE, NPM_URL, REPO_URL, SECURITY_POLICY_URL, SITE_URL } from "./site";

export type Segment = string | { text: string; href: string } | { code: string };

export interface TrustSection {
  heading: string;
  paragraphs: Segment[][];
}

export interface TrustPage {
  path: string;
  title: string;
  description: string;
  lede: string;
  sections: TrustSection[];
}

const link = (text: string, href: string) => ({ text, href });
const code = (text: string) => ({ code: text });

export const OFFICIAL_CHANNELS =
  "agent-memory.dev is the only official AgentMemory website. The project has no accounts on X or LinkedIn.";

export const ABOUT: TrustPage = {
  path: "/about",
  title: "About agentmemory",
  description:
    "Who builds agentmemory, how the project is run, how it is licensed and where the code, package and documentation live.",
  lede: "agentmemory is open-source persistent memory for AI coding agents. It runs on your own machine, and the project is developed in the open on GitHub.",
  sections: [
    {
      heading: "What it is",
      paragraphs: [
        [
          "agentmemory captures what a coding agent does during a session through hooks, stores and indexes it on your machine by default, and hands the relevant memories back to the next session. Agents reach it through native plugins, the MCP server or the local REST API on port 3111.",
        ],
        [
          "It is self-hosted software. There is no account, no hosted tier and no telemetry, and ",
          link("agent-memory.dev", SITE_URL),
          " only publishes documentation.",
        ],
      ],
    },
    {
      heading: "Who builds it",
      paragraphs: [
        [
          "The project was started in February 2026 by ",
          link(`${MAINTAINER.name} (@${MAINTAINER.github})`, MAINTAINER.url),
          ", who leads it as described in ",
          link("MAINTAINERS.md", `${REPO_URL}/blob/main/MAINTAINERS.md`),
          ". Contributors are listed in the ",
          link("GitHub contributor graph", `${REPO_URL}/graphs/contributors`),
          ", and decisions follow ",
          link("GOVERNANCE.md", `${REPO_URL}/blob/main/GOVERNANCE.md`),
          ".",
        ],
      ],
    },
    {
      heading: "License",
      paragraphs: [
        [
          "agentmemory is licensed under ",
          link("Apache-2.0", `${REPO_URL}/blob/main/LICENSE`),
          ". The whole runtime is open source, including everything that runs on your machine.",
        ],
      ],
    },
    {
      heading: "Where things live",
      paragraphs: [
        [OFFICIAL_CHANNELS],
        ["Source code: ", link(REPO_URL.replace("https://", ""), REPO_URL), "."],
        [
          "npm package: ",
          link(NPM_PACKAGE, NPM_URL),
          ", which installs the ",
          code(CLI_BIN),
          " command. Start it with ",
          code(`npx -y ${NPM_PACKAGE}@latest`),
          ".",
        ],
        ["Documentation: ", link(`${SITE_URL}/docs`, `${SITE_URL}/docs`), ", plus ", link("llms.txt", `${SITE_URL}/llms.txt`), " for agents."],
        ["Release history: ", link("changelog", `${SITE_URL}/changelog`), "."],
      ],
    },
  ],
};

export const CONTACT: TrustPage = {
  path: "/contact",
  title: "Contact",
  description:
    "How to reach the agentmemory maintainers: GitHub issues for questions, bugs and requests, and a private advisory for security reports.",
  lede: OFFICIAL_CHANNELS + " Contact the maintainers on GitHub.",
  sections: [
    {
      heading: "Questions, bugs and feature requests",
      paragraphs: [
        [
          "Open an issue at ",
          link(CONTACT_URL.replace("https://", ""), CONTACT_URL),
          ". Search the ",
          link("existing issues", `${REPO_URL}/issues`),
          " first, since many questions already have an answer there. Open-ended questions are also welcome in ",
          link("GitHub Discussions", `${REPO_URL}/discussions`),
          ".",
        ],
        [
          "A useful report says what you ran, what you expected and what happened, plus the output of ",
          code(`${CLI_BIN} --version`),
          ", your operating system, your Node.js version and the coding agent you use.",
        ],
      ],
    },
    {
      heading: "Security vulnerabilities",
      paragraphs: [
        [
          "Do not open a public issue for a suspected vulnerability. Follow ",
          link("SECURITY.md", SECURITY_POLICY_URL),
          " and use the private ",
          link("GitHub Security Advisory form", `${REPO_URL}/security/advisories/new`),
          ". The policy explains what to include and how disclosure is coordinated.",
        ],
      ],
    },
    {
      heading: "Contributing",
      paragraphs: [
        [
          "Pull requests are welcome. ",
          link("CONTRIBUTING.md", `${REPO_URL}/blob/main/CONTRIBUTING.md`),
          " describes the checks to run and how changes are reviewed.",
        ],
      ],
    },
    {
      heading: "What is not offered",
      paragraphs: [
        [
          "The project has no support email address, phone line or office address, and there is no paid support tier. Everything goes through GitHub so the answers stay public for the next person with the same question.",
        ],
      ],
    },
  ],
};

export const TRUST_PAGES = [ABOUT, CONTACT];

function segmentMarkdown(segment: Segment): string {
  if (typeof segment === "string") return segment;
  if ("href" in segment) return `[${segment.text}](${segment.href})`;
  return `\`${segment.code}\``;
}

export function trustPageMarkdown(page: TrustPage): string {
  return [
    `# ${page.title}`,
    "",
    page.lede,
    "",
    ...page.sections.flatMap((section) => [
      `## ${section.heading}`,
      "",
      ...section.paragraphs.flatMap((paragraph) => [paragraph.map(segmentMarkdown).join(""), ""]),
    ]),
    `HTML version: ${SITE_URL}${page.path}`,
    "",
  ].join("\n");
}
