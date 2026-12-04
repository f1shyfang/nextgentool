import { knowledgeHandlers } from "@/lib/knowledge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return knowledgeHandlers.retry(request, (await context.params).id);
}
