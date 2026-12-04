import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  realpath,
  unlink,
} from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { type BlobStore, KnowledgeError } from "../domain/source";

const uuidKey =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isMissing = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === "ENOENT";

/** Private local storage for a single host, mounted outside public assets. */
export class LocalBlobStore implements BlobStore {
  private readonly directory: string;

  constructor(directory: string) {
    if (!isAbsolute(directory))
      throw new Error("Knowledge storage directory must be absolute");
    this.directory = resolve(directory);
  }

  private async path(key: string): Promise<string> {
    if (!uuidKey.test(key)) throw new KnowledgeError(400, "Invalid blob key");
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const stats = await lstat(this.directory);
    if (
      !stats.isDirectory() ||
      stats.isSymbolicLink() ||
      (stats.mode & 0o077) !== 0 ||
      (await realpath(this.directory)) !== this.directory
    ) {
      throw new Error(
        "Knowledge storage must be a private directory without symlinks",
      );
    }
    return join(this.directory, key);
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    const destination = await this.path(key);
    const temporary = join(this.directory, `.tmp-${randomUUID()}`);
    const handle = await open(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      // A hard link publishes the complete file atomically and never overwrites
      // an existing key, even when two uploads race.
      try {
        await link(temporary, destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw new KnowledgeError(409, "Blob key already exists");
        }
        throw error;
      }
    } finally {
      await handle.close();
      await unlink(temporary).catch((error: unknown) => {
        if (!isMissing(error)) throw error;
      });
    }
  }

  async get(key: string): Promise<Uint8Array> {
    const path = await this.path(key);
    let handle: FileHandle | undefined;
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stats = await handle.stat();
      if (!stats.isFile() || (stats.mode & 0o077) !== 0) {
        throw new Error("Invalid knowledge storage file");
      }
      return await handle.readFile();
    } catch (error) {
      if (isMissing(error))
        throw new KnowledgeError(404, "Document content not found");
      throw error;
    } finally {
      await handle?.close();
    }
  }

  async remove(key: string): Promise<void> {
    const path = await this.path(key);
    try {
      // unlink removes a directory entry without following symlinks.
      await unlink(path);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
}
