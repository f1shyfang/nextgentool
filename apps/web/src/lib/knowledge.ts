import { createHash, randomUUID } from "node:crypto";
import { auth } from "@clerk/nextjs/server";
import { env } from "@repo/env/server";
import { createDrizzlePipelineRepository } from "@/modules/deal-pipeline/infrastructure/drizzle-pipeline-repository";
import { createKnowledgeLibrary } from "@/modules/knowledge-search/application/library";
import { KnowledgeError } from "@/modules/knowledge-search/domain/source";
import { DrizzleSourceRepository } from "@/modules/knowledge-search/infrastructure/drizzle-source-repository";
import { DrizzleIngestionStore } from "@/modules/knowledge-search/infrastructure/ingestion-store";
import { createKnowledgeHandlers } from "@/modules/knowledge-search/presentation/http";
import { knowledgeStorage } from "./private-storage";

const developmentActor = {
  firmId: "00000000-0000-4000-8000-000000000001",
  userId: "00000000-0000-4000-8000-000000000002",
};

function library() {
  return createKnowledgeLibrary({
    repository: new DrizzleSourceRepository(),
    blobs: knowledgeStorage(),
    hash: (value) => createHash("sha256").update(value).digest("hex"),
    newId: randomUUID,
    now: () => new Date(),
    index: new DrizzleIngestionStore(),
  });
}

export const knowledgeHandlers = createKnowledgeHandlers({
  context: async (request) => {
    const hostname = new URL(request.url).hostname;
    const developmentMode =
      env.NODE_ENV !== "production" &&
      env.KNOWLEDGE_DEV_MODE === "true" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
    if (developmentMode)
      return { actor: developmentActor, library: library(), developmentMode };
    if (!env.CLERK_SECRET_KEY)
      throw new KnowledgeError(
        401,
        "Sign-in is not configured. Configure Clerk and firm membership to access the source library.",
      );
    const session = await auth();
    if (!session.userId || session.sessionStatus !== "active")
      throw new KnowledgeError(401, "Sign in to access the source library.");
    // The existing firm-member directory supplies stable internal IDs; client
    // parameters never select a firm or grant membership.
    const member = await createDrizzlePipelineRepository().memberForUser(
      session.userId,
    );
    if (!member)
      throw new KnowledgeError(
        403,
        "Ask your firm administrator to grant workspace membership.",
      );
    return {
      actor: { firmId: member.firmId, userId: member.memberId },
      library: library(),
      developmentMode: false,
    };
  },
  logError: (error) =>
    console.error(
      "Knowledge library request failed",
      error instanceof Error ? error.name : "UnknownError",
    ),
});
