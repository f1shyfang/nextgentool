import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

const origin = new URL(process.argv[2] ?? "http://localhost:3019");
const databaseUrl = new URL(
  process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL,
);
assert.ok(
  databaseUrl.hostname.endsWith(".neon.tech"),
  "Expected a Neon database",
);
databaseUrl.searchParams.set("sslmode", "verify-full");
const sql = postgres(databaseUrl.toString(), { max: 1, connect_timeout: 20 });
const email = `neon-smoke-${randomUUID()}@example.invalid`;
let createdId;
async function createUser() {
  const body = JSON.stringify({ email });
  if (!process.argv.includes("--vercel")) {
    return fetch(new URL("/api/users/", origin), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
  }
  const response = spawnSync(
    "vercel",
    [
      "curl",
      "/api/users/",
      "--deployment",
      origin.origin,
      "--scope",
      "michaels-projects-1b03955c",
      "--",
      "--silent",
      "--show-error",
      "--request",
      "POST",
      "--header",
      "Content-Type: application/json",
      "--data",
      body,
      "--write-out",
      "\n%{http_code}",
    ],
    {
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  assert.equal(response.status, 0, "Authenticated Vercel request failed");
  const split = response.stdout.trim().lastIndexOf("\n");
  return {
    status: Number(response.stdout.trim().slice(split + 1)),
    json: async () => JSON.parse(response.stdout.slice(0, split)),
  };
}
try {
  const migrations =
    await sql`select count(*)::int as count from drizzle.__drizzle_migrations`;
  const journal = JSON.parse(
    readFileSync(
      new URL("../drizzle/meta/_journal.json", import.meta.url),
      "utf8",
    ),
  );
  assert.equal(
    migrations[0].count,
    journal.entries.length,
    "Expected all application migrations",
  );
  console.log(
    `PASS: Neon connection with verified TLS; ${migrations[0].count} migrations applied.`,
  );

  const response = await createUser();
  assert.equal(response.status, 201, "HTTP user creation must succeed");
  const user = await response.json();
  createdId = user.id;
  assert.equal(user.email, email);
  const rows =
    await sql`select id, email from users where id = ${createdId} and email = ${email}`;
  assert.equal(rows.length, 1, "HTTP-created user must persist in Neon");
  console.log(
    "PASS: HTTP POST /api/users/ -> 201; record read back from Neon.",
  );

  const duplicate = await createUser();
  assert.equal(duplicate.status, 409, "Database uniqueness must be enforced");
  console.log(
    "PASS: Duplicate HTTP write -> 409; database constraint enforced.",
  );
} finally {
  // Only remove this invocation's synthetic record, never existing user data.
  if (createdId) {
    await sql`delete from users where id = ${createdId} and email = ${email}`;
    console.log("PASS: Synthetic smoke-test record cleaned up.");
  }
  await sql.end();
}
