/**
 * o1js key cache in the browser's Origin Private File System (OPFS), with the
 * same layout as o1js's Cache.FileSystem: `<persistentId>.header` holds the
 * uniqueId, `<persistentId>` the data.
 *
 * o1js reads and writes the cache synchronously. In a dedicated worker OPFS
 * files can be read synchronously through FileSystemSyncAccessHandle, but
 * opening one is async, so `openOpfsCache` opens every cached file up front.
 * New keys are kept in memory and written out by `flush()` once compile has
 * finished, before proving starts.
 */
import type { Cache } from "o1js";

export type OpfsCache = { cache: Cache; flush: () => Promise<number>; close: () => void; files: number };

export async function openOpfsCache(dirName = "o1js-cache"): Promise<OpfsCache> {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(dirName, { create: true });
  const handles = new Map<string, FileSystemSyncAccessHandle>();
  // @ts-ignore entries() is async-iterable in browsers that have OPFS
  for await (const [name, h] of dir.entries()) {
    if (h.kind === "file") handles.set(name, await (h as FileSystemFileHandle).createSyncAccessHandle());
  }
  const pending = new Map<string, Uint8Array>();

  const readFile = (name: string): Uint8Array | undefined => {
    const fresh = pending.get(name);
    if (fresh) return fresh;
    const h = handles.get(name);
    if (!h) return undefined;
    const buf = new Uint8Array(h.getSize());
    h.read(buf, { at: 0 });
    return buf;
  };

  const cache: Cache = {
    canWrite: true,
    read({ persistentId, uniqueId }) {
      const header = readFile(`${persistentId}.header`);
      if (!header || new TextDecoder().decode(header) !== uniqueId) return undefined;
      return readFile(persistentId);
    },
    write({ persistentId, uniqueId }, data) {
      pending.set(`${persistentId}.header`, new TextEncoder().encode(uniqueId));
      pending.set(persistentId, data);
    },
  };

  return {
    cache,
    files: handles.size,
    async flush() {
      let n = 0;
      for (const [name, data] of pending) {
        handles.get(name)?.close();
        handles.delete(name);
        const fh = await dir.getFileHandle(name, { create: true });
        const h = await fh.createSyncAccessHandle();
        h.truncate(0);
        h.write(data, { at: 0 });
        h.flush();
        handles.set(name, h);
        n++;
      }
      pending.clear();
      return n;
    },
    close() {
      for (const h of handles.values()) h.close();
      handles.clear();
    },
  };
}
