import { createHash, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { MalwareScanner } from "../src/modules/knowledge-search/domain/processing";
import { ClamAvScanner } from "../src/modules/knowledge-search/infrastructure/clamav-scanner";

const MAX_BYTES = 25 * 1024 * 1024;
export function scannerServer(scanner: MalwareScanner, token: string) {
  if (token.length < 32) throw new Error("A strong scanner token is required");
  const expected = createHash("sha256").update(`Bearer ${token}`).digest();
  let active = 0;
  const reply = (res: ServerResponse, status: number, body: object) => {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(body));
  };
  const authenticated = (req: IncomingMessage) =>
    timingSafeEqual(
      expected,
      createHash("sha256")
        .update(req.headers.authorization ?? "")
        .digest(),
    );
  return createServer(
    { requestTimeout: 60_000, headersTimeout: 10_000 },
    async (req, res) => {
      if (req.url === "/health" && req.method === "GET") {
        try {
          await scanner.scan(Buffer.from("healthcheck"));
          reply(res, 200, { status: "ready" });
        } catch {
          reply(res, 503, { status: "unavailable" });
        }
        return;
      }
      if (!authenticated(req)) {
        reply(res, 401, { status: "unauthorized" });
        return;
      }
      if (req.method !== "POST" || req.url !== "/scan") {
        reply(res, 404, { status: "not_found" });
        return;
      }
      if (active >= 2) {
        reply(res, 429, { status: "busy" });
        return;
      }
      active++;
      try {
        if (Number(req.headers["content-length"]) > MAX_BYTES) {
          reply(res, 413, { status: "too_large" });
          return;
        }
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX_BYTES) {
            reply(res, 413, { status: "too_large" });
            return;
          }
          chunks.push(Buffer.from(chunk));
        }
        if (!size) {
          reply(res, 400, { status: "empty" });
          return;
        }
        await scanner.scan(Buffer.concat(chunks));
        reply(res, 200, { status: "clean" });
      } catch (error) {
        if ((error as { code?: string }).code === "MALWARE_DETECTED")
          reply(res, 422, { status: "infected" });
        else reply(res, 503, { status: "unavailable" });
      } finally {
        active--;
      }
    },
  );
}

if (process.argv.includes("--serve")) {
  scannerServer(
    new ClamAvScanner({ host: "127.0.0.1", port: 3310, timeoutMs: 35_000 }),
    process.env.MALWARE_SCANNER_TOKEN ?? "",
  ).listen(Number(process.env.PORT ?? 8080), "0.0.0.0", () =>
    console.info("Authenticated scanner gateway listening."),
  );
}
