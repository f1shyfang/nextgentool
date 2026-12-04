import { knowledgeHandlers } from "@/lib/knowledge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string; passageId: string }> },
) {
  const { id, passageId } = await context.params;
  return knowledgeHandlers.passage(request, id, passageId);
}
