import { knowledgeHandlers } from "@/lib/knowledge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return knowledgeHandlers.download(request, (await context.params).id);
}
