import { z } from "zod";

function usesVerifiedRemoteTls(databaseUrl: string) {
  const url = new URL(databaseUrl);
  const isLocalHost = ["localhost", "127.0.0.1", "[::1]"].includes(
    url.hostname,
  );

  return isLocalHost || url.searchParams.get("sslmode") === "verify-full";
}

export const serverEnvSchema = {
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  COMPANY_FIXTURE_JOBS_ENABLED: z.enum(["true", "false"]).default("false"),
  KNOWLEDGE_DEV_MODE: z.enum(["true", "false"]).default("false"),
  KNOWLEDGE_STORAGE_PATH: z.string().min(1).default(".knowledge-storage"),
  CLERK_SECRET_KEY: z.string().optional(),
  RESEARCH_STORAGE_PATH: z.string().default(".research-private"),
  CLAMAV_HOST: z.string().default("127.0.0.1"),
  CLAMAV_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
  OBJECT_STORAGE_BUCKET: z.string().min(1).optional(),
  OBJECT_STORAGE_ENDPOINT: z.url({ protocol: /^https$/ }).optional(),
  OBJECT_STORAGE_REGION: z.string().min(1).optional(),
  OBJECT_STORAGE_ACCESS_KEY_ID: z.string().min(1).optional(),
  OBJECT_STORAGE_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  OBJECT_STORAGE_PATH_STYLE: z.enum(["true", "false"]).default("false"),
  MALWARE_SCANNER_URL: z.url({ protocol: /^https$/ }).optional(),
  MALWARE_SCANNER_TOKEN: z.string().min(32).optional(),
  TEST_DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/ }).optional(),
  DATABASE_URL_UNPOOLED: z
    .url({ protocol: /^postgres(?:ql)?$/ })
    .refine(usesVerifiedRemoteTls, {
      error: "Remote PostgreSQL URLs must use sslmode=verify-full.",
    })
    .optional(),
  DATABASE_URL: z
    .url({ protocol: /^postgres(?:ql)?$/ })
    .refine(usesVerifiedRemoteTls, {
      error: "Remote PostgreSQL URLs must use sslmode=verify-full.",
    }),
};

export function loadServerEnv(runtimeEnv: Record<string, string | undefined>) {
  return z.object(serverEnvSchema).parse(runtimeEnv);
}
