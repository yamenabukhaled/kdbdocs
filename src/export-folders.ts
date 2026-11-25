// "Save as folders": copy each collection's original files into a folder the
// person picks (Chrome's File System Access API). Only creates; never moves,
// renames or deletes anything, and never overwrites an existing file.
import { readOriginal } from "./originals";
import type { Library } from "./workspace";

type DirectoryHandle = FileSystemDirectoryHandle;

export function folderSavingSupported(): boolean {
  return (
    typeof (window as unknown as { showDirectoryPicker?: unknown })
      .showDirectoryPicker === "function"
  );
}

/** A name Windows, macOS and Linux all accept. */
export function safeName(name: string, fallback = "Collection"): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
    .replace(/[. ]+$/, "")
    .trim()
    .slice(0, 120);
  return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(cleaned) || !cleaned
    ? fallback
    : cleaned;
}

/** "a.txt" → "a (2).txt" → "a (3).txt", first one not already present. */
export async function freeName(
  dir: DirectoryHandle,
  name: string,
): Promise<string> {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 1; n < 1000; n++) {
    const candidate = n === 1 ? name : `${stem} (${n})${ext}`;
    try {
      await dir.getFileHandle(candidate);
    } catch {
      return candidate;
    }
  }
  throw new Error(`Too many files named ${name}.`);
}

export type FolderSaveResult = {
  saved: number;
  folders: number;
  missing: string[];
  failed: string[];
  unfiled: number;
};

export async function saveCollectionsAsFolders(
  library: Library,
  target: DirectoryHandle,
  progress: (done: number, total: number) => void = () => undefined,
): Promise<FolderSaveResult> {
  const result: FolderSaveResult = {
    saved: 0,
    folders: 0,
    missing: [],
    failed: [],
    unfiled: library.documents.filter((d) => !d.categoryId).length,
  };
  const filed = library.documents.filter((d) => d.categoryId);
  let done = 0;
  for (const category of library.categories) {
    const members = filed.filter((d) => d.categoryId === category.id);
    if (!members.length) continue;
    const dir = await target.getDirectoryHandle(safeName(category.name), {
      create: true,
    });
    result.folders++;
    for (const document of members) {
      progress(++done, filed.length);
      const original = await readOriginal(document.id);
      if (!original) {
        result.missing.push(document.name);
        continue;
      }
      try {
        const name = await freeName(dir, safeName(document.name, "file"));
        const handle = await dir.getFileHandle(name, { create: true });
        const writable = await handle.createWritable();
        await writable.write(original);
        await writable.close();
        result.saved++;
      } catch {
        result.failed.push(document.name);
      }
    }
  }
  return result;
}
