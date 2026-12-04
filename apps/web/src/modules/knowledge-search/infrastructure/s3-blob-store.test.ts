import { S3Client } from "@aws-sdk/client-s3";
import { expect, it, vi } from "vitest";
import { S3BlobStore } from "./s3-blob-store";

const key = "3536a868-4695-47be-af6f-0be44d9f5b38";
it("uses immutable private writes and keeps the two libraries in separate prefixes", async () => {
  const client = new S3Client({ region: "auto" });
  const send = vi.spyOn(client, "send").mockResolvedValue({} as never);
  await new S3BlobStore(client, "private-bucket", "knowledge").put(
    key,
    Buffer.from("test"),
  );
  expect(send.mock.calls[0][0].input).toMatchObject({
    Bucket: "private-bucket",
    Key: `knowledge/${key}`,
    IfNoneMatch: "*",
    CacheControl: "private, no-store",
  });
  await new S3BlobStore(client, "private-bucket", "research").remove(key);
  expect(send.mock.calls[1][0].input).toMatchObject({ Key: `research/${key}` });
});
it("rejects invalid keys before issuing storage operations", async () => {
  const client = new S3Client({ region: "auto" });
  const send = vi.spyOn(client, "send");
  await expect(
    new S3BlobStore(client, "private-bucket", "research").get(
      "../knowledge/private",
    ),
  ).rejects.toThrow("Invalid");
  expect(send).not.toHaveBeenCalled();
});
it("does not replace different bytes on a conditional-write conflict", async () => {
  const client = new S3Client({ region: "auto" });
  vi.spyOn(client, "send")
    .mockRejectedValueOnce({ $metadata: { httpStatusCode: 412 } })
    .mockResolvedValueOnce({
      Body: { transformToByteArray: async () => Buffer.from("original") },
    } as never);
  await expect(
    new S3BlobStore(client, "private-bucket", "research").put(
      key,
      Buffer.from("changed"),
    ),
  ).rejects.toThrow("immutable");
});
it("lists only its own valid keys across all result pages", async () => {
  const client = new S3Client({ region: "auto" });
  const send = vi
    .spyOn(client, "send")
    .mockResolvedValueOnce({
      Contents: [{ Key: `research/${key}`, LastModified: new Date(0) }],
      IsTruncated: true,
      NextContinuationToken: "page2",
    } as never)
    .mockResolvedValueOnce({
      Contents: [{ Key: "research/not-an-id", LastModified: new Date() }],
    } as never);
  expect(
    await new S3BlobStore(client, "private-bucket", "research").keys(),
  ).toEqual([{ key, modifiedAt: 0 }]);
  expect(send.mock.calls[1][0].input).toMatchObject({
    Prefix: "research/",
    ContinuationToken: "page2",
  });
});
