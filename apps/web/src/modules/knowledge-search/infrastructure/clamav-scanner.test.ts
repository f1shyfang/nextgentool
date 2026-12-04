import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ClamAvScanner } from "./clamav-scanner";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve())),
      ),
  );
});
async function scanner(response: string | null, timeoutMs = 500) {
  const server = createServer((socket) => {
    let bytes = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      bytes = Buffer.concat([bytes, chunk]);
      if (
        bytes.length < 10 ||
        bytes.subarray(0, 10).toString() !== "zINSTREAM\0"
      )
        return;
      let position = 10;
      while (position + 4 <= bytes.length) {
        const size = bytes.readUInt32BE(position);
        position += 4;
        if (size === 0) {
          if (response !== null) socket.end(response);
          return;
        }
        if (position + size > bytes.length) return;
        position += size;
      }
    });
    socket.on("error", () => {});
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing server port");
  return new ClamAvScanner({
    host: "127.0.0.1",
    port: address.port,
    timeoutMs,
  });
}
describe("ClamAvScanner", () => {
  it("streams binary document chunks and accepts a complete clean response", async () => {
    await expect(
      (await scanner("stream: OK\0")).scan(Buffer.alloc(150000, 255)),
    ).resolves.toBeUndefined();
  });
  it("blocks malware without retrying", async () => {
    await expect(
      (await scanner("stream: Eicar-Test-Signature FOUND\0")).scan(
        Buffer.from("infected"),
      ),
    ).rejects.toMatchObject({ code: "MALWARE_DETECTED", retryable: false });
  });
  it.each([
    "OK\0",
    "stream: OK\0unexpected",
    "stream: OK",
    "stream: ERROR\0",
    "a".repeat(5000),
  ])(
    "fails closed for malformed or oversized scanner replies",
    async (reply) => {
      await expect(
        (await scanner(reply)).scan(Buffer.from("doc")),
      ).rejects.toMatchObject({ code: "SCANNER_UNAVAILABLE", retryable: true });
    },
  );
  it("enforces the overall scanner deadline", async () => {
    await expect(
      (await scanner(null, 25)).scan(Buffer.from("doc")),
    ).rejects.toMatchObject({ code: "SCANNER_UNAVAILABLE", retryable: true });
  });
});
