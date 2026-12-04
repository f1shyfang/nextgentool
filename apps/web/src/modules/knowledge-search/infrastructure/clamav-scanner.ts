import { createConnection } from "node:net";
import { type MalwareScanner, ProcessingError } from "../domain/processing";

/** Fail closed: only ClamAV's complete clean response releases a document. */
export class ClamAvScanner implements MalwareScanner {
  constructor(
    private readonly options: {
      host: string;
      port: number;
      timeoutMs?: number;
    },
  ) {}

  scan(bytes: Uint8Array): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = createConnection({
        host: this.options.host,
        port: this.options.port,
      });
      let response = Buffer.alloc(0);
      let settled = false;
      let sent = false;
      const finish = (error?: ProcessingError) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        socket.destroy();
        if (error) reject(error);
        else resolve();
      };
      const unavailable = () =>
        finish(
          new ProcessingError(
            "SCANNER_UNAVAILABLE",
            "Malware scanner unavailable.",
            true,
          ),
        );
      const deadline = setTimeout(
        unavailable,
        this.options.timeoutMs ?? 15_000,
      );
      socket.on("error", unavailable);
      socket.on("end", () => {
        if (!settled) unavailable();
      });
      socket.on("data", (chunk: Buffer) => {
        response = Buffer.concat([response, chunk]);
        if (response.length > 4096) return unavailable();
        const value = response.toString("utf8");
        if (!/[\0\n]/.test(value)) return;
        if (sent && /^stream: OK(?:\0|\r?\n)$/.test(value)) finish();
        else if (/^stream: [^\r\n\0]+ FOUND(?:\0|\r?\n)$/.test(value))
          finish(new ProcessingError("MALWARE_DETECTED", "Malware detected."));
        else unavailable();
      });
      socket.on("connect", async () => {
        const write = (chunk: Uint8Array | string) =>
          new Promise<void>((done, fail) => {
            socket.write(chunk, (error) => (error ? fail(error) : done()));
          });
        try {
          await write("zINSTREAM\0");
          for (
            let offset = 0;
            offset < bytes.length && !settled;
            offset += 65536
          ) {
            const chunk = bytes.subarray(offset, offset + 65536);
            const size = Buffer.alloc(4);
            size.writeUInt32BE(chunk.length);
            await write(size);
            await write(chunk);
          }
          if (!settled) {
            sent = true;
            await write(Buffer.alloc(4));
          }
        } catch {
          unavailable();
        }
      });
    });
  }
}
