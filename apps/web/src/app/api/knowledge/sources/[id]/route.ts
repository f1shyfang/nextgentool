import { knowledgeHandlers } from "@/lib/knowledge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  return knowledgeHandlers.detail(request, (await context.params).id);
}
export async function PATCH(request: Request, context: Context) {
  return knowledgeHandlers.edit(request, (await context.params).id);
}
export async function DELETE(request: Request, context: Context) {
  return knowledgeHandlers.remove(request, (await context.params).id);
}
