import { knowledgeHandlers } from "@/lib/knowledge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  return knowledgeHandlers.list(request);
}
export async function POST(request: Request) {
  return knowledgeHandlers.create(request);
}
