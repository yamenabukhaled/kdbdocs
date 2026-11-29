import {
  collectionDescriptionPrompt,
  validateCollectionDescription,
} from "./folders-view";
import template from "./workspace.html?raw";
import { parseFile, MAX_BATCH_BYTES } from "./parser";
import {
  readImportStatus,
  writeImportStatus,
  clearImportStatus,
  type ImportStatus,
} from "./import-status";
import { FILE_ACCEPT, matchesFileType, fileKind } from "./file-types";
import {
  scanFolderEntries,
  scanPickedFolder,
  planFolder,
  folderBatches,
  resolveDroppedEntries,
  type FolderHandle,
  type FolderEntry,
  type FolderScan,
  type FolderItem,
} from "./folder-import";
import {
  categoryName,
  isLocalOnly,
  type Library,
  type Body,
  type DocumentMeta,
  type Category,
  type AnalysisJob,
} from "./workspace";
import {
  emptyLibrary,
  readLibrary,
  readBody,
  writeLibrary,
  undoLibrary,
  documentParts,
  fullWorkspace,
  undoDocumentIds,
} from "./storage";
import { restorePlan } from "./backup";
import { exportArchive, importArchive, type Archive } from "./archive";
import { reviewEvent } from "./analysis";
import { askExcerpt, askPrompt, validateAnswer } from "./ask";
import {
  folderSavingSupported,
  saveCollectionsAsFolders,
} from "./export-folders";
import {
  listOriginals,
  originalsSupported,
  pruneOriginals,
  readOriginal,
  saveOriginal,
  viewType,
} from "./originals";
import { comingUp, displayName, finishSentence } from "./plan";
import { isTable, tablePage } from "./csv-view";
import { findCandidates, findPrompt, validateFind } from "./find";
import { initializeLocal, inferLocal } from "./firebase";
import { ContentSearch, type SearchHit } from "./search";
import { createOrganizer } from "./organize-ui";

export function mountWorkspace(root: HTMLElement) {
  root.innerHTML = template;
  const el = <T extends HTMLElement = HTMLElement>(id: string) =>
    root.querySelector<T>(`#${id}`)!;
  el<HTMLInputElement>("library-files").accept = FILE_ACCEPT;
  const element = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    text?: string,
  ) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = (
    text: string,
    action: () => void,
    className = "secondary",
  ) => {
    const node = element("button", text);
    node.type = "button";
    node.className = className;
    node.onclick = action;
    return node;
  };
  const modal = (id: string) => el<HTMLDialogElement>(id);
  let library = emptyLibrary();
  let ready = false;
  let writing = false;
  let importing = false;
  let importSessionActive = false;
  let importStatus = readImportStatus();
  let importStopped = false;
  let folderController: AbortController | null = null;
  let folderScanning = false;
  let folderItems: FolderItem[] = [];
  const folderSelected = new Set<FolderItem>();
  let running = false;
  let pause = false;
  let stop = false;
  let selected: string | null = null;
  let selectedBody: Body | undefined;
  let selectionEpoch = 0;
  let editId: string | null = null;
  let collectionsPage = false;
  const collectionDescriptions = new Map<
    string,
    { signature: string; text: string }
  >();
  const recentKey = "kdbdocs-recent-collections-v1";
  let recentCollections: string[] = [];
  try {
    const value = JSON.parse(localStorage.getItem(recentKey) ?? "[]");
    if (Array.isArray(value))
      recentCollections = value
        .filter((id): id is string => typeof id === "string")
        .slice(0, 20);
  } catch {}
  function useCollection(id: string) {
    recentCollections = [
      id,
      ...recentCollections.filter((value) => value !== id),
    ].slice(0, 20);
    try {
      localStorage.setItem(recentKey, JSON.stringify(recentCollections));
    } catch {}
  }
  // Documents whose original file is kept in this browser (OPFS).
  let originalIds = new Set<string>();
  let originalBytes = 0;
  async function refreshOriginals() {
    const sizes = await listOriginals();
    originalIds = new Set(sizes.keys());
    originalBytes = [...sizes.values()].reduce((a, b) => a + b, 0);
  }
  async function originalBlob(document: DocumentMeta) {
    const file = await readOriginal(document.id);
    if (!file) {
      say(
        "The original isn't kept for this file. Upload it again to open it here.",
        true,
      );
      return undefined;
    }
    return file;
  }
  async function openOriginal(document: DocumentMeta) {
    const type = viewType(document.name);
    const file = await originalBlob(document);
    if (!file || !type) return;
    // CSV/TSV open as a readable table rather than raw comma-separated text.
    const url = URL.createObjectURL(
      isTable(document.name)
        ? new Blob([tablePage(document.name, await file.text())], {
            type: "text/html;charset=utf-8",
          })
        : new Blob([file], { type }),
    );
    window.open(url, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  async function downloadOriginal(document: DocumentMeta) {
    const file = await originalBlob(document);
    if (!file) return;
    const url = URL.createObjectURL(file);
    const link = window.document.createElement("a");
    link.href = url;
    link.download = document.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  function fileActions(document: DocumentMeta) {
    const row = element("div");
    row.className = "file-actions";
    if (originalIds.has(document.id)) {
      if (viewType(document.name))
        row.append(
          button("Open", () => void openOriginal(document), "primary"),
        );
      row.append(button("Download", () => void downloadOriginal(document)));
      if (!viewType(document.name)) {
        const note = element(
          "span",
          "Word and PowerPoint files open after you download them.",
        );
        note.className = "note";
        row.append(note);
      }
    } else {
      const note = element(
        "span",
        "Original not kept (uploaded before KDBDocs stored copies). Upload it again to open it here.",
      );
      note.className = "note";
      row.append(note);
    }
    return row;
  }
  // Where an open collection was opened from (for its back button).
  let backTo: "collections" | "home" | null = null;
  // Pin a filed document to the top of its collection.
  function pinButton(document: DocumentMeta) {
    const collection =
      library.categories.find((c) => c.id === document.categoryId)?.name ??
      "its collection";
    const pinned = !!document.pinned;
    const pin = element("button");
    pin.type = "button";
    pin.className = `pin-button${pinned ? " pinned" : ""}`;
    pin.dataset.pin = document.id;
    pin.setAttribute("aria-pressed", String(pinned));
    pin.setAttribute(
      "aria-label",
      `${pinned ? "Unpin" : "Pin"} ${shownName(document)} ${pinned ? "from" : "to"} the top of ${collection}`,
    );
    pin.title = pinned ? "Unpin" : `Pin to the top of ${collection}`;
    pin.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 3l6 6-3 1-4 4 1 4-2 2-4-4-5 5v-1l4-5-4-4 2-2 4 1 4-4z"/></svg>';
    pin.onclick = async () => {
      // Pinning reorders the list; keep the page where it is and the focus on
      // this pin, and ring the card so it is easy to spot in its new place.
      const scrollY = window.scrollY;
      justMoved.add(document.id);
      await mutate(
        (current) => ({
          ...current,
          documents: current.documents.map((d) =>
            d.id === document.id ? { ...d, pinned: !pinned } : d,
          ),
        }),
        "",
      );
      window.scrollTo({ top: scrollY });
      root
        .querySelector<HTMLElement>(`[data-pin="${CSS.escape(document.id)}"]`)
        ?.focus({ preventScroll: true });
    };
    return pin;
  }
  // Files the person just moved themselves get a brief highlight on their card.
  const justMoved = new Set<string>();
  // "Ask about this file" state for the open file (on-device only).
  let ask: {
    docId: string;
    question: string;
    answer?: string;
    found?: boolean;
    partial?: boolean;
    error?: string;
    controller?: AbortController;
  } | null = null;
  // Typed-but-not-sent question survives re-renders of the file view.
  let askDraft = { docId: "", text: "" };
  let askHadFocus = false;
  function askBox(document: DocumentMeta) {
    const box = element("section");
    box.className = "ask-box";
    box.append(element("h3", "Ask about this file"));
    const current = ask?.docId === document.id ? ask : null;
    const form = element("form");
    const input = element("input");
    input.type = "text";
    input.maxLength = 300;
    input.placeholder = "e.g. When is this due?";
    input.setAttribute("aria-label", `Question about ${document.name}`);
    input.value =
      current?.question ??
      (askDraft.docId === document.id ? askDraft.text : "");
    input.oninput = () => {
      askDraft = { docId: document.id, text: input.value };
    };
    const send = element("button", "Ask");
    send.type = "submit";
    send.disabled = !!current?.controller || !document.characters;
    form.append(input, send);
    if (current?.controller) {
      const stop = button(
        "Stop",
        () => {
          current.controller?.abort();
        },
        "quiet-button",
      );
      form.append(stop);
    }
    form.onsubmit = (event) => {
      event.preventDefault();
      void askFile(document, input.value.trim());
    };
    box.append(form);
    const status = element("div");
    status.className = "ask-answer";
    status.setAttribute("aria-live", "polite");
    if (current?.controller)
      status.append(element("p", "Reading the file on this device…"));
    else if (current?.error) {
      const error = element("p", current.error);
      error.className = "inline-error";
      status.append(error);
    } else if (current?.answer) {
      status.append(element("p", current.answer));
      const note = element(
        "p",
        `Answered on this device; nothing was sent.${current.partial ? " This file is long, so only the most relevant parts were read." : ""}${current.found === false ? " The answer isn't in the file." : ""}`,
      );
      note.className = "note";
      status.append(note);
    }
    box.append(status);
    if (askHadFocus) queueMicrotask(() => input.focus({ preventScroll: true }));
    return box;
  }
  async function askFile(document: DocumentMeta, question: string) {
    if (!question) return;
    if (running) {
      say("Wait until sorting finishes, then ask again.", true);
      return;
    }
    const body =
      (selected === document.id ? selectedBody : undefined) ??
      (await readBody(document.id));
    if (!body?.text.trim()) {
      say("This file has no readable text to ask about.", true);
      return;
    }
    ask?.controller?.abort();
    const controller = new AbortController();
    ask = { docId: document.id, question, controller };
    renderDetail();
    const timer = setTimeout(() => controller.abort(), 90_000);
    try {
      const { excerpt, partial } = askExcerpt(body.text, question);
      await initializeLocal(() => undefined, controller.signal, "ask");
      const response = await inferLocal(
        askPrompt(document.name, question, excerpt, partial),
        controller.signal,
        "ask",
      );
      const result = validateAnswer(response.text, response.source);
      if (ask?.controller === controller)
        ask = { docId: document.id, question, ...result, partial };
    } catch (error) {
      if (ask?.controller === controller)
        ask = {
          docId: document.id,
          question,
          error: controller.signal.aborted
            ? "Stopped. Nothing was sent."
            : `Couldn't answer on this device: ${error instanceof Error ? error.message : "unknown error"}. Nothing was sent to the cloud.`,
        };
    } finally {
      clearTimeout(timer);
      if (selected === document.id) {
        renderDetail();
        el("document-detail")
          .querySelector<HTMLInputElement>(".ask-box input")
          ?.focus({ preventScroll: true });
      }
    }
  }
  const shownName = (document: DocumentMeta) =>
    displayName(document, library.showFileNames);
  function fileNameLine(text: string) {
    const line = element("small", text);
    line.className = "original-name";
    return line;
  }
  // Topic chosen from a chip; filters the document list.
  let topicFilter: string | null = null;
  const sameTopic = (a: string, b: string) =>
    a.trim().toLowerCase() === b.trim().toLowerCase();
  function topicChips(topics: string[], limit = 5) {
    const wrap = element("div");
    wrap.className = "topic-chips";
    for (const topic of topics.slice(0, limit)) {
      const chip = button(topic, () => filterByTopic(topic), "topic-chip");
      chip.setAttribute("aria-label", `Show files about ${topic}`);
      wrap.append(chip);
    }
    return wrap;
  }
  function filterByTopic(topic: string) {
    void selectDocument(null);
    collectionsPage = false;
    homeView = false;
    reviewOnly = false;
    topicFilter = topic;
    el<HTMLSelectElement>("collection-filter").value = "all";
    el<HTMLInputElement>("document-search").value = "";
    page = 0;
    renderCategories();
    renderDocuments();
    el("view-title").focus();
  }
  let homeView = true;
  let navigationAnimation: Animation | undefined;
  let navigationEpoch = 0;
  let page = 0;
  let reviewOnly = false;
  let restore: Archive | null = null;
  let controller: AbortController | null = null;
  let tail: Promise<unknown> = Promise.resolve();
  const searchIndex = new ContentSearch();
  let searchHits = new Map<string, SearchHit>();
  let searchEpoch = 0;
  let searchTimer: ReturnType<typeof setTimeout>;
  let expansion: string[] = [];
  let searchController: AbortController | null = null;
  const organizer = createOrganizer({
    el,
    library: () => library,
    readStored: () => readLibrary(),
    mutate: (transform, message, bodies, remember) =>
      mutate(transform, message, bodies, remember),
    readBody,
    say: (message, error) => say(message, error),
    offerUndo: () => offerUndo(),
    begin: () => {
      if (running || writing || !ready) return null;
      running = true;
      stop = false;
      pause = false;
      controller = new AbortController();
      protectControls();
      return controller;
    },
    end: () => {
      running = false;
      controller = null;
      render();
    },
    stopped: () => stop,
    useCollection: (id) => {
      useCollection(id);
      renderCategories();
    },
    refresh: () => protectControls(),
    markMoved: (ids) => ids.forEach((id) => justMoved.add(id)),
  });
  // One quiet status line: routine messages fade after a few seconds; errors stay.
  let sayTimer: ReturnType<typeof setTimeout> | undefined;
  // quiet: record the status for assistive tech/tests without showing a banner.
  function say(message: string, error = false, quiet = false) {
    const line = el("workspace-message");
    line.textContent = message;
    line.classList.toggle("error", error);
    line.hidden = !message || quiet;
    clearTimeout(sayTimer);
    if (message && !error)
      sayTimer = setTimeout(() => (line.hidden = true), 6000);
  }
  function renderImportReport() {
    const report = el("import-report");
    // Only show the import box while importing or when something went wrong.
    const finishedCleanly =
      importStatus?.phase === "complete" &&
      !/error/i.test(importStatus.message);
    report.hidden = !importStatus || (finishedCleanly && !importSessionActive);
    if (!importStatus) return;
    const unfinished = ["reading", "saving", "analyzing"].includes(
      importStatus.phase,
    );
    const saved = unfinished
      ? library.documents.filter((d) => d.importId === importStatus!.id).length
      : importStatus.saved;
    const interrupted = unfinished && !importSessionActive;
    const explanation = interrupted
      ? importStatus.phase === "analyzing"
        ? "Files were saved, but sorting didn't finish. Use Sort unfiled to continue."
        : "This import did not finish before the page was closed or refreshed. Reselect the folder; already-saved paths start unchecked."
      : importStatus.message;
    el("import-report-text").textContent =
      `${interrupted ? "Import interrupted" : "Last import"} · ${saved} of ${importStatus.planned} files saved. ${explanation}`;
    const progress = el<HTMLProgressElement>("import-report-progress");
    progress.max = importStatus.planned;
    progress.value = saved;
    report.classList.toggle(
      "error",
      interrupted || importStatus.phase === "error",
    );
    el<HTMLButtonElement>("dismiss-import-report").disabled =
      importSessionActive;
  }
  function recordImport(phase: ImportStatus["phase"], message: string) {
    if (!importStatus) return;
    importStatus = {
      ...importStatus,
      phase,
      message: message.slice(0, 600),
      saved: library.documents.filter((d) => d.importId === importStatus!.id)
        .length,
    };
    writeImportStatus(importStatus);
    renderImportReport();
  }
  function protectControls() {
    document.body.classList.toggle("analysis-running", running);
    root
      .querySelectorAll<
        | HTMLButtonElement
        | HTMLInputElement
        | HTMLSelectElement
        | HTMLTextAreaElement
      >("button,input,select,textarea")
      .forEach((control) => {
        control.disabled = !ready || writing || importing;
      });
    el<HTMLButtonElement>("clear-imports").disabled ||=
      !library.documents.length;
    for (const id of [
      "library-files",
      "library-folder",
      "choose-folder",
      "confirm-restore",
      "undo-workspace",
      "clear-imports",
    ])
      el<HTMLButtonElement>(id).disabled ||=
        running ||
        importing ||
        importSessionActive ||
        !!searchController ||
        !!folderController;
    el<HTMLButtonElement>("choose-documents").disabled ||=
      running ||
      importing ||
      importSessionActive ||
      !!searchController ||
      !!folderController;
    el("stop-import").hidden = !importing;
    el<HTMLButtonElement>("stop-import").disabled = !ready || writing;
    for (const checkbox of root.querySelectorAll<HTMLInputElement>(
      "[data-folder-blocked]",
    ))
      checkbox.disabled = true;
    el<HTMLButtonElement>("confirm-folder").disabled ||=
      folderScanning ||
      !folderSelected.size ||
      folderSelected.size + library.documents.length > 500;
    for (const id of ["folder-select-all", "folder-select-none"])
      el<HTMLButtonElement>(id).disabled ||= folderScanning;
    el<HTMLButtonElement>("dismiss-import-report").disabled ||=
      importSessionActive;
    el<HTMLButtonElement>("find-it").disabled ||=
      running || importing || !!searchController;
    el<HTMLInputElement>("category-private").disabled ||=
      !!library.categories.find((c) => c.id === editId)?.proposalSource;
    root
      .querySelectorAll<HTMLButtonElement>("[data-collection-summary]")
      .forEach((button) => {
        button.disabled ||= running || importSessionActive;
      });
    el("cancel-analysis").hidden = !running;
    organizer.protect(running || importing || importSessionActive);
    el<HTMLButtonElement>("prev-page").disabled ||= page === 0;
    el<HTMLButtonElement>("next-page").disabled ||=
      (page + 1) * 25 >= visibleDocuments().length;
    root
      .querySelectorAll<HTMLButtonElement>("[data-needs-text]")
      .forEach(
        (button) =>
          (button.disabled ||=
            running ||
            button.dataset.needsText === "no" ||
            !library.categories.length),
      );
  }
  // Undo is offered only right after a sort, an import, a removal or a
  // clear, in the view where it happened. Moving elsewhere or making any other
  // undoable change takes the offer away.
  let undoOffer = "";
  const viewKey = () =>
    `${homeView}|${collectionsPage}|${el<HTMLSelectElement>("collection-filter").value}|${topicFilter ?? ""}`;
  function offerUndo() {
    undoOffer = viewKey();
    renderUndo();
  }
  function renderUndo() {
    if (undoOffer && undoOffer !== viewKey()) undoOffer = "";
    el("undo-workspace").hidden = !undoOffer;
  }
  async function mutate(
    transform: (current: Library) => Library,
    message: string,
    bodies: Body[] = [],
    remember = true,
    offer = false,
  ): Promise<boolean> {
    const task = tail.then(async () => {
      if (!ready) return false;
      writing = true;
      protectControls();
      try {
        library = await writeLibrary(
          library,
          transform(library),
          bodies,
          remember,
        );
        if (offer) undoOffer = viewKey();
        else if (remember) undoOffer = "";
        render();
        if (message) say(message);
        return true;
      } catch (error) {
        say(error instanceof Error ? error.message : "Save failed.", true);
        return false;
      } finally {
        writing = false;
        protectControls();
      }
    });
    tail = task.catch(() => undefined);
    return task;
  }
  function invalidate(current: Library): Library {
    return {
      ...current,
      documents: current.documents.map((document) =>
        document.suggestion
          ? {
              ...document,
              suggestion: undefined,
              analysisState:
                document.analysisState === "review"
                  ? "pending"
                  : document.analysisState,
            }
          : document,
      ),
    };
  }
  function reviewContextChanged(current: Library): Library {
    return {
      ...current,
      documents: current.documents.map((d) =>
        d.suggestion
          ? { ...d, suggestion: { ...d.suggestion, outdated: true } }
          : d,
      ),
    };
  }
  async function selectDocument(id: string | null, updateHash = true) {
    selected = id;
    selectedBody = undefined;
    const epoch = ++selectionEpoch;
    if (updateHash) {
      if (id) location.hash = `doc=${encodeURIComponent(id)}`;
      else history.replaceState(null, "", location.pathname + location.search);
    }
    renderDocuments();
    renderDetail();
    if (id)
      try {
        const body = await readBody(id);
        if (epoch === selectionEpoch && selected === id) {
          selectedBody = body;
          renderDetail();
          protectControls();
        }
      } catch {
        say("Saved text could not be loaded. Reload to retry.", true);
      }
  }
  function updateDocument(id: string, patch: Partial<DocumentMeta>) {
    return mutate((current) => {
      const next = invalidate(current);
      return {
        ...next,
        documents: next.documents.map((document) =>
          document.id === id ? { ...document, ...patch } : document,
        ),
      };
    }, "Document preferences saved locally. No cloud request authorized.");
  }
  function collectionDescriptionControl(category: Category) {
    const documents = library.documents.filter(
      (d) =>
        d.categoryId === category.id ||
        (!d.categoryId && d.suggestion?.categoryId === category.id),
    );
    const group = {
      documents,
      signature: documents
        .map((d) => d.id + ":" + d.contentHash)
        .sort()
        .join("|"),
    };
    const key = category.id;
    const describe = button(
      "Describe locally",
      async () => {
        if (running || importing || writing || importSessionActive) return;
        const abort = new AbortController();
        controller = abort;
        running = true;
        const revision = library.revision;
        const timer = setTimeout(() => abort.abort(), 90_000);
        protectControls();
        try {
          const excerpts: string[] = [];
          for (const document of group.documents
            .filter((d) => d.characters > 0)
            .slice(0, 2)) {
            const body = await readBody(document.id);
            if (body?.text) excerpts.push(body.text.slice(0, 650));
          }
          const text = excerpts.join("\n\n");
          const prompt = collectionDescriptionPrompt(text);
          await initializeLocal(
            (message) => say(message),
            abort.signal,
            "collection",
          );
          const response = await inferLocal(prompt, abort.signal, "collection");
          if (abort.signal.aborted || library.revision !== revision)
            throw new Error(
              "Collection changed or request cancelled. Retry when ready.",
            );
          if (collectionDescriptions.size >= 100)
            collectionDescriptions.delete(
              collectionDescriptions.keys().next().value!,
            );
          collectionDescriptions.set(key, {
            signature: group.signature,
            text: validateCollectionDescription(
              response.text,
              response.source,
              text,
            ),
          });
          say(
            "Collection description generated locally. Based on sampled text.",
          );
        } catch (error) {
          say(
            `Collection description unavailable. ${error instanceof Error ? error.message : "Retry when ready."}`,
            true,
          );
        } finally {
          clearTimeout(timer);
          abort.abort();
          if (controller === abort) controller = null;
          running = false;
          renderCategories();
          protectControls();
        }
      },
      "quiet-button",
    );
    describe.dataset.collectionSummary = "true";
    return describe;
  }
  function renderCategories() {
    const list = el("category-list");
    list.replaceChildren();
    if (!library.categories.length)
      list.append(
        element("p", "Drop files to discover collections, or add your own."),
      );
    const ordered = [...library.categories].sort((a, b) => {
      const ai = recentCollections.indexOf(a.id);
      const bi = recentCollections.indexOf(b.id);
      return (ai < 0 ? 100 : ai) - (bi < 0 ? 100 : bi);
    });
    list.classList.toggle("collections-grid", collectionsPage);
    for (const category of collectionsPage
      ? library.categories
      : ordered.slice(0, 5)) {
      const row = element("div");
      row.className = "category-nav-row";
      const card = element("button");
      card.className = "collection-card";
      card.dataset.tone = toneOf(category.id);
      card.setAttribute(
        "aria-label",
        `Open collection ${category.name}${category.proposed ? " (proposed)" : ""}`,
      );
      const label = element("span", category.name);
      label.className = "collection-label";
      const members = library.documents.filter(
        (d) =>
          d.categoryId === category.id ||
          (!d.categoryId && d.suggestion?.categoryId === category.id),
      );
      card.append(
        label,
        element(
          "small",
          `${members.length} ${members.length === 1 ? "file" : "files"}${category.proposed ? " · proposed" : ""}`,
        ),
      );
      const signature = members
        .map((d) => d.id + ":" + d.contentHash)
        .sort()
        .join("|");
      const summary = collectionDescriptions.get(category.id);
      // A description written on demand (✧) wins; otherwise show the one from
      // sorting or the one the person wrote.
      const describedText =
        summary?.signature === signature ? summary.text : category.description;
      if (describedText) {
        const text = element("span", describedText);
        text.className = "collection-description";
        card.append(text);
      }
      card.onclick = async (event) => {
        const epoch = ++navigationEpoch;
        navigationAnimation?.cancel();
        if (epoch !== navigationEpoch) return;
        useCollection(category.id);
        // Remember where the collection was opened from, for the back button.
        backTo = collectionsPage ? "collections" : "home";
        collectionsPage = false;
        homeView = false;
        el<HTMLSelectElement>("view-mode").value = "grid";
        reviewOnly = false;
        topicFilter = null;
        el<HTMLSelectElement>("collection-filter").value = category.id;
        el<HTMLInputElement>("document-search").value = "";
        searchEpoch++;
        clearTimeout(searchTimer);
        searchController?.abort();
        searchHits.clear();
        expansion = [];
        for (const id of ["type-filter"])
          el<HTMLSelectElement>(id).value = "all";
        page = 0;
        await selectDocument(null);
        renderCategories();
        renderDocuments();
        protectControls();
        el("view-title").focus({ preventScroll: true });
      };
      row.append(
        card,
        button(
          "Edit",
          () => editCategory(category),
          "quiet-button collection-edit",
        ),
      );
      const descriptionButton = collectionDescriptionControl(category);
      descriptionButton.textContent = "✧";
      descriptionButton.classList.add("collection-describe");
      descriptionButton.setAttribute(
        "aria-label",
        `Describe collection ${category.name} locally`,
      );
      descriptionButton.title = "Generate collection description locally";
      row.append(descriptionButton);
      list.append(row);
    }
    for (const id of ["collection-filter"]) {
      const select = el<HTMLSelectElement>(id);
      const previous = select.value;
      select.replaceChildren();
      if (id === "collection-filter")
        select.append(
          new Option("All documents", "all"),
          new Option("Unfiled", "unassigned"),
        );
      library.categories.forEach((category) =>
        select.add(new Option(category.name, category.id)),
      );
      select.value = Array.from(select.options).some(
        (option) => option.value === previous,
      )
        ? previous
        : id === "collection-filter"
          ? "all"
          : (library.categories[0]?.id ?? "");
    }
  }
  async function runSearch(terms = expansion) {
    const epoch = ++searchEpoch;
    const query = el<HTMLInputElement>("document-search").value.trim();
    if (!query) {
      searchHits.clear();
      el("search-status").textContent = "";
      el("search-status").hidden = true;
      renderDocuments();
      return;
    }
    el("search-status").hidden = false;
    el("search-status").textContent = "Searching saved text locally…";
    const hits = new Map<string, SearchHit>();
    try {
      for (const document of library.documents) {
        if (epoch !== searchEpoch) return;
        if (!searchIndex.has(document)) {
          const body = await readBody(document.id);
          if (epoch !== searchEpoch) return;
          searchIndex.add(document, body?.text ?? "");
        }
        const hit = searchIndex.find(document, query, terms);
        if (hit) hits.set(document.id, hit);
      }
      if (epoch !== searchEpoch) return;
      searchHits = hits;
      const limited = library.documents.filter(
        (d) => d.coverage.truncated || d.status !== "ready",
      ).length;
      el("search-status").textContent =
        `${hits.size} matching documents · local extracted-text search.${terms.length ? ` Related terms proposed on device: ${terms.join(", ")}.` : ""}${limited ? ` ${limited} files have partial or unavailable extraction.` : ""}`;
      renderDocuments();
      protectControls();
    } catch {
      if (epoch === searchEpoch) {
        searchHits.clear();
        el("search-status").textContent =
          "Saved text could not be searched. Reload to retry; files are unchanged.";
        renderDocuments();
      }
    }
  }
  function visibleDocuments() {
    const query = el<HTMLInputElement>("document-search").value.trim();
    const category = el<HTMLSelectElement>("collection-filter").value;
    const type = el<HTMLSelectElement>("type-filter").value;
    const state: string = "all";
    const sort = el<HTMLSelectElement>("sort-order").value;
    return library.documents
      .filter(
        (d) =>
          !topicFilter ||
          !!d.summary?.topics.some((t) => sameTopic(t, topicFilter!)),
      )
      .filter(
        (document) =>
          (!query || searchHits.has(document.id)) &&
          matchesFileType(document.name, type) &&
          (state === "all" ||
            (state === "pending"
              ? !["confirmed", "review"].includes(
                  document.analysisState ?? "pending",
                )
              : state === "error"
                ? document.analysisState === "error" ||
                  document.status === "error"
                : document.analysisState === state)) &&
          (category === "all" ||
            (category === "unassigned"
              ? !document.categoryId
              : document.categoryId === category ||
                (!document.categoryId &&
                  document.suggestion?.categoryId === category))) &&
          (!reviewOnly || document.analysisState !== "confirmed"),
      )
      .sort((a, b) =>
        sort === "name"
          ? a.name.localeCompare(b.name)
          : query && sort === "relevance"
            ? (searchHits.get(b.id)?.score ?? 0) -
              (searchHits.get(a.id)?.score ?? 0)
            : b.importedAt.localeCompare(a.importedAt),
      )
      .sort((a, b) =>
        // Inside a collection, pinned files come first (sort is stable).
        category === "all" || category === "unassigned"
          ? 0
          : Number(!!b.pinned) - Number(!!a.pinned),
      );
  }
  // Each collection keeps one colour (by creation order) on its card and on
  // its files' cards, so colour means "this is where these files live".
  function toneOf(categoryId?: string | null) {
    const index = categoryId
      ? library.categories.findIndex((c) => c.id === categoryId)
      : -1;
    return index < 0 ? "" : String(index % 8);
  }
  // Home: upcoming dated items the device found (deadlines, bills, trips).
  function renderComingUp() {
    const section = el("coming-up");
    const upcoming =
      homeView && !collectionsPage && !topicFilter
        ? comingUp(library, new Date(), 500)
        : [];
    section.hidden = !upcoming.length;
    const range = el<HTMLSelectElement>("coming-up-range");
    const today = new Date();
    const iso = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    // Inclusive end date for the chosen range (dates are YYYY-MM-DD strings).
    const end =
      range.value === "week"
        ? iso(
            new Date(
              today.getFullYear(),
              today.getMonth(),
              today.getDate() + 6,
            ),
          )
        : range.value === "month"
          ? iso(new Date(today.getFullYear(), today.getMonth() + 1, 0))
          : range.value === "next-month"
            ? iso(new Date(today.getFullYear(), today.getMonth() + 2, 0))
            : "9999-12-31";
    const start =
      range.value === "next-month"
        ? iso(new Date(today.getFullYear(), today.getMonth() + 1, 1))
        : "";
    const items = upcoming.filter((i) => i.date >= start && i.date <= end);
    const list = el("coming-up-list");
    list.replaceChildren();
    list.hidden = !items.length;
    const empty = el("coming-up-empty");
    const later = upcoming.find((i) => i.date > end);
    empty.hidden = !!items.length;
    const nothing =
      {
        week: "Nothing in the next 7 days.",
        month: "Nothing else this month.",
        "next-month": "Nothing next month.",
      }[range.value] ?? "Nothing coming up.";
    empty.textContent = later
      ? `${nothing} Next up: ${later.what}, ${new Date(later.date + "T00:00").toLocaleDateString(undefined, { day: "numeric", month: "short" })}.`
      : nothing;
    const dayKey = (d: Date) => d.toDateString();
    const tomorrow = new Date(today);
    tomorrow.setDate(today.getDate() + 1);
    for (const item of items) {
      const [y, m, d] = item.date.split("-").map(Number);
      const when = new Date(y, m - 1, d);
      const label =
        dayKey(when) === dayKey(today)
          ? "Today"
          : dayKey(when) === dayKey(tomorrow)
            ? "Tomorrow"
            : when.toLocaleDateString(undefined, {
                weekday: "short",
                day: "numeric",
                month: "short",
                ...(y !== today.getFullYear() ? { year: "numeric" } : {}),
              });
      const li = element("li");
      const date = element("span", label);
      date.className = "coming-up-date";
      const open = button(
        item.what,
        () => {
          homeView = false;
          void selectDocument(item.documentId);
          renderDocuments();
        },
        "coming-up-what",
      );
      const itemDoc = library.documents.find((d) => d.id === item.documentId);
      const itemName = itemDoc ? shownName(itemDoc) : item.name;
      open.title = `Open ${itemName}`;
      const file = element("span", itemName);
      file.className = "coming-up-file";
      const dismiss = button(
        "×",
        () =>
          void mutate(
            (current) => ({
              ...current,
              dismissedDates: [
                ...(current.dismissedDates ?? []),
                item.key,
              ].slice(-500),
            }),
            "Removed from Coming up.",
          ),
        "quiet-button coming-up-dismiss",
      );
      dismiss.setAttribute("aria-label", `Dismiss ${item.what}`);
      li.append(date, open, file, dismiss);
      list.append(li);
    }
  }
  function renderDocuments() {
    renderComingUp();
    renderUndo();
    renderFind();
    document.body.classList.toggle("collections-page", collectionsPage);
    el("collections-filter").classList.toggle("active", collectionsPage);
    el("save-folders").hidden =
      !collectionsPage || !library.documents.some((d) => d.categoryId);
    const list = el("document-list");
    list.classList.toggle(
      "document-grid",
      el<HTMLSelectElement>("view-mode").value === "grid",
    );
    const focusedLabel = list.contains(document.activeElement)
      ? document.activeElement?.getAttribute("aria-label")
      : null;
    list.replaceChildren();
    const isHome =
      homeView &&
      !reviewOnly &&
      !topicFilter &&
      !el<HTMLInputElement>("document-search").value.trim() &&
      ["collection-filter", "type-filter"].every(
        (id) => el<HTMLSelectElement>(id).value === "all",
      );
    const documents = isHome
      ? [...library.documents]
          .sort((a, b) => b.importedAt.localeCompare(a.importedAt))
          .slice(0, 5)
      : visibleDocuments();
    document.body.classList.toggle("home-view", isHome);
    const homeTools = root.querySelector<HTMLElement>(".home-tools")!;
    homeTools.hidden = !isHome && !collectionsPage;
    // Questions and sorting progress sit under the Collections heading when it
    // is on screen, otherwise above the file list.
    const panel = el("organize-panel");
    const anchor = root.querySelector<HTMLElement>(
      homeTools.hidden
        ? ".documents-heading"
        : ".collection-shelf .nav-heading",
    )!;
    if (panel.previousElementSibling !== anchor) anchor.after(panel);
    el("open-upload-context").hidden = isHome || collectionsPage;
    el("library-pagination").hidden = isHome;
    el("home-filter").classList.toggle("active", isHome);
    const collection = library.categories.find(
      (c) => c.id === el<HTMLSelectElement>("collection-filter").value,
    );
    // Inside one collection: save just that collection as a folder.
    el("save-collection-folder").hidden =
      !collection ||
      isHome ||
      collectionsPage ||
      !library.documents.some((d) => d.categoryId === collection.id);
    const back = el("back-button");
    back.hidden = isHome || collectionsPage || !collection || !backTo;
    el("back-label").textContent =
      backTo === "collections" ? "All Collections" : "Home";
    back.setAttribute(
      "aria-label",
      `Back to ${backTo === "collections" ? "All Collections" : "Home"}`,
    );
    el("view-title").textContent = isHome
      ? "Recently added"
      : topicFilter
        ? `Files about ${topicFilter}`
        : (collection?.name ?? "All documents");
    const topicChip = el<HTMLButtonElement>("topic-filter-chip");
    topicChip.hidden = !topicFilter;
    topicChip.textContent = topicFilter ? `${topicFilter}  ×` : "";
    topicChip.setAttribute(
      "aria-label",
      topicFilter ? `Remove topic filter ${topicFilter}` : "",
    );
    el("results-count").textContent =
      `${documents.length} ${documents.length === 1 ? "document" : "documents"}`;
    el("reset-filters").hidden =
      !reviewOnly &&
      !topicFilter &&
      !el<HTMLInputElement>("document-search").value &&
      ["collection-filter", "type-filter"].every(
        (id) => el<HTMLSelectElement>(id).value === "all",
      );
    const pages = Math.max(1, Math.ceil(documents.length / 25));
    page = Math.min(page, pages - 1);
    el("document-count").textContent = String(library.documents.length);
    el("all-filter").classList.toggle(
      "active",
      !collectionsPage &&
        !isHome &&
        !reviewOnly &&
        el<HTMLSelectElement>("collection-filter").value === "all",
    );
    if (!documents.length) {
      const empty = element(
        "div",
        library.documents.length
          ? "No documents match this view."
          : "Drop in your documents. We’ll recommend collections you can review and change.",
      );
      empty.className = "empty";
      list.append(empty);
    }
    const highlight = new Set(justMoved);
    justMoved.clear();
    for (const document of documents.slice(page * 25, page * 25 + 25)) {
      const tile = element("div");
      tile.className = `document-row${selected === document.id ? " selected" : ""}${highlight.has(document.id) ? " just-moved" : ""}`;
      const tone = toneOf(document.categoryId);
      if (tone) tile.dataset.tone = tone;
      const row = element("button");
      row.type = "button";
      row.className = "document-open-button";
      row.setAttribute(
        "aria-label",
        // Spoken name starts with the visible title (WCAG label-in-name).
        shownName(document) !== document.name
          ? `Open ${shownName(document)} (${document.relativePath ?? document.name})`
          : `Open ${document.relativePath ?? document.name}`,
      );
      row.setAttribute("aria-pressed", String(selected === document.id));
      const category = library.categories.find(
        (category) => category.id === document.categoryId,
      );
      const state =
        fileKind(document.name) === "unsupported"
          ? "Unsupported file type · manual only"
          : document.analysisState === "confirmed"
            ? `Confirmed · ${category?.name ?? "Unfiled"}`
            : document.analysisState === "review"
              ? `Proposed · ${library.categories.find((c) => c.id === document.suggestion?.categoryId)?.name ?? "Needs your intent"}`
              : document.analysisState === "skipped"
                ? "Skipped · manual review"
                : document.analysisState === "error"
                  ? "Analysis pending · error"
                  : document.status === "ready"
                    ? "Not analyzed"
                    : document.status === "partial"
                      ? "Partial extraction"
                      : document.status === "error"
                        ? "Parsing failed"
                        : "Needs manual review";
      const preview = element(
        "div",
        searchHits.get(document.id)?.snippet ??
          document.preview ??
          (document.characters
            ? "Open to read saved text."
            : "No extracted text available."),
      );
      preview.className = "document-preview";
      preview.hidden = true;
      const fileType = element(
        "span",
        document.name.split(".").pop()?.toUpperCase() ?? "FILE",
      );
      fileType.className = "file-type";
      const status = element("span", state);
      status.className = "sr-only";
      // Only flag the exception: a file kept private on its own (or by its
      // collection). When the whole library is local-only, every card would say
      // it, so none do.
      const privateFile =
        !library.globalLocalOnly && isLocalOnly(library, document);
      const privacyTag = element("small", privateFile ? "Private" : "");
      privacyTag.className = "privacy-tag";
      privacyTag.hidden = !privateFile;
      privacyTag.title = "Stays on this device; never sent for cloud sorting";
      row.append(
        fileType,
        privacyTag,
        preview,
        element("strong", shownName(document)),
        ...(shownName(document) !== document.name
          ? [fileNameLine(document.name)]
          : []),
        status,
      );
      const descriptions: string[] = [];
      Array.from(row.children).forEach((child, index) => {
        if (child.tagName === "STRONG") return;
        child.id = `document-description-${document.id}-${index}`;
        child.setAttribute("aria-hidden", "true");
        descriptions.push(child.id);
      });
      row.setAttribute("aria-describedby", descriptions.join(" "));
      row.onclick = () => void selectDocument(document.id);
      const collectionPicker = element("select");
      collectionPicker.className = "card-collection-picker";
      collectionPicker.dataset.documentCollection = document.id;
      collectionPicker.setAttribute(
        "aria-label",
        `Collection for ${document.name}`,
      );
      collectionPicker.add(new Option("Unfiled", ""));
      library.categories.forEach((c) =>
        collectionPicker.add(
          new Option(`${c.name}${c.proposed ? " (proposed)" : ""}`, c.id),
        ),
      );
      collectionPicker.value = document.categoryId ?? "";
      if (!document.categoryId && document.suggestion?.categoryId) {
        const proposed = library.categories.find(
          (c) => c.id === document.suggestion?.categoryId,
        );
        if (proposed) {
          const option = new Option(
            `Suggested: ${proposed.name}`,
            "__suggested",
          );
          option.disabled = true;
          collectionPicker.add(option);
          collectionPicker.value = "__suggested";
        }
      }
      collectionPicker.onchange = async () => {
        await decide("change", collectionPicker.value || null, document.id);
        const target = Array.from(
          root.querySelectorAll<HTMLSelectElement>(
            "[data-document-collection]",
          ),
        ).find((control) => control.dataset.documentCollection === document.id);
        (target ?? el("view-title")).focus({ preventScroll: true });
      };
      tile.append(row);
      if (document.summary?.topics.length)
        tile.append(topicChips(document.summary.topics, 2));
      tile.append(collectionPicker);
      if (document.categoryId) tile.append(pinButton(document));
      list.append(tile);
    }
    if (focusedLabel)
      Array.from(list.querySelectorAll<HTMLButtonElement>("button"))
        .find((row) => row.getAttribute("aria-label") === focusedLabel)
        ?.focus({ preventScroll: true });
    el("page-label").textContent =
      `${documents.length} files · Page ${page + 1} of ${pages}`;
    // No pager when everything fits on one page.
    el("library-pagination").hidden ||= pages <= 1;
    document.body.classList.toggle(
      "has-documents",
      library.documents.length > 0,
    );
    // First run: a welcome screen instead of an empty library.
    document.body.classList.toggle(
      "library-empty",
      ready &&
        !library.documents.length &&
        !library.categories.length &&
        !importSessionActive,
    );
    document.body.classList.toggle("document-open", !!selected);
    root
      .querySelector(".app-layout")
      ?.classList.toggle("with-detail", !!selected);
  }
  function renderDetail() {
    askHadFocus = !!window.document.activeElement?.closest(".ask-box");
    const panel = el("document-detail");
    panel.replaceChildren();
    const document = library.documents.find(
      (document) => document.id === selected,
    );
    if (!document) {
      panel.append(
        element(
          "div",
          "Choose a document to inspect its text, privacy and suggestions.",
        ),
      );
      return;
    }
    const top = element("div");
    top.className = "detail-heading";
    top.append(
      element("h2", shownName(document)),
      button("Close", () => void selectDocument(null), "quiet-button"),
    );
    if (shownName(document) !== document.name)
      top.append(fileNameLine(`File: ${document.name}`));
    if (document.relativePath) {
      const path = element("p", `Folder: ${document.relativePath}`);
      path.className = "document-path";
      top.append(path);
    }
    const category = library.categories.find(
      (category) => category.id === document.categoryId,
    );
    const privacy = element("details");
    privacy.className = "privacy-detail";
    privacy.append(
      element(
        "summary",
        isLocalOnly(library, document)
          ? `Private: stays on this device${library.globalLocalOnly ? " (whole library)" : document.localOnly ? "" : " (its collection is private)"}`
          : "Can be sorted with cloud help (summary only)",
      ),
    );
    const privateLabel = element("label");
    privateLabel.className = "check-label";
    const privateInput = element("input");
    privateInput.type = "checkbox";
    privateInput.checked = document.localOnly;
    privateInput.setAttribute(
      "aria-label",
      `Keep ${document.name} on this device`,
    );
    privateInput.onchange = () =>
      void updateDocument(document.id, { localOnly: privateInput.checked });
    privateInput.classList.add("switch");
    privateLabel.append(privateInput, " Keep this file on this device");
    privacy.append(privateLabel);
    const assignment = element("label", "Collection");
    const select = element("select");
    select.setAttribute("aria-label", `Collection of ${document.name}`);
    select.add(new Option("Unfiled", ""));
    library.categories.forEach((category) =>
      select.add(new Option(category.name, category.id)),
    );
    select.value = document.categoryId ?? "";
    select.onchange = () => void decide("change", select.value || null);
    assignment.append(select);
    // What the on-device model wrote about this file (no new AI call).
    const result = element("section");
    result.className = "file-summary";
    result.append(element("h3", "Summary"));
    if (document.summary) {
      // Saved summaries from before this fix are tidied when shown.
      result.append(element("p", finishSentence(document.summary.text)));
      if (document.summary.topics.length)
        result.append(topicChips(document.summary.topics));
      const where = element(
        "p",
        "Written on this device when the file was sorted.",
      );
      where.className = "note";
      result.append(where);
    } else {
      const none = element(
        "p",
        "Not summarized yet. Sort unfiled files to read them on this device.",
      );
      none.className = "note";
      result.append(none);
    }
    if (document.analysisError) {
      const error = element("p", document.analysisError);
      error.className = "inline-error";
      result.append(error);
    }
    const coverage = element("details");
    coverage.append(
      element("summary", "Extracted text"),
      element("p", document.coverage.note),
      element(
        "p",
        `${document.characters.toLocaleString()} saved characters · ${(document.size / 1000).toFixed(1)} KB · ${document.parserVersion ?? "Legacy parser"}`,
      ),
    );
    if (document.characters > 20_000)
      coverage.append(
        element(
          "p",
          "Preview truncated to the first 20,000 saved characters, separately from analysis coverage.",
        ),
      );
    coverage.append(
      element(
        "pre",
        selectedBody
          ? selectedBody.text.slice(0, 20_000) ||
              "No extractable text. Review the original file."
          : "Loading saved text…",
      ),
    );
    const remove = button(
      "Remove from library",
      () =>
        void mutate(
          (current) => ({
            ...invalidate(current),
            documents: current.documents.filter(
              (item) => item.id !== document.id,
            ),
            jobs: current.jobs.filter((job) => job.documentId !== document.id),
            events: current.events.map((event) =>
              event.documentId === document.id
                ? { ...event, active: false }
                : event,
            ),
            rules: current.rules.map((rule) =>
              rule.sourceIds.includes(document.id)
                ? { ...rule, active: false }
                : rule,
            ),
          }),
          "Removed from the library. Your original file is untouched; Undo is available.",
          [],
          true,
          true,
        ),
      "danger-button",
    );
    panel.append(
      top,
      fileActions(document),
      result,
      askBox(document),
      assignment,
      privacy,
      coverage,
      remove,
    );
  }
  async function decide(
    action: "confirm" | "change" | "skip",
    categoryId: string | null,
    documentId: string | null = selected,
  ) {
    const document = library.documents.find((item) => item.id === documentId);
    if (!document) return;
    const body =
      (selected === document.id ? selectedBody : undefined) ??
      (await readBody(document.id));
    const quote = document.suggestion?.quote || body?.text.slice(0, 320) || "";
    if (action !== "skip") justMoved.add(document.id);
    const saved = await mutate(
      (current) => {
        if (
          !current.documents.some((d) => d.id === document.id) ||
          (categoryId && !current.categories.some((c) => c.id === categoryId))
        )
          throw new Error(
            "Document or collection changed. Retry your selection.",
          );
        const next = reviewContextChanged(current);
        return {
          ...next,
          categories: next.categories.map((c) =>
            c.id === categoryId && action !== "skip"
              ? { ...c, proposed: false }
              : c,
          ),
          documents: next.documents.map((item) =>
            item.id === document.id
              ? {
                  ...item,
                  categoryId: action === "skip" ? item.categoryId : categoryId,
                  suggestion: undefined,
                  analysisState:
                    action === "skip"
                      ? "skipped"
                      : categoryId
                        ? "confirmed"
                        : "pending",
                  analysisError: undefined,
                }
              : item,
          ),
          events: [
            ...current.events.map((event) =>
              event.documentId === document.id
                ? { ...event, active: false }
                : event,
            ),
            reviewEvent(current, document, action, categoryId, quote),
          ],
        };
      },
      action === "skip"
        ? "Skipped; no category label learned."
        : "Decision saved locally. Undo is available.",
    );
    if (saved && categoryId && action !== "skip") {
      useCollection(categoryId);
      renderCategories();
    }
    if (documentId === selected)
      el("document-detail").querySelector<HTMLSelectElement>("select")?.focus();
  }
  function render() {
    renderImportReport();
    searchIndex.prune(library.documents);
    if (el<HTMLInputElement>("document-search").value.trim()) void runSearch();
    renderCategories();
    renderDocuments();
    renderDetail();
    el<HTMLInputElement>("global-private").checked = library.globalLocalOnly;
    el<HTMLInputElement>("show-file-names").checked = !!library.showFileNames;
    el<HTMLInputElement>("cloud-sorting").checked =
      !!library.cloudSorting && !library.globalLocalOnly;
    organizer.render();
    protectControls();
  }
  function editCategory(category?: Category) {
    editId = category?.id ?? null;
    el<HTMLFormElement>("category-form").reset();
    el("category-error").textContent = category?.proposalSource
      ? "This collection definition was derived from local files and stays local after editing. Use a separate non-sensitive manual collection for cloud assistance."
      : "";
    el("category-form-title").textContent = category
      ? "Edit collection"
      : "New collection";
    el<HTMLInputElement>("category-name").value = category?.name ?? "";
    el<HTMLTextAreaElement>("category-description").value =
      category?.description ?? "";
    el<HTMLInputElement>("category-private").checked =
      category?.localOnly ?? false;
    modal("category-dialog").querySelector(".remove-category")?.remove();
    if (category)
      el("category-form").append(
        button(
          "Remove category",
          () => {
            modal("category-dialog").close();
            void mutate(
              (current) => ({
                ...invalidate(current),
                categories: current.categories.filter(
                  (item) => item.id !== category.id,
                ),
                documents: invalidate(current).documents.map((document) =>
                  document.categoryId === category.id
                    ? {
                        ...document,
                        categoryId: null,
                        localOnly: true,
                        analysisState: "pending",
                      }
                    : document,
                ),
                events: current.events.map((event) =>
                  event.categoryId === category.id
                    ? { ...event, active: false }
                    : event,
                ),
                rules: current.rules.filter(
                  (rule) => rule.categoryId !== category.id,
                ),
              }),
              "Collection removed. Its files are now unfiled; Undo is available.",
            );
          },
          "danger-button remove-category",
        ),
      );
    protectControls();
    modal("category-dialog").showModal();
  }
  el("new-category").onclick = () => editCategory();
  // Save copies of every collection, or just one (onlyId), as folders.
  async function saveAsFolders(onlyId?: string) {
    if (running || importing || writing) return;
    if (!folderSavingSupported()) {
      say(
        "This browser can't save folders. Use Chrome on a computer, or Download files one by one.",
        true,
      );
      return;
    }
    // Chrome refuses Desktop, Documents, Downloads and system folders themselves.
    say(
      "Pick or create a folder for the copies, e.g. a new folder inside Documents. Chrome won't let websites write directly into Desktop, Documents or Downloads.",
    );
    let target: FileSystemDirectoryHandle;
    try {
      target = await (
        window as unknown as {
          showDirectoryPicker(options: {
            mode: "readwrite";
            id?: string;
          }): Promise<FileSystemDirectoryHandle>;
        }
      ).showDirectoryPicker({ mode: "readwrite", id: "kdbdocs-export" });
    } catch {
      return; // Picker cancelled.
    }
    const button = el<HTMLButtonElement>(
      onlyId ? "save-collection-folder" : "save-folders",
    );
    button.disabled = true;
    try {
      const result = await saveCollectionsAsFolders(
        onlyId
          ? {
              ...library,
              categories: library.categories.filter((c) => c.id === onlyId),
              documents: library.documents.filter(
                (d) => d.categoryId === onlyId,
              ),
            }
          : library,
        target,
        (done, total) => say(`Saving copies ${done} of ${total}…`),
      );
      const problems = [
        result.missing.length
          ? `${result.missing.length} not saved because the original isn't kept (upload again first): ${result.missing.slice(0, 5).join(", ")}${result.missing.length > 5 ? "…" : ""}.`
          : "",
        result.failed.length
          ? `${result.failed.length} couldn't be written: ${result.failed.slice(0, 5).join(", ")}.`
          : "",
        result.unfiled
          ? `${result.unfiled} unfiled ${result.unfiled === 1 ? "file was" : "files were"} left out.`
          : "",
      ]
        .filter(Boolean)
        .join(" ");
      say(
        `Saved ${result.saved} ${result.saved === 1 ? "copy" : "copies"} into ${result.folders} ${result.folders === 1 ? "folder" : "folders"} in "${target.name}". Nothing was moved or deleted.${problems ? " " + problems : ""}`,
        !!(result.missing.length || result.failed.length),
      );
    } catch (error) {
      say(
        `Saving stopped: ${error instanceof Error ? error.message : "the folder couldn't be written"}. Files already saved stay there; nothing was deleted.`,
        true,
      );
    } finally {
      button.disabled = false;
      protectControls();
    }
  }
  el("save-folders").onclick = () => void saveAsFolders();
  el("save-collection-folder").onclick = () =>
    void saveAsFolders(el<HTMLSelectElement>("collection-filter").value);
  el<HTMLFormElement>("category-form").onsubmit = async (event) => {
    event.preventDefault();
    try {
      const name = categoryName(
        el<HTMLInputElement>("category-name").value,
        library.categories,
        editId ?? undefined,
      );
      if (!editId && library.categories.length >= 20)
        throw new Error("You can have up to 20 collections.");
      const original = library.categories.find((c) => c.id === editId);
      const category: Category = {
        id: editId ?? crypto.randomUUID(),
        name,
        description: el<HTMLTextAreaElement>(
          "category-description",
        ).value.trim(),
        examples: original?.examples ?? "",
        localOnly: original?.proposalSource
          ? true
          : el<HTMLInputElement>("category-private").checked,
        // Made or edited here by the person: sorting treats it as deliberate.
        byPerson: true,
        ...(original?.proposalSource
          ? {
              proposalSource: original.proposalSource,
              proposalQuote: original.proposalQuote,
            }
          : {}),
        version:
          (library.categories.find((item) => item.id === editId)?.version ??
            0) + 1,
      };
      if (
        await mutate(
          (current) => ({
            ...invalidate(current),
            categories: editId
              ? current.categories.map((item) =>
                  item.id === editId ? category : item,
                )
              : [...current.categories, category],
            rules: current.rules.map((rule) =>
              rule.categoryId === editId ? { ...rule, active: false } : rule,
            ),
          }),
          "Collection saved.",
        )
      ) {
        useCollection(category.id);
        renderCategories();
        modal("category-dialog").close();
      }
    } catch (error) {
      el("category-error").textContent =
        error instanceof Error ? error.message : "Save failed.";
    }
  };
  root
    .querySelectorAll<HTMLButtonElement>("[data-close]")
    .forEach(
      (button) => (button.onclick = () => modal(button.dataset.close!).close()),
    );
  el("open-settings").onclick = () => {
    modal("settings-dialog").showModal();
    void storageInfo();
  };
  el<HTMLInputElement>("global-private").onchange = (event) => {
    const on = (event.target as HTMLInputElement).checked;
    void mutate(
      (current) => ({ ...invalidate(current), globalLocalOnly: on }),
      on
        ? "Everything stays on this device. Nothing will be sent."
        : "Saved. Cloud sorting still needs your OK before anything is sent.",
    );
  };
  el<HTMLInputElement>("show-file-names").onchange = (event) => {
    const on = (event.target as HTMLInputElement).checked;
    void mutate(
      (current) => ({ ...current, showFileNames: on }),
      on ? "Showing original file names." : "Showing titles.",
    );
  };
  el<HTMLInputElement>("cloud-sorting").onchange = (event) => {
    const on = (event.target as HTMLInputElement).checked;
    void mutate(
      (current) => ({
        ...current,
        cloudSorting: on,
        cloudDeclined: !on,
        globalLocalOnly: on ? false : current.globalLocalOnly,
      }),
      on
        ? "Cloud sorting is on. Files that look personal stay on this device."
        : "Cloud sorting is off. Files are sorted on this device only.",
    );
  };
  el("undo-workspace").onclick = async () => {
    if (writing || running) return;
    writing = true;
    protectControls();
    try {
      library = await undoLibrary(library);
      undoOffer = "";
      clearImportStatus();
      importStatus = undefined;
      render();
      say("Last saved change undone.");
    } catch (error) {
      say(error instanceof Error ? error.message : "Undo failed.", true);
    } finally {
      writing = false;
      protectControls();
    }
  };
  async function storageInfo() {
    try {
      const estimate = await navigator.storage.estimate();
      el("storage-info").textContent =
        `Using about ${((estimate.usage ?? 0) / 1_000_000).toFixed(1)} MB in this browser, including ${(originalBytes / 1_000_000).toFixed(1)} MB of original files kept so you can open them.`;
    } catch {
      el("storage-info").textContent = "";
    }
  }
  el("reread-files").onclick = () => {
    modal("settings-dialog").close();
    void organizer.reread();
  };
  el("export-backup").onclick = async () => {
    try {
      const text = await exportArchive(library);
      const url = URL.createObjectURL(
        new Blob([text], { type: "application/json" }),
      );
      const link = element("a");
      link.href = url;
      link.download = `document-assistant-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      say("Backup prepared locally. Check Downloads and keep it private.");
    } catch (error) {
      say(error instanceof Error ? error.message : "Export failed.", true);
    }
  };
  el<HTMLInputElement>("restore-file").onchange = async (event) => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    try {
      if (file.size > 60_000_000) throw new Error("Backup exceeds 60 MB.");
      restore = importArchive(await file.text());
      el("restore-summary").textContent =
        `${restore.workspace.documents.length} documents, ${restore.workspace.categories.length} categories, ${restore.events.filter((event) => event.active).length} active examples and ${restore.rules.length} rules. Merge skips existing IDs and keeps current category definitions/memory. Nothing changed yet.`;
      modal("settings-dialog").close();
      modal("restore-dialog").showModal();
    } catch (error) {
      restore = null;
      say(error instanceof Error ? error.message : "Invalid backup.", true);
    }
  };
  el("confirm-restore").onclick = async () => {
    if (!restore || running) return;
    try {
      const mode = el<HTMLSelectElement>("restore-mode").value as
        "merge" | "replace";
      const plan = restorePlan(
        await fullWorkspace(library),
        restore.workspace,
        mode,
      );
      const parts = await Promise.all(plan.documents.map(documentParts));
      const archive = restore;
      const ok = await mutate(
        (current) => ({
          ...current,
          globalLocalOnly: plan.globalLocalOnly,
          documents: parts.map((part) => part.meta),
          categories: plan.categories,
          events: mode === "replace" ? archive.events : current.events,
          rules: mode === "replace" ? archive.rules : current.rules,
          jobs: [],
        }),
        mode === "merge"
          ? "Backup merged; existing memory/conflicts kept. Imported memory requires Replace mode."
          : "Backup restored local-only. Jobs/authorizations reset; Undo available.",
        parts.map((part) => part.body),
      );
      if (ok) {
        clearImportStatus();
        importStatus = undefined;
        renderImportReport();
        restore = null;
        modal("restore-dialog").close();
        void selectDocument(null);
      }
    } catch (error) {
      say(error instanceof Error ? error.message : "Restore failed.", true);
    }
  };
  async function importFiles(
    files: File[],
    folder?: { paths: Map<File, string>; automatic: boolean },
  ) {
    if (
      !ready ||
      importSessionActive ||
      running ||
      writing ||
      importing ||
      searchController ||
      folderController ||
      !files.length
    )
      return;
    if (
      (!folder &&
        (files.length > 30 ||
          files.reduce((sum, file) => sum + file.size, 0) > MAX_BATCH_BYTES)) ||
      library.documents.length + files.length > 500
    ) {
      say(
        "Import up to 30 files / 50 MB per batch and 500 documents total.",
        true,
      );
      return;
    }
    importSessionActive = true;
    const runId = crypto.randomUUID();
    try {
      const automatic =
        folder?.automatic ?? el<HTMLInputElement>("auto-organize").checked;
      const batches = folderBatches(files);
      importStopped = false;
      const existingHashes = new Set(
        library.documents
          .filter((d) => d.characters > 0)
          .map((d) => d.contentHash),
      );
      const abort = new AbortController();
      const modelTimer = setTimeout(() => abort.abort(), 300_000);
      const promise = automatic
        ? initializeLocal((message) => say(message), abort.signal, "summary")
        : Promise.resolve();
      void promise.catch(() => undefined);
      importing = true;
      importStatus = {
        version: 1,
        id: runId,
        planned: files.length,
        saved: 0,
        phase: "reading",
        message:
          "Starting local extraction. Keep this page open until import finishes.",
      };
      writeImportStatus(importStatus);
      renderImportReport();
      protectControls();
      const parts: Awaited<ReturnType<typeof documentParts>>[] = [];
      try {
        for (const [index, file] of files.entries()) {
          if (importStopped) break;
          recordImport(
            "reading",
            `Reading file ${index + 1} of ${files.length}. Local reads have a 30-second limit; Office/PDF parsing has a separate limit.`,
          );
          say(`Importing ${index + 1}/${files.length}: ${file.name}`);
          try {
            parts.push(
              await documentParts({
                ...(await parseFile(file, (message) =>
                  say(`${file.name}: ${message}`),
                )),
                ...(folder?.paths.has(file)
                  ? { relativePath: folder.paths.get(file)! }
                  : {}),
              }),
            );
          } catch (error) {
            parts.push(
              await documentParts({
                id: crypto.randomUUID(),
                name: file.name,
                ...(folder?.paths.has(file)
                  ? { relativePath: folder.paths.get(file)! }
                  : {}),
                size: file.size,
                importedAt: new Date().toISOString(),
                text: "",
                status: "error",
                localOnly: true,
                categoryId: null,
                coverage: {
                  truncated: true,
                  note:
                    error instanceof Error
                      ? error.message
                      : "Parser could not start. Reimport to retry.",
                },
              }),
            );
          }
          const part = parts[parts.length - 1];
          part.meta.importId = runId;
          recordImport(
            "saving",
            `Saving file ${index + 1} of ${files.length} in this browser.`,
          );
          const saved = await mutate(
            (current) => ({
              ...current,
              documents: [part.meta, ...current.documents],
            }),
            `Saved ${index + 1}/${files.length} documents locally.`,
            [part.body],
            index === 0,
          );
          if (saved && originalsSupported())
            try {
              await saveOriginal(part.meta.id, file);
              originalIds.add(part.meta.id);
              originalBytes += file.size;
            } catch {
              // Not fatal: the text is saved; only Open/Download is unavailable.
            }
          if (!saved) {
            parts.pop();
            clearTimeout(modelTimer);
            abort.abort();
            recordImport(
              "error",
              el("workspace-message").textContent ??
                "Local save failed; reselect the folder to retry the remaining files.",
            );
            return;
          }
          recordImport(
            "reading",
            `Saved file ${index + 1} of ${files.length}.`,
          );
        }
      } catch (error) {
        clearTimeout(modelTimer);
        abort.abort();
        say(
          `Import stopped. ${parts.length} earlier file(s) may already be saved. ${error instanceof Error ? error.message : "Reload to inspect saved progress."}`,
          true,
        );
        recordImport(
          "error",
          "Import stopped unexpectedly before all files were saved. Saved files remain available; reselect the folder to retry the remainder.",
        );
        return;
      } finally {
        importing = false;
        protectControls();
      }
      const duplicates = parts.filter(
        (part) =>
          existingHashes.has(part.meta.contentHash) && part.meta.characters > 0,
      ).length;
      if (importStopped) {
        clearTimeout(modelTimer);
        abort.abort();
        say(
          `Import stopped. ${parts.length} documents saved locally; remaining files were not imported. Saved files can be analyzed manually. Undo is available.`,
        );
        offerUndo();
        recordImport(
          "stopped",
          "Stopped after the current file. Reselect the folder to import the remainder, or analyze the saved files manually.",
        );
        return;
      }
      say(
        `${parts.length} ${parts.length === 1 ? "document" : "documents"} saved locally. ${duplicates ? `${duplicates} match saved content; intent was not copied. ` : ""}${automatic ? "Reading files on this device for planning…" : "Ready to file by hand or organize later."}`,
      );
      if (!automatic || !parts.length) offerUndo();
      if (parts[0] && !automatic) void selectDocument(parts[0].meta.id);
      if (automatic && parts.length) {
        recordImport(
          "analyzing",
          "All selected files are saved. Reading them on this device to plan collections. Model setup may take a few minutes.",
        );
        clearTimeout(modelTimer);
        // The summary model was warmed during extraction; organize continues in the plan dialogs.
        await organizer.organize(
          parts.map((part) => part.meta.id),
          promise,
        );
      } else {
        clearTimeout(modelTimer);
        abort.abort();
      }
      const errors = library.documents.filter(
        (d) =>
          d.importId === runId &&
          (d.status === "error" || d.analysisState === "error"),
      ).length;
      recordImport(
        "complete",
        `Import finished.${errors ? ` ${errors} file${errors === 1 ? " has" : "s have"} extraction errors; open the file details.` : ""} ${automatic ? "Sorting continues above your files." : "Use Sort unfiled when you're ready."}`,
      );
    } finally {
      importSessionActive = false;
      renderImportReport();
      protectControls();
    }
  }
  el("dismiss-import-report").onclick = () => {
    if (importSessionActive) return;
    clearImportStatus();
    importStatus = undefined;
    renderImportReport();
  };
  window.addEventListener("beforeunload", (event) => {
    if (importSessionActive) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
  function cancelFolder() {
    folderController?.abort();
    folderController = null;
    folderScanning = false;
    folderItems = [];
    folderSelected.clear();
    el("folder-file-list").replaceChildren();
    el("folder-issues").replaceChildren();
    modal("folder-dialog").close();
    protectControls();
  }
  function updateFolderSelection() {
    const selected = [...folderSelected];
    const batches = folderBatches(selected.map((item) => item.file));
    el("folder-selection").textContent =
      `${selected.length} selected · ${(selected.reduce((sum, item) => sum + item.file.size, 0) / 1_000_000).toFixed(2)} MB${batches.length > 1 ? ` · ${batches.length} batches` : ""}.${selected.length + library.documents.length > 500 ? ` Too many: the library holds 500 files and has room for ${Math.max(0, 500 - library.documents.length)} more.` : ""}`;
    protectControls();
  }
  function renderFolderFiles() {
    const list = el("folder-file-list");
    list.replaceChildren();
    for (const item of folderItems) {
      const label = element("label");
      label.className = "folder-file-row check-label";
      const check = element("input");
      check.type = "checkbox";
      check.checked = folderSelected.has(item);
      if (item.blocked) {
        check.dataset.folderBlocked = "true";
        check.disabled = true;
      }
      check.onchange = () => {
        check.checked ? folderSelected.add(item) : folderSelected.delete(item);
        updateFolderSelection();
      };
      const text = element("span", item.relativePath);
      text.append(
        element(
          "small",
          `${item.unreadable ? "Size unavailable" : item.file.size < 1000 ? `${item.file.size} B` : item.file.size < 1_000_000 ? `${(item.file.size / 1000).toFixed(1)} KB` : `${(item.file.size / 1_000_000).toFixed(2)} MB`}${item.blocked ? ` · Skipped: ${item.blocked}` : item.existing ? " · Path already saved; unchecked by default. Select to import another copy." : item.possibleDuplicate ? " · Same filename/size exists; content not yet compared." : ""}`,
        ),
      );
      label.append(check, text);
      list.append(label);
    }
    updateFolderSelection();
  }
  async function previewFolder(
    scan: (
      signal: AbortSignal,
      progress: (count: number) => void,
    ) => Promise<FolderScan> | FolderScan,
  ) {
    if (
      !ready ||
      writing ||
      importing ||
      running ||
      searchController ||
      folderController ||
      root.querySelector("dialog[open]")
    ) {
      say(
        "Finish the current operation or close its dialog before choosing a folder.",
      );
      return;
    }
    const controller = new AbortController();
    folderController = controller;
    folderScanning = true;
    folderItems = [];
    folderSelected.clear();
    el("folder-file-list").replaceChildren();
    el("folder-issues").replaceChildren();
    el("folder-selection").textContent = "";
    el("folder-summary").textContent = "Scanning folder names and sizes…";
    el<HTMLInputElement>("folder-auto").checked =
      el<HTMLInputElement>("auto-organize").checked;
    modal("folder-dialog").showModal();
    protectControls();
    try {
      const result = await scan(controller.signal, (count) => {
        if (!controller.signal.aborted)
          el("folder-summary").textContent =
            `Scanning… ${count} file(s) found. No contents imported.`;
      });
      if (controller.signal.aborted || folderController !== controller) return;
      folderItems = planFolder(result, library.documents);
      const supported = folderItems.filter((item) => !item.blocked);
      const available = Math.max(0, 500 - library.documents.length);
      supported
        .filter((item) => !item.existing)
        .slice(0, available)
        .forEach((item) => folderSelected.add(item));
      el("folder-summary").textContent =
        `${result.limited || result.issues.length ? "Partial scan · " : ""}${folderItems.length} files found · ${result.unreadable?.length ? "at least " : ""}${(folderItems.reduce((sum, item) => sum + item.file.size, 0) / 1_000_000).toFixed(2)} MB · ${supported.length} can be imported${folderItems.length - supported.length ? ` · ${folderItems.length - supported.length} skipped` : ""}.${!folderItems.length ? " This folder is empty, inaccessible or contains only ignored entries." : ""}`;
      const issues = el("folder-issues");
      if (result.ignored)
        issues.append(
          element(
            "p",
            `${result.ignored} system/dependency entries ignored; ignored subfolder contents are not imported.`,
          ),
        );
      if (supported.length > available)
        issues.append(
          element(
            "p",
            `Only up to ${available} new paths are preselected because of library capacity. Choose which files to keep; no remaining files will be imported silently.`,
          ),
        );
      for (const issue of result.issues.slice(0, 30))
        issues.append(element("p", issue));
      if (result.issues.length > 30)
        issues.append(
          element(
            "p",
            `${result.issues.length - 30} additional scan issues. Choose smaller subfolders to inspect them.`,
          ),
        );
      folderScanning = false;
      renderFolderFiles();
    } catch (error) {
      if (!controller.signal.aborted)
        el("folder-summary").textContent =
          `Folder could not be scanned. ${error instanceof Error ? error.message : "Choose the folder again or select its files instead."}`;
    } finally {
      if (folderController === controller) {
        folderScanning = false;
        protectControls();
      }
    }
  }
  el("choose-folder").onclick = () => {
    modal("upload-dialog").close();
    el<HTMLInputElement>("library-folder").click();
  };
  el<HTMLInputElement>("library-folder").onchange = (event) => {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = "";
    if (files.length) void previewFolder(() => scanPickedFolder(files));
    else
      say(
        "No files selected. The folder may be empty; choose another folder or drop it here.",
      );
  };
  for (const id of ["cancel-folder", "close-folder"])
    el(id).onclick = cancelFolder;
  modal("folder-dialog").addEventListener("cancel", (event) => {
    event.preventDefault();
    cancelFolder();
  });
  el("folder-select-all").onclick = () => {
    folderItems
      .filter((item) => !item.blocked)
      .forEach((item) => folderSelected.add(item));
    renderFolderFiles();
  };
  el("folder-select-none").onclick = () => {
    folderSelected.clear();
    renderFolderFiles();
  };
  el("confirm-folder").onclick = () => {
    if (
      folderScanning ||
      !folderSelected.size ||
      folderSelected.size + library.documents.length > 500
    )
      return;
    const items = folderItems.filter(
      (item) => folderSelected.has(item) && !item.blocked,
    );
    const automatic = el<HTMLInputElement>("folder-auto").checked;
    cancelFolder();
    void importFiles(
      items.map((item) => item.file),
      {
        paths: new Map(items.map((item) => [item.file, item.relativePath])),
        automatic,
      },
    );
  };
  el("stop-import").onclick = () => {
    importStopped = true;
    say("Stopping after the current file. Saved files will remain available.");
  };
  el<HTMLInputElement>("library-files").onchange = (event) => {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = "";
    void importFiles(files);
  };
  el("choose-documents").onclick = () => {
    modal("upload-dialog").close();
    el<HTMLInputElement>("library-files").click();
  };
  el("drop-zone").onkeydown = (event) => {
    if (
      event.target === el("drop-zone") &&
      ["Enter", " "].includes(event.key)
    ) {
      event.preventDefault();
      el<HTMLInputElement>("library-files").click();
    }
  };
  for (const type of ["dragenter", "dragover"] as const)
    el("drop-zone").addEventListener(type, (event) => {
      event.preventDefault();
      el("drop-zone").classList.add("drag-active");
    });
  el("drop-zone").ondragleave = () =>
    el("drop-zone").classList.remove("drag-active");
  // Settings tabs (Sorting, Learned, Library): click or arrow keys.
  {
    const tabs = ["sorting", "learned", "library"].map((id) =>
      el<HTMLButtonElement>(`settings-tab-${id}`),
    );
    const show = (tab: HTMLButtonElement, focus = false) => {
      for (const t of tabs) {
        const on = t === tab;
        t.setAttribute("aria-selected", String(on));
        t.tabIndex = on ? 0 : -1;
        el(t.getAttribute("aria-controls")!).hidden = !on;
      }
      if (focus) tab.focus();
    };
    tabs.forEach((tab, i) => {
      tab.onclick = () => show(tab);
      tab.onkeydown = (event) => {
        const step =
          event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
        if (!step) return;
        event.preventDefault();
        show(tabs[(i + step + tabs.length) % tabs.length], true);
      };
    });
  }
  // Coming up range: a per-browser convenience, so browser storage is enough.
  {
    const range = el<HTMLSelectElement>("coming-up-range");
    try {
      const saved = localStorage.getItem("kdbdocs.comingUpRange");
      if (saved && [...range.options].some((o) => o.value === saved))
        range.value = saved;
      else range.value = "month";
    } catch {
      range.value = "month";
    }
    range.onchange = () => {
      try {
        localStorage.setItem("kdbdocs.comingUpRange", range.value);
      } catch {
        /* storage blocked: the choice lasts until reload */
      }
      renderComingUp();
    };
  }
  el("welcome-folder").onclick = () =>
    el<HTMLInputElement>("library-folder").click();
  el("welcome-files").onclick = () =>
    el<HTMLInputElement>("library-files").click();
  el("welcome-options").onclick = () => el("open-upload").click();
  for (const type of ["dragenter", "dragover"] as const)
    el("welcome-drop").addEventListener(type, (event) => {
      event.preventDefault();
      el("welcome-drop").classList.add("drag-active");
    });
  el("welcome-drop").ondragleave = () =>
    el("welcome-drop").classList.remove("drag-active");
  // Prevent dropped files from navigating the browser away from the saved library.
  window.addEventListener("dragover", (event) => {
    if (event.dataTransfer?.types?.includes("Files")) event.preventDefault();
  });
  window.addEventListener("drop", (event) => {
    if (event.dataTransfer?.types?.includes("Files")) event.preventDefault();
  });
  // The welcome drop area behaves exactly like the upload tile.
  el("welcome-drop").ondrop = (event) => {
    el("welcome-drop").classList.remove("drag-active");
    el("drop-zone").ondrop?.call(el("drop-zone"), event);
  };
  el("drop-zone").ondrop = (event) => {
    event.preventDefault();
    el("drop-zone").classList.remove("drag-active");
    // Capture entries while the drop event still grants access; don't await first.
    const items = Array.from(event.dataTransfer?.items ?? []).filter(
      (item) => item.kind === "file",
    );
    const files = Array.from(event.dataTransfer?.files ?? []);
    const entries = items.map((item) => {
      try {
        return item.webkitGetAsEntry?.() as FolderEntry | null;
      } catch {
        return null;
      }
    });
    if (
      entries.some((entry) => entry?.isDirectory) ||
      (!files.length && items.some((item) => "getAsFileSystemHandle" in item))
    ) {
      // Handle promises must also be requested synchronously during the drop event.
      const pending = items.map((item) => {
        try {
          return (
            (
              item as DataTransferItem & {
                getAsFileSystemHandle?: () => Promise<FolderHandle | null>;
              }
            )
              .getAsFileSystemHandle?.()
              .catch(() => null) ?? Promise.resolve(null)
          );
        } catch {
          return Promise.resolve(null);
        }
      });
      void previewFolder(async (signal, progress) => {
        const roots = await resolveDroppedEntries(entries, pending, signal);
        const result = await scanFolderEntries(roots, signal, progress);
        if (items.length > roots.length)
          result.issues.push(
            `${items.length - roots.length} dropped items could not be accessed. Choose them separately to include them.`,
          );
        return result;
      });
    } else {
      if (files.length) void importFiles(files);
      else
        say(
          "This browser could not read the dropped folder. Use Choose folder or select its files instead.",
          true,
        );
    }
  };
  el("cancel-analysis").onclick = () => {
    stop = true;
    controller?.abort();
    say("Stopping. Work finished so far is kept; nothing else is sent.");
  };
  el("topic-filter-chip").onclick = () => {
    topicFilter = null;
    page = 0;
    renderDocuments();
  };
  el("reset-filters").onclick = () => {
    homeView = false;
    searchController?.abort();
    searchEpoch++;
    clearTimeout(searchTimer);
    expansion = [];
    searchHits.clear();
    reviewOnly = false;
    topicFilter = null;
    page = 0;
    el<HTMLInputElement>("document-search").value = "";
    for (const id of ["collection-filter", "type-filter"])
      el<HTMLSelectElement>(id).value = "all";
    void runSearch();
    el("document-search").focus();
  };
  document.addEventListener("keydown", (event) => {
    if (root.querySelector("dialog[open]")) return;
    const target = event.target;
    const editing =
      target instanceof HTMLElement &&
      (target.matches("input, textarea, select") || target.isContentEditable);
    if (
      (event.key === "/" &&
        !editing &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey) ||
      (event.key.toLowerCase() === "k" && (event.ctrlKey || event.metaKey))
    ) {
      if (homeView || collectionsPage) {
        collectionsPage = false;
        renderCategories();
        homeView = false;
        renderDocuments();
      }
      const search = el<HTMLInputElement>("document-search");
      if (!search.disabled && search.getClientRects().length > 0) {
        event.preventDefault();
        search.focus();
        search.select();
      }
    }
  });
  el("document-search").oninput = () => {
    navigationEpoch++;
    navigationAnimation?.cancel();
    homeView = false;
    searchController?.abort();
    searchEpoch++;
    expansion = [];
    searchHits.clear();
    el("search-status").textContent = "Searching saved text locally…";
    clearTimeout(searchTimer);
    page = 0;
    renderDocuments();
    searchTimer = setTimeout(() => void runSearch(), 160);
    protectControls();
  };
  for (const id of ["type-filter", "sort-order", "view-mode"])
    el(id).onchange = () => {
      el<HTMLDetailsElement>("browse-filters").open = false;
      page = 0;
      renderDocuments();
      protectControls();
    };
  document.addEventListener("pointerdown", (event) => {
    const filters = el<HTMLDetailsElement>("browse-filters");
    if (event.target instanceof Node && !filters.contains(event.target))
      filters.open = false;
  });
  // "Find it for me": the device picks the best matches for a described file.
  let findState: {
    query: string;
    matches?: { documentId: string; reason: string }[];
    error?: string;
    running?: boolean;
  } | null = null;
  function renderFind() {
    const query = el<HTMLInputElement>("document-search").value.trim();
    el("find-it").hidden = !query || homeView;
    const panel = el("find-results");
    panel.replaceChildren();
    if (!findState || findState.query !== query || homeView) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    const head = element("p");
    head.className = "find-head";
    if (findState.running) {
      head.append(
        element("span", undefined),
        "Looking through your files on this device…",
      );
      head.firstElementChild!.className = "spinner";
      panel.append(head);
      return;
    }
    if (findState.error) {
      const error = element("p", findState.error);
      error.className = "inline-error";
      panel.append(error);
      return;
    }
    const matches = findState.matches ?? [];
    head.textContent = matches.length
      ? "Best matches, picked on this device (nothing was sent):"
      : "No file clearly matches that description. Try different words.";
    panel.append(head);
    const list = element("ol");
    for (const match of matches) {
      const document = library.documents.find((d) => d.id === match.documentId);
      if (!document) continue;
      const li = element("li");
      li.append(
        button(
          shownName(document),
          () => void selectDocument(document.id),
          "find-open",
        ),
      );
      if (match.reason) {
        const why = element("span", match.reason);
        why.className = "note";
        li.append(why);
      }
      list.append(li);
    }
    panel.append(list);
  }
  el("find-it").onclick = async () => {
    const query = el<HTMLInputElement>("document-search").value.trim();
    if (!query || running || importing || searchController) return;
    const abort = new AbortController();
    searchController = abort;
    findState = { query, running: true };
    renderFind();
    protectControls();
    const timer = setTimeout(() => abort.abort(), 90_000);
    try {
      const scores = new Map(
        [...searchHits].map(([id, hit]) => [id, hit.score ?? 1]),
      );
      const candidates = findCandidates(library, query, scores);
      if (!candidates.length) {
        findState = {
          query,
          error:
            "Files need to be read on this device first. Sort them, or use Settings → Re-read files on this device.",
        };
        return;
      }
      await initializeLocal(() => undefined, abort.signal, "find");
      const response = await inferLocal(
        findPrompt(query, candidates),
        abort.signal,
        "find",
      );
      if (el<HTMLInputElement>("document-search").value.trim() !== query)
        return;
      findState = {
        query,
        matches: validateFind(response.text, response.source, candidates),
      };
    } catch (error) {
      findState = {
        query,
        error: abort.signal.aborted
          ? "Stopped. Nothing was sent."
          : `Couldn't search on this device: ${error instanceof Error ? error.message : "unknown error"}. Nothing was sent to the cloud.`,
      };
    } finally {
      clearTimeout(timer);
      abort.abort();
      searchController = null;
      renderFind();
      protectControls();
    }
  };
  el("collection-filter").onchange = () => {
    const id = el<HTMLSelectElement>("collection-filter").value;
    if (library.categories.some((c) => c.id === id)) useCollection(id);
    navigationEpoch++;
    navigationAnimation?.cancel();
    homeView = false;
    el<HTMLSelectElement>("view-mode").value = "grid";
    page = 0;
    renderDocuments();
    protectControls();
  };
  el("collections-filter").onclick = () => {
    backTo = null;
    navigationEpoch++;
    navigationAnimation?.cancel();
    collectionsPage = true;
    reviewOnly = false;
    topicFilter = null;
    homeView = false;
    void selectDocument(null);
    renderCategories();
    renderDocuments();
    protectControls();
  };
  el("clear-imports").onclick = async () => {
    if (running || importing || writing || importSessionActive) return;
    const saved = await mutate(
      (current) => ({
        ...current,
        documents: [],
        categories: current.categories.filter((c) => !c.proposed),
        jobs: [],
        events: current.events.map((e) => ({ ...e, active: false })),
        rules: current.rules.map((r) => ({ ...r, active: false })),
      }),
      "Imported files cleared. Originals are untouched. Undo restores this cleared batch.",
      [],
      true,
      true,
    );
    if (saved) {
      importStatus = undefined;
      clearImportStatus();
      collectionDescriptions.clear();
      selected = null;
      selectedBody = undefined;
      modal("settings-dialog").close();
      render();
    }
  };
  el("open-upload-context").onclick = () => modal("upload-dialog").showModal();
  el("open-upload").onclick = () => modal("upload-dialog").showModal();
  el("close-upload").onclick = () => modal("upload-dialog").close();
  el("home-filter").onclick = () => {
    backTo = null;
    navigationEpoch++;
    navigationAnimation?.cancel();
    el("reset-filters").click();
    collectionsPage = false;
    homeView = true;
    renderCategories();
    void selectDocument(null);
    renderDocuments();
    protectControls();
  };
  el("back-button").onclick = () =>
    el(backTo === "collections" ? "collections-filter" : "home-filter").click();
  el("all-filter").onclick = () => {
    backTo = null;
    void selectDocument(null);
    navigationEpoch++;
    navigationAnimation?.cancel();
    collectionsPage = false;
    homeView = false;
    renderCategories();
    el<HTMLSelectElement>("collection-filter").value = "all";
    reviewOnly = false;
    topicFilter = null;
    page = 0;
    renderDocuments();
  };
  el("prev-page").onclick = () => {
    page = Math.max(0, page - 1);
    renderDocuments();
    protectControls();
  };
  el("next-page").onclick = () => {
    page++;
    renderDocuments();
    protectControls();
  };
  window.addEventListener("hashchange", () => {
    const id = new URLSearchParams(location.hash.slice(1)).get("doc");
    if (id !== selected) void selectDocument(id, false);
  });
  protectControls();
  void readLibrary()
    .then((saved) => {
      library = saved;
      ready = true;
      render();
      // Original-file housekeeping runs in the background; the library never
      // waits for it. Open/Download buttons appear once the list is loaded.
      void (async () => {
        try {
          await refreshOriginals();
          render();
          const keep = new Set([
            ...library.documents.map((d) => d.id),
            ...(await undoDocumentIds()),
          ]);
          if (await pruneOriginals(keep)) await refreshOriginals();
        } catch {
          // Storage unavailable: Open/Download just won't show.
        }
      })();
      say(
        "Local workspace ready. Changes save automatically in this browser.",
        false,
        true,
      );
      const id = new URLSearchParams(location.hash.slice(1)).get("doc");
      if (id) void selectDocument(id, false);
    })
    .catch((error) =>
      say(
        `Local storage could not be opened. Editing disabled to protect saved data. ${error instanceof Error ? error.message : ""}`,
        true,
      ),
    );
}
