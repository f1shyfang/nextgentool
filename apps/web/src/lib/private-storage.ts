import { resolve } from "node:path";
import { S3Client } from "@aws-sdk/client-s3";
import { env } from "@repo/env/server";
import { LocalBlobStore } from "../modules/knowledge-search/infrastructure/local-blob-store";
import { S3BlobStore } from "../modules/knowledge-search/infrastructure/s3-blob-store";
import { createPrivateStorage } from "../modules/research-and-diligence/infrastructure/files";

let s3: S3Client | undefined;
function hosted(prefix: "knowledge" | "research") {
  if (!env.OBJECT_STORAGE_BUCKET) return null;
  if (
    !env.OBJECT_STORAGE_ENDPOINT ||
    !env.OBJECT_STORAGE_REGION ||
    !env.OBJECT_STORAGE_ACCESS_KEY_ID ||
    !env.OBJECT_STORAGE_SECRET_ACCESS_KEY
  )
    throw new Error(
      "Complete private object storage configuration is required",
    );
  s3 ??= new S3Client({
    endpoint: env.OBJECT_STORAGE_ENDPOINT,
    region: env.OBJECT_STORAGE_REGION,
    credentials: {
      accessKeyId: env.OBJECT_STORAGE_ACCESS_KEY_ID,
      secretAccessKey: env.OBJECT_STORAGE_SECRET_ACCESS_KEY,
    },
    // Railway uses virtual-hosted addressing; Neon uses path-style addressing.
    forcePathStyle: env.OBJECT_STORAGE_PATH_STYLE === "true",
    requestHandler: { connectionTimeout: 5_000, requestTimeout: 30_000 },
  });
  return new S3BlobStore(s3, env.OBJECT_STORAGE_BUCKET, prefix);
}
function requireLocal() {
  if (env.NODE_ENV === "production")
    throw new Error("Hosted private storage is required in production");
}
export function knowledgeStorage() {
  const store = hosted("knowledge");
  if (store) return store;
  requireLocal();
  return new LocalBlobStore(resolve(env.KNOWLEDGE_STORAGE_PATH));
}
export function researchStorage() {
  const store = hosted("research");
  if (store) return store;
  requireLocal();
  return createPrivateStorage(env.RESEARCH_STORAGE_PATH);
}
