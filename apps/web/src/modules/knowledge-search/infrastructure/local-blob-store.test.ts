import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalBlobStore } from "./local-blob-store";

describe("LocalBlobStore", () => {
  let directory: string;
  let store: LocalBlobStore;

  beforeEach(async () => {
    directory = await mkdtemp(
      join(await realpath(tmpdir()), "knowledge-blob-test-"),
    );
    store = new LocalBlobStore(directory);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("roundtrips binary bytes with private permissions", async () => {
    const key = randomUUID();
    const bytes = new Uint8Array([0, 255, 12, 0, 128]);
    await store.put(key, bytes);
    expect(await store.get(key)).toEqual(Buffer.from(bytes));
    expect((await stat(join(directory, key))).mode & 0o777).toBe(0o600);
    expect((await stat(directory)).mode & 0o077).toBe(0);
    expect(await readdir(directory)).toEqual([key]);
  });

  it("publishes one complete immutable value when writers race for a key", async () => {
    const key = randomUUID();
    const candidates = [Buffer.alloc(65536, 12), Buffer.alloc(65536, 42)];
    const results = await Promise.allSettled(
      candidates.map((bytes) => store.put(key, bytes)),
    );
    const winner = results.findIndex((result) => result.status === "fulfilled");
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.find((result) => result.status === "rejected"),
    ).toMatchObject({ reason: { status: 409 } });
    expect(await store.get(key)).toEqual(candidates[winner]);
    expect(await readdir(directory)).toEqual([key]);
  });

  it("rejects path traversal and malformed keys for every operation", async () => {
    for (const key of [
      "../outside",
      "/tmp/outside",
      "",
      `${randomUUID()}/file`,
      "not-a-uuid",
    ]) {
      await expect(store.put(key, Buffer.from("bad"))).rejects.toMatchObject({
        status: 400,
      });
      await expect(store.get(key)).rejects.toMatchObject({ status: 400 });
      await expect(store.remove(key)).rejects.toMatchObject({ status: 400 });
    }
    expect(await readdir(directory)).toEqual([]);
  });

  it("does not follow file symlinks or overwrite their targets", async () => {
    const target = join(directory, "outside-content");
    await writeFile(target, "secret", { mode: 0o600 });
    const key = randomUUID();
    await symlink(target, join(directory, key));
    await expect(store.get(key)).rejects.toThrow();
    await expect(store.put(key, Buffer.from("changed"))).rejects.toMatchObject({
      status: 409,
    });
    await store.remove(key);
    expect(await readFile(target, "utf8")).toBe("secret");
  });

  it("rejects relative, symlinked, and publicly accessible storage directories", async () => {
    expect(() => new LocalBlobStore("relative")).toThrow("absolute");
    const alias = join(directory, "alias");
    await symlink(directory, alias);
    await expect(
      new LocalBlobStore(alias).put(randomUUID(), Buffer.from("bad")),
    ).rejects.toThrow("private directory");
    await chmod(directory, 0o755);
    await expect(store.put(randomUUID(), Buffer.from("bad"))).rejects.toThrow(
      "private directory",
    );
  });

  it("allows repeated cleanup and reports missing reads", async () => {
    const key = randomUUID();
    await store.put(key, Buffer.from("delete me"));
    await store.remove(key);
    await store.remove(key);
    await expect(store.get(key)).rejects.toMatchObject({ status: 404 });
  });
});
