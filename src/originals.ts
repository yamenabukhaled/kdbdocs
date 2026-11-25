// Private copies of original files, kept in this browser's Origin Private File
// System (OPFS). Nothing here is uploaded. Files are stored under their
// document id; the display name lives in the library metadata.

const DIR = "originals";

async function folder(create = true) {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(DIR, { create });
}

export function originalsSupported(): boolean {
  return typeof navigator.storage?.getDirectory === "function";
}

export async function saveOriginal(id: string, file: Blob): Promise<void> {
  const dir = await folder();
  const handle = await dir.getFileHandle(id, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(file);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => undefined);
    await dir.removeEntry(id).catch(() => undefined);
    throw error;
  }
}

export async function readOriginal(id: string): Promise<File | undefined> {
  try {
    const dir = await folder(false);
    return await (await dir.getFileHandle(id)).getFile();
  } catch {
    return undefined;
  }
}

/** Stored originals: document id → size in bytes. */
export async function listOriginals(): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  try {
    const dir = await folder(false);
    for await (const [name, handle] of (
      dir as unknown as {
        entries(): AsyncIterable<[string, FileSystemHandle]>;
      }
    ).entries())
      if (handle.kind === "file")
        sizes.set(
          name,
          (await (handle as FileSystemFileHandle).getFile()).size,
        );
  } catch {
    // No folder yet, or storage unavailable: nothing stored.
  }
  return sizes;
}

/**
 * Delete copies no longer referenced by the library or by the one-step Undo
 * snapshot, so Undo after a removal still has the original.
 */
export async function pruneOriginals(keep: Set<string>): Promise<number> {
  let removed = 0;
  try {
    const dir = await folder(false);
    for (const id of (await listOriginals()).keys())
      if (!keep.has(id)) {
        await dir.removeEntry(id);
        removed++;
      }
  } catch {
    // Nothing stored.
  }
  return removed;
}

const TEXT_TYPES =
  /\.(txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|css|js|jsx|mjs|cjs|ts|tsx|py|r|rmd|java|c|h|cpp|hpp|cs|go|rs|sh|ps1|sql|toml|ini|cfg|log)$/i;

/** What the browser can show itself. Word/PowerPoint can only be downloaded. */
export function viewType(name: string): string | null {
  if (/\.pdf$/i.test(name)) return "application/pdf";
  if (TEXT_TYPES.test(name)) return "text/plain;charset=utf-8";
  return null;
}
