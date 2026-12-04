import { spawnSync } from "node:child_process";

// Neon writes credentials at the workspace root. Forward them before Next.js
// loads the app's local files, without copying or printing any credentials.
for (const key of ["DATABASE_URL", "DATABASE_URL_UNPOOLED"]) {
  if (!process.env[key]) continue;
  const url = new URL(process.env[key]);
  if (url.hostname.endsWith(".neon.tech")) {
    url.searchParams.set("sslmode", "verify-full");
    process.env[key] = url.toString();
  }
}

const result = spawnSync("pnpm", process.argv.slice(2), {
  stdio: "inherit",
  env: process.env,
});
if (result.error) {
  console.error(`Could not start pnpm: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
