import { spawn } from "node:child_process";
import { resolve } from "node:path";
import {
  type ExtractedSection,
  ProcessingError,
  type TextExtractor,
} from "../domain/processing";

const LIMIT = 10 * 1024 * 1024;
const MAX_OUTPUT = 4 * 1024 * 1024;
const ERROR_CODES = new Set([
  "NO_TEXT",
  "EXTRACTION_LIMIT",
  "EXTRACTION_FAILED",
]);

/** Parser process gets neither application credentials nor inherited Node flags. */
export class IsolatedTextExtractor implements TextExtractor {
  constructor(
    private readonly options: { scriptPath?: string; timeoutMs?: number } = {},
  ) {}

  async extract(
    mediaType: string,
    bytes: Uint8Array,
  ): Promise<ExtractedSection[]> {
    if (bytes.length > LIMIT)
      throw new ProcessingError(
        "EXTRACTION_LIMIT",
        "Document exceeds extraction limit.",
      );
    return new Promise((resolveResult, reject) => {
      const child = spawn(
        process.execPath,
        [
          "--max-old-space-size=256",
          this.options.scriptPath ??
            resolve(process.cwd(), "scripts/knowledge-extract.mjs"),
          mediaType,
        ],
        {
          env: { LANG: "C.UTF-8", TZ: "UTC", NODE_ENV: "production" },
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true,
        },
      );
      const output: Buffer[] = [];
      let size = 0;
      let settled = false;
      const fail = (code = "EXTRACTION_FAILED") => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        child.kill("SIGKILL");
        reject(new ProcessingError(code, "Document text extraction failed."));
      };
      const deadline = setTimeout(
        () => fail(),
        this.options.timeoutMs ?? 30_000,
      );
      child.on("error", () => fail());
      child.stdin.on("error", () => fail());
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_OUTPUT) return fail("EXTRACTION_LIMIT");
        output.push(chunk);
      });
      child.on("close", (code) => {
        if (settled) return;
        if (code !== 0) return fail();
        try {
          const result = JSON.parse(Buffer.concat(output).toString("utf8"));
          if (typeof result.error === "string")
            return fail(
              ERROR_CODES.has(result.error)
                ? result.error
                : "EXTRACTION_FAILED",
            );
          if (!Array.isArray(result.sections) || !result.sections.length)
            return fail();
          let characters = 0;
          for (const section of result.sections) {
            if (
              !section ||
              typeof section.text !== "string" ||
              typeof section.locator !== "string" ||
              !section.text.trim() ||
              section.locator.length > 200
            )
              return fail();
            characters += section.text.length;
          }
          if (characters > 500_000) return fail("EXTRACTION_LIMIT");
          settled = true;
          clearTimeout(deadline);
          resolveResult(
            result.sections.map(({ locator, text }: ExtractedSection) => ({
              locator,
              text,
            })),
          );
        } catch {
          fail();
        }
      });
      child.stdin.end(bytes);
    });
  }
}
