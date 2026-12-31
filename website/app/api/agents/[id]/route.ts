import { setup } from "@/lib/catalog";
import { PROBLEM_CONTENT_TYPE, notFoundProblem } from "@/lib/agent-responses";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const guide = setup((await params).id);
  if (guide) return Response.json(guide);
  return Response.json(notFoundProblem(new URL(request.url).pathname), {
    status: 404, headers: { "content-type": PROBLEM_CONTENT_TYPE },
  });
}
