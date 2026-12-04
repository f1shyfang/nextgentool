import { knowledgeHandlers } from "@/lib/knowledge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  return knowledgeHandlers.search(request);
}
