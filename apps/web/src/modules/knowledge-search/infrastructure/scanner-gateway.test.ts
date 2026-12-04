import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { scannerServer } from "../../../../scripts/scanner-server";
import { ProcessingError } from "../domain/processing";

const token = "test-only-token-".repeat(4);
const servers: ReturnType<typeof scannerServer>[] = [];
async function start(scan: (bytes: Uint8Array) => Promise<void>) {
  const server = scannerServer({ scan }, token);
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((done) => {
          server.closeAllConnections();
          server.close(() => done());
        }),
    ),
  );
});
describe("hosted scanner boundary", () => {
  it("rejects unauthenticated uploads before calling the scanner", async () => {
    let called = false;
    const url = await start(async () => {
      called = true;
    });
    expect(
      (await fetch(`${url}/scan`, { method: "POST", body: "test" })).status,
    ).toBe(401);
    expect(called).toBe(false);
  });
  it("releases only a completed clean scan and blocks detected malware", async () => {
    const url = await start(async (bytes) => {
      if (Buffer.from(bytes).toString() === "infected")
        throw new ProcessingError("MALWARE_DETECTED", "test");
    });
    const headers = { Authorization: `Bearer ${token}` };
    expect(
      await (
        await fetch(`${url}/scan`, { method: "POST", headers, body: "clean" })
      ).json(),
    ).toEqual({ status: "clean" });
    const blocked = await fetch(`${url}/scan`, {
      method: "POST",
      headers,
      body: "infected",
    });
    expect(blocked.status).toBe(422);
    expect(await blocked.json()).toEqual({ status: "infected" });
  });
  it("fails closed and reports unhealthy when the scanner is unavailable", async () => {
    const url = await start(async () => {
      throw Error("internal scanner failure");
    });
    expect((await fetch(`${url}/health`)).status).toBe(503);
    const response = await fetch(`${url}/scan`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: "test",
    });
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("internal");
  });
});
