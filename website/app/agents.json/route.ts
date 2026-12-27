import { AGENTS, INSTALL_CMD } from "@/lib/site";
import { guideFor, start } from "@/lib/agent-guides";

export const dynamic = "force-static";

export function GET() {
  return Response.json({
    server: { command: INSTALL_CMD, note: start },
    agents: AGENTS.map(guideFor),
  });
}
