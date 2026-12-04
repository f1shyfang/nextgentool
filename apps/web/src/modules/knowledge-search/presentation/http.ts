import { z } from "zod";
import type { KnowledgeLibrary } from "../application/library";
import { type Actor, KnowledgeError, sourceDto } from "../domain/source";
import {
  MAX_UPLOAD_BYTES,
  validateDocument,
} from "../infrastructure/validate-document";

const title = z.string().trim().min(1, "Enter a title.").max(200);
const visibility = z.enum(["private", "firm"]);
const noteBody = z
  .string()
  .min(1)
  .max(100000)
  .refine((value) => value.trim().length > 0, "Write some note text.");
const newNoteSchema = z
  .object({
    id: z.uuid(),
    kind: z.literal("note"),
    title,
    visibility,
    body: noteBody,
  })
  .strict();
const uploadSchema = z.object({ id: z.uuid(), title, visibility }).strict();
const editSchema = z
  .object({
    expectedVersion: z.number().int().positive().max(2147483646),
    title,
    visibility,
    body: noteBody.optional(),
  })
  .strict();
const deleteSchema = z
  .object({ expectedVersion: z.number().int().positive().max(2147483646) })
  .strict();

export type KnowledgeContext = {
  actor: Actor;
  library: KnowledgeLibrary;
  developmentMode: boolean;
};
const privateHeaders = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  Vary: "Cookie",
};

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new KnowledgeError(
      400,
      parsed.error.issues[0]?.message ?? "Invalid request.",
    );
  return parsed.data;
}

function mutationOrigin(request: Request) {
  if (
    request.headers.get("origin") !== new URL(request.url).origin ||
    request.headers.get("sec-fetch-site") === "cross-site"
  ) {
    throw new KnowledgeError(403, "Submit changes from this application.");
  }
}

async function boundedBody(
  request: Request,
  limit: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(request.headers.get("content-length")) > limit)
    throw new KnowledgeError(413, "The submitted content is too large.");
  const reader = request.body?.getReader();
  if (!reader) throw new KnowledgeError(400, "A request body is required.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new KnowledgeError(413, "The submitted content is too large.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return body;
}

async function readJson(request: Request): Promise<unknown> {
  if (
    !request.headers
      .get("content-type")
      ?.toLowerCase()
      .startsWith("application/json")
  )
    throw new KnowledgeError(415, "Send changes as JSON.");
  const body = await boundedBody(request, 512 * 1024);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw new KnowledgeError(400, "The request must contain valid JSON.");
  }
}

export function createKnowledgeHandlers(deps: {
  context: (request: Request) => Promise<KnowledgeContext>;
  logError: (error: unknown) => void;
}) {
  function handler(
    action: (
      request: Request,
      context: KnowledgeContext,
      id?: string,
      passageId?: string,
    ) => Promise<Response>,
  ) {
    return async (request: Request, id?: string, passageId?: string) => {
      try {
        const context = await deps.context(request);
        if (request.method !== "GET" && request.method !== "HEAD")
          mutationOrigin(request);
        if (id !== undefined) parse(z.uuid(), id);
        if (passageId !== undefined) parse(z.uuid(), passageId);
        return await action(request, context, id, passageId);
      } catch (error) {
        if (error instanceof KnowledgeError)
          return Response.json(
            { error: error.message },
            { status: error.status, headers: privateHeaders },
          );
        deps.logError(error);
        return Response.json(
          {
            error:
              "The source library is temporarily unavailable. Try again. If deletion failed, retry it to finish removing stored content.",
          },
          { status: 503, headers: privateHeaders },
        );
      }
    };
  }
  const json = (value: unknown, status = 200) =>
    Response.json(value, { status, headers: privateHeaders });

  return {
    search: handler(async (request, { library, actor }) => {
      const params = parse(
        z
          .object({
            q: z.string().trim().min(1).max(300),
            kind: z.enum(["note", "document"]).optional(),
          })
          .strict(),
        Object.fromEntries(new URL(request.url).searchParams),
      );
      return json({ hits: await library.search(actor, params.q, params.kind) });
    }),
    passage: handler(async (_request, { library, actor }, id, passageId) =>
      json({
        passage: await library.passage(actor, id ?? "", passageId ?? ""),
      }),
    ),
    retry: handler(async (request, { library, actor }, id) => {
      const { expectedVersion } = parse(deleteSchema, await readJson(request));
      return json({
        source: sourceDto(
          await library.retry(actor, id ?? "", expectedVersion),
          actor,
        ),
      });
    }),
    list: handler(async (_request, { library, actor, developmentMode }) =>
      json({
        sources: (await library.list(actor)).map((source) =>
          sourceDto(source, actor),
        ),
        developmentMode,
      }),
    ),
    create: handler(async (request, { library, actor }) => {
      if (
        request.headers
          .get("content-type")
          ?.toLowerCase()
          .startsWith("multipart/form-data")
      ) {
        const bytes = await boundedBody(request, MAX_UPLOAD_BYTES + 64 * 1024);
        let form: FormData;
        try {
          form = await new Request(request.url, {
            method: "POST",
            headers: request.headers,
            body: bytes,
          }).formData();
        } catch {
          throw new KnowledgeError(
            400,
            "The upload could not be read. Select the file and try again.",
          );
        }
        const entries = [...form.keys()];
        if (
          entries.length !== 4 ||
          new Set(entries).size !== 4 ||
          entries.some(
            (key) => !["id", "title", "visibility", "file"].includes(key),
          )
        )
          throw new KnowledgeError(
            400,
            "Upload one file with its title and visibility.",
          );
        const input = parse(uploadSchema, {
          id: form.get("id"),
          title: form.get("title"),
          visibility: form.get("visibility"),
        });
        const file = form.get("file");
        if (!(file instanceof File))
          throw new KnowledgeError(400, "Select one file to upload.");
        const content = new Uint8Array(await file.arrayBuffer());
        const document = validateDocument(file.name, content);
        const source = await library.upload(actor, {
          ...input,
          ...document,
          bytes: content,
        });
        return json({ source: sourceDto(source, actor) }, 201);
      }
      const input = parse(newNoteSchema, await readJson(request));
      return json(
        { source: sourceDto(await library.createNote(actor, input), actor) },
        201,
      );
    }),
    detail: handler(async (_request, { library, actor }, id) =>
      json({ source: sourceDto(await library.get(actor, id ?? ""), actor) }),
    ),
    edit: handler(async (request, { library, actor }, id) =>
      json({
        source: sourceDto(
          await library.edit(
            actor,
            id ?? "",
            parse(editSchema, await readJson(request)),
          ),
          actor,
        ),
      }),
    ),
    remove: handler(async (request, { library, actor }, id) => {
      const { expectedVersion } = parse(deleteSchema, await readJson(request));
      await library.remove(actor, id ?? "", expectedVersion);
      return new Response(null, { status: 204, headers: privateHeaders });
    }),
    download: handler(async (request, { library, actor }, id) => {
      const rawVersion = new URL(request.url).searchParams.get("version");
      const version =
        rawVersion === null
          ? undefined
          : parse(
              z.coerce.number().int().positive().max(2147483647),
              rawVersion,
            );
      const { bytes, filename } = await library.download(
        actor,
        id ?? "",
        version,
      );
      const encodedName = encodeURIComponent(filename).replace(
        /['()*]/g,
        (character) => `%${character.charCodeAt(0).toString(16)}`,
      );
      return new Response(new Uint8Array(bytes), {
        headers: {
          ...privateHeaders,
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="document"; filename*=UTF-8''${encodedName}`,
          "Content-Security-Policy": "sandbox; default-src 'none'",
          "Content-Length": String(bytes.byteLength),
        },
      });
    }),
  };
}
