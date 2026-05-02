// =============================================================
//  Metin2 Item Proto Editor — main app logic
// =============================================================
// Format: TSV. Header is preserved exactly as-loaded so the file
// round-trips cleanly through the editor.
// Bit-flag fields (AntiFlags, Flags, WearFlags, ImmuneFlags) are
// stored as the pipe-joined symbolic form ("ANTI_SELL | ANTI_DROP")
// like the original game files. Numeric input is also accepted on
// load: we decode the bitmask into symbols.

const STORAGE_KEY = "metin2_item_proto_editor_v1";
const AUTOSAVE_KEY = "metin2_item_proto_autosave_v1";

const state = {
  header: null,           // string[] of column names from the loaded file (or COLUMNS)
  items: [],              // array of objects keyed by column name
  filteredIdx: [],        // indices into state.items after search/filter
  selectedIdx: -1,        // index into state.items
  search: "",
  typeFilter: "",
  dirty: new Set(),       // vnums of unsaved items
  fileName: "item_proto.txt",
  fileHandle: null        // FileSystemFileHandle when File System Access API is available
};

const HAS_FS_ACCESS = "showOpenFilePicker" in window;

// ---------- IndexedDB-backed handle persistence ----------
// FileSystemFileHandle objects are NOT JSON-serializable, but they can
// be stored as-is in IndexedDB and retrieved across reloads. This is
// what keeps the in-place-save flow working after a refresh.
const IDB_DB = "metin2_proto_editor";
const IDB_STORE = "handles";
const IDB_KEY = "current";

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbPutHandle(handle) {
  try {
    const db = await idbOpen();
    const tx = db.transaction(IDB_STORE, "readwrite");
    tx.objectStore(IDB_STORE).put(handle, IDB_KEY);
    return new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  } catch (e) { console.warn("idbPutHandle failed:", e); }
}
async function idbGetHandle() {
  try {
    const db = await idbOpen();
    return await new Promise((res, rej) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const r = tx.objectStore(IDB_STORE).get(IDB_KEY);
      r.onsuccess = () => res(r.result || null);
      r.onerror = () => rej(r.error);
    });
  } catch (e) { console.warn("idbGetHandle failed:", e); return null; }
}
async function idbClearHandle() {
  try {
    const db = await idbOpen();
    const tx = db.transaction(IDB_STORE, "readwrite");
    tx.objectStore(IDB_STORE).delete(IDB_KEY);
  } catch (e) { /* ignore */ }
}

// ---------- Boot ----------
document.addEventListener("DOMContentLoaded", async () => {
  buildSidebarStaticUI();
  bindGlobalEvents();

  // If a file handle was previously bound, re-read the file from disk.
  // This is the source of truth — the localStorage autosave can hold
  // stale state from a previous edit (or older code) and would otherwise
  // override the actual file's order on first save.
  let restoredFromDisk = false;
  if (HAS_FS_ACCESS) {
    const h = await idbGetHandle();
    if (h) {
      state.fileHandle = h;
      state.fileName = h.name || state.fileName;
      try {
        const perm = await h.queryPermission?.({ mode: "readwrite" });
        // Only auto-read when permission is already granted (no popup
        // outside a user gesture); otherwise we wait for the user to
        // re-grant on the next save action.
        if (perm === "granted") {
          const file = await h.getFile();
          const text = await file.text();
          parseTSV(text);
          restoredFromDisk = true;
          toast(`Re-read ${state.items.length} items from ${file.name}`, "info");
        }
      } catch (err) { console.warn("Disk re-read failed:", err); }
    }
  }
  if (!restoredFromDisk) tryLoadAutosave();

  updateSaveButtonLabel();
  if (state.items.length === 0) showWelcome();
  else renderAll();
});

// ---------- File I/O ----------
function bindGlobalEvents() {
  // Drop zone
  const dz = document.getElementById("dropzone");
  ["dragover","dragenter"].forEach(ev => dz.addEventListener(ev, e => {
    e.preventDefault(); dz.classList.add("dragover");
  }));
  ["dragleave","drop"].forEach(ev => dz.addEventListener(ev, e => {
    e.preventDefault(); dz.classList.remove("dragover");
  }));
  dz.addEventListener("drop", async e => {
    // Prefer pulling a writable FileSystemFileHandle from the drag payload
    // (Chrome/Edge). Falls back to the legacy File reader path otherwise.
    if (e.dataTransfer.items && e.dataTransfer.items.length) {
      for (const item of e.dataTransfer.items) {
        if (item.kind === "file" && typeof item.getAsFileSystemHandle === "function") {
          try {
            const handle = await item.getAsFileSystemHandle();
            if (handle && handle.kind === "file") {
              state.fileHandle = handle;
              await idbPutHandle(handle);
              const file = await handle.getFile();
              state.fileName = file.name;
              const text = await file.text();
              parseTSV(text);
              toast(`Loaded ${state.items.length} items from ${file.name} (writable)`, "success");
              renderAll(); autosave(); updateSaveButtonLabel();
              return;
            }
          } catch (err) {
            console.warn("getAsFileSystemHandle failed, fallback:", err);
          }
        }
      }
    }
    handleFiles(e.dataTransfer.files);
  });

  document.getElementById("fileInput").addEventListener("change", e => handleFiles(e.target.files));
  document.getElementById("openBtn").addEventListener("click", openFile);
  document.getElementById("openBtnTop").addEventListener("click", openFile);
  document.getElementById("saveBtn").addEventListener("click", saveFile);
  document.getElementById("newBtn").addEventListener("click", newItem);
  document.getElementById("dupBtn").addEventListener("click", duplicateItem);
  document.getElementById("delBtn").addEventListener("click", deleteItem);
  document.getElementById("reloadBtn").addEventListener("click", reloadFromDisk);
  document.getElementById("wikiTipBtn").addEventListener("click", toggleWikiTip);
  // Restore tooltip visibility from prior session
  try {
    const hidden = localStorage.getItem("metin2_wiki_tip_hidden") === "1";
    if (hidden) document.getElementById("wikiTip").classList.add("hidden");
  } catch (e) {}
  document.getElementById("emptyStartBtn").addEventListener("click", async () => {
    state.header = [...COLUMNS];
    state.items = [emptyItem()];
    state.items[0].Vnum = "1000";
    state.selectedIdx = 0;
    state.dirty.add("1000");
    // If supported, ask the user where to write so subsequent edits save in place
    if (HAS_FS_ACCESS) {
      try {
        state.fileHandle = await window.showSaveFilePicker({
          suggestedName: "item_proto.txt",
          types: [{ description: "Item Proto", accept: { "text/plain": [".txt", ".tsv", ".csv"] } }]
        });
        state.fileName = state.fileHandle.name;
        await idbPutHandle(state.fileHandle);
        await saveFile({ silent: true });
      } catch (err) {
        if (err && err.name !== "AbortError") console.warn(err);
      }
    }
    renderAll();
    updateSaveButtonLabel();
    autosave();
  });

  document.getElementById("searchInput").addEventListener("input", e => {
    state.search = e.target.value.trim().toLowerCase();
    rebuildFilter();
  });
  document.getElementById("typeFilter").addEventListener("change", e => {
    state.typeFilter = e.target.value;
    rebuildFilter();
  });

  // Cmd/Ctrl+S
  document.addEventListener("keydown", e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault(); saveFile();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
      e.preventDefault(); newItem();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") {
      e.preventDefault(); duplicateItem();
    }
  });
}

async function reloadFromDisk() {
  if (!state.fileHandle) {
    toast("No file is bound — open a file first", "info");
    return;
  }
  try {
    const perm = await state.fileHandle.queryPermission?.({ mode: "readwrite" });
    if (perm !== "granted") {
      const ask = await state.fileHandle.requestPermission?.({ mode: "readwrite" });
      if (ask !== "granted") throw new Error("Permission denied");
    }
    const file = await state.fileHandle.getFile();
    const text = await file.text();
    parseTSV(text);
    state.fileName = file.name;
    state.dirty.clear();
    // wipe stale autosave so it cannot resurrect old order on next reload
    try { localStorage.removeItem(AUTOSAVE_KEY); } catch (e) {}
    autosave();
    renderAll();
    toast(`Reloaded ${state.items.length} items from disk`, "success");
  } catch (err) {
    console.error(err);
    toast("Reload failed: " + err.message, "error");
  }
}

async function openFile() {
  // Prefer the File System Access API so we can write back to the same file.
  if (HAS_FS_ACCESS) {
    try {
      const [handle] = await window.showOpenFilePicker({
        types: [{ description: "Item Proto", accept: { "text/plain": [".txt", ".tsv", ".csv"] } }],
        excludeAcceptAllOption: false,
        multiple: false
      });
      state.fileHandle = handle;
      await idbPutHandle(handle);
      const file = await handle.getFile();
      state.fileName = file.name;
      const text = await file.text();
      parseTSV(text);
      toast(`Loaded ${state.items.length} items from ${file.name} (writable)`, "success");
      renderAll();
      autosave();
      updateSaveButtonLabel();
      return;
    } catch (err) {
      if (err && err.name === "AbortError") return; // user cancelled
      console.warn("FS Access failed, falling back to <input>:", err);
    }
  }
  // Fallback: legacy file input (no write-back possible)
  document.getElementById("fileInput").click();
}

function handleFiles(files) {
  if (!files || !files.length) return;
  const file = files[0];
  state.fileName = file.name;
  state.fileHandle = null; // legacy path: cannot write back
  idbClearHandle();
  const reader = new FileReader();
  reader.onload = () => {
    try {
      parseTSV(reader.result);
      toast(`Loaded ${state.items.length} items from ${file.name}`, "success");
      renderAll();
      autosave();
      updateSaveButtonLabel();
    } catch (err) {
      console.error(err);
      toast("Failed to parse file: " + err.message, "error");
    }
  };
  reader.readAsText(file, "utf-8");
}

function updateSaveButtonLabel() {
  const btn = document.getElementById("saveBtn");
  if (!btn) return;
  const inPlace = !!state.fileHandle;
  btn.querySelector("[data-save-label]")?.replaceChildren(
    document.createTextNode(inPlace ? "Save" : "Save TSV")
  );
  btn.title = inPlace
    ? `Save to ${state.fileName} (Ctrl+S)`
    : "Download TSV (Ctrl+S) — open via picker to enable in-place save";
}

function parseTSV(text) {
  // Strip BOM if any
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  const lines = text.split(/\r?\n/).filter(l => l.length > 0);
  if (lines.length < 1) throw new Error("Empty file");
  const header = lines[0].split("\t").map(s => s.trim());
  const items = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].split("\t");
    const obj = {};
    for (let c = 0; c < header.length; c++) {
      let v = (cells[c] ?? "").trim();
      const col = header[c];
      // Decode numeric bitflags (game files often store numeric form)
      if (col === "AntiFlags") v = decodeMask(v, ANTI_FLAGS);
      else if (col === "Flags") v = decodeMask(v, ITEM_FLAGS);
      else if (col === "WearFlags") v = decodeMask(v, WEAR_FLAGS);
      else if (col === "ImmuneFlags") v = decodeMask(v, IMMUNE_FLAGS);
      // Decode numeric Type/SubType
      else if (col === "Type") v = decodeIndex(v, ITEM_TYPES);
      else if (col === "SubType") {
        // Resolve later, after Type known. Keep raw for now.
        v = v;
      }
      else if (/^LimitType\d+$/.test(col)) v = decodeIndex(v, LIMIT_TYPES);
      else if (/^ApplyType\d+$/.test(col)) v = decodeIndex(v, APPLY_TYPES);
      obj[col] = v;
    }
    // Resolve SubType (depends on Type)
    if (obj.Type !== undefined && obj.SubType !== undefined) {
      const typeIdx = ITEM_TYPES.indexOf(obj.Type);
      const subList = ITEM_SUBTYPES[typeIdx];
      if (subList && /^\d+$/.test(obj.SubType)) {
        const n = parseInt(obj.SubType, 10);
        if (n >= 0 && n < subList.length) obj.SubType = subList[n];
      }
    }
    items.push(obj);
  }
  state.header = header;
  state.items = items;
  state.selectedIdx = items.length ? 0 : -1;
  state.dirty.clear();
}

// "ANTI_SELL | ANTI_DROP" or "768" or "NONE" -> "ANTI_SELL | ANTI_DROP"
function decodeMask(v, table) {
  if (!v || v === "NONE" || v === "0") return "NONE";
  if (/^\d+$/.test(v)) {
    const n = parseInt(v, 10);
    if (n === 0) return "NONE";
    const out = [];
    for (let i = 0; i < table.length; i++) {
      if (n & (1 << i)) out.push(table[i]);
    }
    return out.length ? out.join(" | ") : "NONE";
  }
  return v; // already symbolic
}

function encodeMaskNumeric(symbolic, table) {
  if (!symbolic || symbolic === "NONE") return 0;
  let n = 0;
  symbolic.split("|").map(s => s.trim()).forEach(s => {
    const idx = table.indexOf(s);
    if (idx >= 0) n |= (1 << idx);
  });
  return n;
}

function decodeIndex(v, table) {
  if (!v) return table[0];
  if (/^\d+$/.test(v)) {
    const n = parseInt(v, 10);
    return table[n] || v;
  }
  return v;
}

function serializeTSV() {
  const lines = [state.header.join("\t")];
  for (const it of state.items) {
    const row = state.header.map(col => {
      const v = it[col];
      return v === undefined || v === null ? "" : String(v);
    });
    lines.push(row.join("\t"));
  }
  return lines.join("\n");
}

async function saveFile(opts = {}) {
  const { silent = false } = opts;
  if (!state.items.length) { if (!silent) toast("Nothing to save", "info"); return; }
  const text = serializeTSV();

  // No handle yet (file was loaded via legacy <input> or drag&drop on a
  // browser that didn't expose getAsFileSystemHandle). If the FS Access
  // API is available, ask the user to bind a target file ONCE — every
  // subsequent save then writes in place without any dialog.
  if (!state.fileHandle && HAS_FS_ACCESS) {
    try {
      state.fileHandle = await window.showSaveFilePicker({
        suggestedName: state.fileName || "item_proto.txt",
        types: [{ description: "Item Proto", accept: { "text/plain": [".txt", ".tsv", ".csv"] } }]
      });
      state.fileName = state.fileHandle.name;
      await idbPutHandle(state.fileHandle);
      updateSaveButtonLabel();
      if (!silent) toast(`Bound to ${state.fileName} — future saves will write in place`, "info");
    } catch (err) {
      if (err && err.name === "AbortError") return; // user cancelled — do nothing
      console.warn("showSaveFilePicker failed:", err);
    }
  }

  // In-place save via File System Access API
  if (state.fileHandle) {
    try {
      const perm = await state.fileHandle.queryPermission?.({ mode: "readwrite" });
      if (perm !== "granted") {
        const ask = await state.fileHandle.requestPermission?.({ mode: "readwrite" });
        if (ask !== "granted") throw new Error("Write permission denied");
      }
      const writable = await state.fileHandle.createWritable();
      await writable.write(text);
      await writable.close();
      state.dirty.clear();
      renderList();
      if (!silent) toast(`Saved ${state.items.length} items → ${state.fileName}`, "success");
      return;
    } catch (err) {
      console.error(err);
      toast("In-place save failed: " + err.message + " — falling back to download", "error");
      // fall through to download path
    }
  }

  // Last-resort fallback (no FS Access API at all): trigger a download.
  const blob = new Blob([text], { type: "text/tab-separated-values;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = state.fileName || "item_proto.txt";
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
  state.dirty.clear();
  renderList();
  if (!silent) toast(`Downloaded ${state.items.length} items`, "success");
}

// ---------- Autosave ----------
function autosave() {
  try {
    localStorage.setItem(AUTOSAVE_KEY, JSON.stringify({
      header: state.header,
      items: state.items,
      fileName: state.fileName
    }));
  } catch (e) { /* quota; ignore */ }
}

function tryLoadAutosave() {
  try {
    const raw = localStorage.getItem(AUTOSAVE_KEY);
    if (!raw) return;
    const data = JSON.parse(raw);
    if (data && Array.isArray(data.items) && data.items.length) {
      state.header = data.header || [...COLUMNS];
      state.items = data.items;
      state.fileName = data.fileName || "item_proto.txt";
      state.selectedIdx = 0;
      toast(`Restored ${state.items.length} items from auto-save`, "info");
    }
  } catch (e) { /* corrupted; ignore */ }
}

// ---------- CRUD ----------
async function newItem() {
  const it = emptyItem();
  // ensure unique vnum (start above the highest existing one)
  const used = new Set(state.items.map(x => parseInt(x.Vnum, 10) || 0));
  const maxV = state.items.reduce((m, x) => Math.max(m, parseInt(x.Vnum, 10) || 0), 0);
  let v = Math.max(70000, maxV + 1);
  while (used.has(v)) v++;
  it.Vnum = String(v);
  it.Name = `new_item_${v}`;
  // Append AT THE VERY END of the array (which == end of TSV on save)
  const newLength = state.items.push(it);
  state.selectedIdx = newLength - 1;
  state.dirty.add(it.Vnum);
  console.log(`[newItem] appended vnum=${v} at index ${state.selectedIdx} / length=${state.items.length}`);
  rebuildFilter();
  // scroll the new row into view in the list
  setTimeout(() => {
    const list = document.getElementById("itemList");
    const sel = list.querySelector(".item-row.selected");
    if (sel) sel.scrollIntoView({ block: "nearest" });
  }, 0);
  renderEditor();
  autosave();
  await saveFile({ silent: true });
  toast(state.fileHandle
    ? `New item (vnum ${v}) appended & saved → ${state.fileName}`
    : `New item (vnum ${v}) appended at end`, "success");
}

async function duplicateItem() {
  if (state.selectedIdx < 0) return;
  const src = state.items[state.selectedIdx];
  const it = JSON.parse(JSON.stringify(src));
  const used = new Set(state.items.map(x => parseInt(x.Vnum, 10) || 0));
  let v = parseInt(src.Vnum, 10) + 1;
  while (used.has(v)) v++;
  it.Vnum = String(v);
  it.Name = src.Name + "_copy";
  // Append at the end (not next to source) so file order matches list order
  state.items.push(it);
  state.selectedIdx = state.items.length - 1;
  state.dirty.add(it.Vnum);
  rebuildFilter();
  setTimeout(() => {
    const list = document.getElementById("itemList");
    const sel = list.querySelector(".item-row.selected");
    if (sel) sel.scrollIntoView({ block: "nearest" });
  }, 0);
  renderEditor();
  autosave();
  await saveFile({ silent: true });
  toast(state.fileHandle
    ? `Duplicated as vnum ${v} & saved → ${state.fileName}`
    : `Duplicated as vnum ${v}`, "success");
}

function deleteItem() {
  if (state.selectedIdx < 0) return;
  const it = state.items[state.selectedIdx];
  showConfirm(`Delete item ${it.Vnum} — ${it.Name}?`, async () => {
    state.items.splice(state.selectedIdx, 1);
    if (state.selectedIdx >= state.items.length) state.selectedIdx = state.items.length - 1;
    rebuildFilter();
    renderEditor();
    autosave();
    if (state.fileHandle) {
      await saveFile({ silent: true });
      toast(`Deleted and saved → ${state.fileName}`, "success");
    } else {
      toast("Deleted", "success");
    }
  });
}

// ---------- Rendering ----------
function renderAll() {
  document.getElementById("welcome").style.display = state.items.length ? "none" : "";
  document.getElementById("workspace").style.display = state.items.length ? "" : "none";
  if (!state.items.length) return;
  populateTypeFilter();
  rebuildFilter();
  renderEditor();
  updateStatusBar();
}

function showWelcome() {
  document.getElementById("welcome").style.display = "";
  document.getElementById("workspace").style.display = "none";
}

function buildSidebarStaticUI() {
  const tf = document.getElementById("typeFilter");
  tf.innerHTML = `<option value="">All types</option>` +
    ITEM_TYPES.map(t => `<option value="${t}">${t}</option>`).join("");
}

function populateTypeFilter() {
  // already populated; just ensures it's there if user comes back
  const tf = document.getElementById("typeFilter");
  if (tf.options.length <= 1) buildSidebarStaticUI();
}

function rebuildFilter() {
  const search = state.search;
  const tf = state.typeFilter;
  state.filteredIdx = [];
  for (let i = 0; i < state.items.length; i++) {
    const it = state.items[i];
    if (tf && it.Type !== tf) continue;
    if (search) {
      const hay = (it.Vnum + " " + (it.Name || "")).toLowerCase();
      if (!hay.includes(search)) continue;
    }
    state.filteredIdx.push(i);
  }
  renderList();
  updateStatusBar();
}

function renderList() {
  const ul = document.getElementById("itemList");
  ul.innerHTML = "";
  const frag = document.createDocumentFragment();
  // limit render for perf — only first 1500 results, with a footer
  const max = 1500;
  const slice = state.filteredIdx.slice(0, max);
  for (const i of slice) {
    const it = state.items[i];
    const row = document.createElement("div");
    row.className = "item-row" + (i === state.selectedIdx ? " selected" : "") + (state.dirty.has(it.Vnum) ? " dirty" : "");
    const colorClass = TYPE_COLORS[it.Type] || TYPE_COLORS.ITEM_NONE;
    row.innerHTML = `
      <span class="vnum">${escapeHtml(it.Vnum)}</span>
      <span class="name">${escapeHtml(it.Name || "")}</span>
      <span class="type-badge ${colorClass}">${typeShort(it.Type)}</span>`;
    row.addEventListener("click", () => {
      state.selectedIdx = i;
      renderList();
      renderEditor();
    });
    frag.appendChild(row);
  }
  ul.appendChild(frag);
  if (state.filteredIdx.length > max) {
    const more = document.createElement("div");
    more.className = "px-3 py-2 text-xs text-slate-500";
    more.textContent = `+ ${state.filteredIdx.length - max} more (refine search)`;
    ul.appendChild(more);
  }
  document.getElementById("listCount").textContent =
    `${state.filteredIdx.length} / ${state.items.length}`;
}

function typeShort(t) {
  return (t || "ITEM_NONE").replace(/^ITEM_/, "");
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, m => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[m]));
}

function updateStatusBar() {
  document.getElementById("statusFile").textContent = state.fileName || "—";
  document.getElementById("statusDirty").textContent = state.dirty.size
    ? `${state.dirty.size} unsaved` : "saved";
  document.getElementById("statusDirty").className = state.dirty.size
    ? "text-amber-400 text-xs flex items-center gap-1" : "text-emerald-400 text-xs flex items-center gap-1";

  const modeEl = document.getElementById("statusMode");
  if (modeEl) {
    if (state.fileHandle) {
      modeEl.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>writable (in-place)`;
      modeEl.className = "text-emerald-400 text-xs flex items-center gap-1";
      modeEl.title = "Saves write directly to the bound file. No dialog.";
    } else if (HAS_FS_ACCESS) {
      modeEl.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-amber-400"></span>not bound — Ctrl+S to bind file`;
      modeEl.className = "text-amber-400 text-xs flex items-center gap-1 cursor-pointer";
      modeEl.title = "Click or press Ctrl+S to choose your item_proto.txt once. Subsequent saves will be in-place.";
      modeEl.onclick = () => saveFile();
    } else {
      modeEl.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-rose-400"></span>download mode (FS API unavailable)`;
      modeEl.className = "text-rose-400 text-xs flex items-center gap-1";
      modeEl.title = "Your browser does not expose the File System Access API. Brave: enable brave://flags/#file-system-access-api, or use Chrome/Edge.";
    }
  }
}

// ---------- Editor ----------
function renderEditor() {
  const editor = document.getElementById("editor");
  if (state.selectedIdx < 0 || !state.items[state.selectedIdx]) {
    editor.innerHTML = `<div class="empty"><span class="text-3xl">⚒️</span><span>Select an item or create a new one</span></div>`;
    refreshWikiTooltip();
    return;
  }
  const it = state.items[state.selectedIdx];
  const typeIdx = ITEM_TYPES.indexOf(it.Type);
  const subList = ITEM_SUBTYPES[typeIdx] || [];
  const valueLabels = computeValueLabels(it.Type, it.SubType);

  const chevron = `<svg class="chevron" width="14" height="14" viewBox="0 0 20 20" fill="currentColor"><path d="M5.23 7.21a.75.75 0 011.06.02L10 11.06l3.71-3.83a.75.75 0 111.08 1.04l-4.25 4.39a.75.75 0 01-1.08 0L5.21 8.27a.75.75 0 01.02-1.06z"/></svg>`;

  editor.innerHTML = `
    <!-- Identity + Economy combined on a single row -->
    <section class="m2-section" data-section="identity">
      <header class="m2-section-header"><h3>● Identity & Economy</h3>${chevron}</header>
      <div class="m2-section-body grid grid-cols-24 gap-2">
        <div class="col-span-3"><label class="m2-label">Vnum</label>
          <input class="m2-input" data-field="Vnum" type="text" value="${escapeHtml(it.Vnum)}"></div>
        <div class="col-span-7"><label class="m2-label">Name</label>
          <input class="m2-input" data-field="Name" type="text" value="${escapeHtml(it.Name || '')}"></div>
        <div class="col-span-5"><label class="m2-label">Type</label>
          <select class="m2-select" data-field="Type">
            ${ITEM_TYPES.map(t => `<option value="${t}" ${t === it.Type ? "selected" : ""}>${t}</option>`).join("")}
          </select></div>
        <div class="col-span-7"><label class="m2-label">SubType</label>
          ${subList.length
            ? `<select class="m2-select" data-field="SubType">
                ${subList.map((s, i) => `<option value="${s}" ${s === it.SubType ? "selected" : ""}>${i} — ${s}</option>`).join("")}
               </select>`
            : `<input class="m2-input" data-field="SubType" type="text" value="${escapeHtml(it.SubType || '0')}">`}</div>
        <div class="col-span-2"><label class="m2-label">Size</label>
          <input class="m2-input" data-field="Size" type="number" min="1" value="${escapeHtml(it.Size || '1')}"></div>

        <div class="col-span-3"><label class="m2-label">Gold</label>
          <input class="m2-input" data-field="Gold" type="number" value="${escapeHtml(it.Gold || '0')}"></div>
        <div class="col-span-3"><label class="m2-label">Shop price</label>
          <input class="m2-input" data-field="ShopBuyPrice" type="number" value="${escapeHtml(it.ShopBuyPrice || '0')}"></div>
        <div class="col-span-3"><label class="m2-label">Refined Vnum</label>
          <input class="m2-input" data-field="RefinedVnum" type="number" value="${escapeHtml(it.RefinedVnum || '0')}"></div>
        <div class="col-span-2"><label class="m2-label">RefineSet</label>
          <input class="m2-input" data-field="RefineSet" type="number" value="${escapeHtml(it.RefineSet || '0')}"></div>
        <div class="col-span-3"><label class="m2-label">Alter→Magic%</label>
          <input class="m2-input" data-field="AlterToMagicItemPercent" type="number" value="${escapeHtml(it.AlterToMagicItemPercent || '0')}"></div>
        <div class="col-span-2"><label class="m2-label">Specular</label>
          <input class="m2-input" data-field="Specular" type="number" value="${escapeHtml(it.Specular || '0')}"></div>
        <div class="col-span-4"><label class="m2-label">Gain Socket %</label>
          <input class="m2-input" data-field="GainSocketPercent" type="number" value="${escapeHtml(it.GainSocketPercent || '0')}"></div>
        <div class="col-span-4"><label class="m2-label">AddonType</label>
          <input class="m2-input" data-field="AddonType" type="number" value="${escapeHtml(it.AddonType || '0')}"></div>
      </div>
    </section>

    <!-- Limits + Values inline -->
    <section class="m2-section" data-section="limvals">
      <header class="m2-section-header"><h3>● Limits & Values 0-5 ${valueLabels.context ? `<span class="text-slate-500 text-[10px] ml-2 normal-case tracking-normal">(${valueLabels.context})</span>` : ''}</h3>${chevron}</header>
      <div class="m2-section-body space-y-2">
        <div class="grid grid-cols-12 gap-2 items-end">
          ${[0,1].map(i => `
            <div class="col-span-3"><label class="m2-label">Limit${i}</label>
              <select class="m2-select" data-field="LimitType${i}">
                ${LIMIT_TYPES.map(t => `<option value="${t}" ${t === it["LimitType"+i] ? "selected" : ""}>${t}</option>`).join("")}
              </select></div>
            <div class="col-span-3"><label class="m2-label">Limit${i} val</label>
              <input class="m2-input" data-field="LimitValue${i}" type="number" value="${escapeHtml(it["LimitValue"+i] || '0')}"></div>
          `).join("")}
        </div>
        <div class="grid grid-cols-6 gap-2">
          ${valueLabels.labels.map((lbl, i) => `
            <div>
              <label class="m2-label flex items-center gap-1">
                <span class="text-slate-500 font-mono">v${i}</span>
                <span class="truncate">${escapeHtml(lbl)}</span>
              </label>
              <input class="m2-input" data-field="Value${i}" type="number" value="${escapeHtml(it["Value"+i] || '0')}">
            </div>`).join("")}
        </div>
        <div data-stat-preview class="pt-1">${renderStatPreview(it)}</div>
      </div>
    </section>

    <!-- Apply Bonuses (2 columns) -->
    <section class="m2-section" data-section="apply">
      <header class="m2-section-header"><h3>● Apply Bonuses</h3>${chevron}</header>
      <div class="m2-section-body grid grid-cols-2 gap-x-4 gap-y-2">
        ${[0,1,2,3].map(i => `
          <div class="grid grid-cols-12 gap-2 items-end">
            <div class="col-span-1 text-center text-xs text-slate-500 font-mono pb-2">#${i}</div>
            <div class="col-span-7">
              <label class="m2-label">Apply${i}</label>
              ${comboBox(`ApplyType${i}`, it["ApplyType"+i] || "APPLY_NONE", APPLY_TYPES)}
            </div>
            <div class="col-span-4"><label class="m2-label">Value</label>
              <input class="m2-input" data-field="ApplyValue${i}" type="number" value="${escapeHtml(it["ApplyValue"+i] || '0')}">
            </div>
          </div>`).join("")}
      </div>
    </section>

    <!-- Flags (2x2 grid of panels) -->
    <section class="m2-section" data-section="flags">
      <header class="m2-section-header"><h3>● Flags & Restrictions</h3>${chevron}</header>
      <div class="m2-section-body grid grid-cols-2 gap-4">
        ${flagBlock("AntiFlags",   it.AntiFlags,   ANTI_FLAGS,   "Class & action restrictions")}
        ${flagBlock("WearFlags",   it.WearFlags,   WEAR_FLAGS,   "Equip slot(s)")}
        ${flagBlock("Flags",       it.Flags,       ITEM_FLAGS,   "Item behavior flags")}
        ${flagBlock("ImmuneFlags", it.ImmuneFlags, IMMUNE_FLAGS, "Status immunities granted")}
      </div>
    </section>
  `;

  bindEditorEvents();
  bindSectionToggles();
  refreshWikiTooltip();
}

function flagBlock(field, current, table, hint) {
  const set = new Set((current || "").split("|").map(s => s.trim()).filter(s => s && s !== "NONE"));
  const numeric = encodeMaskNumeric(current || "NONE", table);
  return `
    <div data-flag-block="${field}">
      <div class="flex items-center justify-between mb-2">
        <label class="m2-label !mb-0">${field}</label>
        <div class="flex items-center gap-2">
          <span class="mask-pill" title="Numeric mask used by the binary game proto">0x${numeric.toString(16).toUpperCase()} <span class="text-slate-500">(${numeric})</span></span>
          <button class="m2-btn m2-btn-ghost text-[11px] py-0.5 px-1.5" data-clear-flag="${field}">Clear</button>
        </div>
      </div>
      <div class="flag-grid">
        ${table.map(name => `
          <label class="flag-chip ${set.has(name) ? 'active' : ''}">
            <input type="checkbox" data-flag="${field}" data-flag-name="${name}" ${set.has(name) ? 'checked' : ''}>
            <span>${name}</span>
          </label>`).join("")}
      </div>
      <p class="m2-help">${hint}</p>
    </div>`;
}

function comboBox(field, value, options) {
  // searchable combobox for very long lists (APPLY_TYPES ~250 entries)
  return `
    <div class="combo" data-combo="${field}">
      <input class="m2-input" type="text" data-combo-input="${field}" data-field="${field}" value="${escapeHtml(value)}" autocomplete="off" spellcheck="false">
      <div class="combo-list" data-combo-list="${field}">
        ${options.map((o, i) => `<div class="combo-item" data-combo-option="${o}"><span class="idx">${String(i).padStart(3, ' ')}</span>${o}</div>`).join("")}
      </div>
    </div>`;
}

// ---------- Wiki-style in-game tooltip ----------
// Reproduces the look & info hierarchy of the classic Metin2 item tooltip:
//   • Item name (gold)
//   • From level X
//   • Attack Value / Magical Attack Value (weapons)
//   • Defense / Magic Defense (armor)
//   • Each Apply bonus humanized ("Strong against Devils +12%")
//   • [Wearable]
//   • Allowed classes (deduced from AntiFlags)

const APPLY_DISPLAY = {
  APPLY_NONE: null,
  APPLY_MAX_HP: ["Max HP", "+", ""],
  APPLY_MAX_SP: ["Max MP", "+", ""],
  APPLY_MAX_HP_PCT: ["Max HP", "+", "%"],
  APPLY_MAX_SP_PCT: ["Max MP", "+", "%"],
  APPLY_MAX_STAMINA: ["Max Stamina", "+", ""],
  APPLY_CON: ["Vitality", "+", ""],
  APPLY_INT: ["Intelligence", "+", ""],
  APPLY_STR: ["Strength", "+", ""],
  APPLY_DEX: ["Dexterity", "+", ""],
  APPLY_ATT_SPEED: ["Attack Speed", "+", "%"],
  APPLY_MOV_SPEED: ["Movement Speed", "+", "%"],
  APPLY_CAST_SPEED: ["Cast Speed", "+", "%"],
  APPLY_HP_REGEN: ["HP Regeneration", "+", "%"],
  APPLY_SP_REGEN: ["MP Regeneration", "+", "%"],
  APPLY_POISON_PCT: ["Poison", "+", "%"],
  APPLY_STUN_PCT: ["Stun", "+", "%"],
  APPLY_SLOW_PCT: ["Slow", "+", "%"],
  APPLY_CRITICAL_PCT: ["Critical Hit", "+", "%"],
  APPLY_PENETRATE_PCT: ["Piercing Hit", "+", "%"],
  APPLY_ATTBONUS_HUMAN: ["Strong against Humans", "+", "%"],
  APPLY_ATTBONUS_ANIMAL: ["Strong against Animals", "+", "%"],
  APPLY_ATTBONUS_ORC: ["Strong against Orcs", "+", "%"],
  APPLY_ATTBONUS_MILGYO: ["Strong against Mystics", "+", "%"],
  APPLY_ATTBONUS_UNDEAD: ["Strong against Undead", "+", "%"],
  APPLY_ATTBONUS_DEVIL: ["Strong against Devils", "+", "%"],
  APPLY_ATTBONUS_MONSTER: ["Strong against Monsters", "+", "%"],
  APPLY_ATTBONUS_WARRIOR: ["Strong against Warrior", "+", "%"],
  APPLY_ATTBONUS_ASSASSIN: ["Strong against Ninja", "+", "%"],
  APPLY_ATTBONUS_SURA: ["Strong against Sura", "+", "%"],
  APPLY_ATTBONUS_SHAMAN: ["Strong against Shaman", "+", "%"],
  APPLY_ATTBONUS_WOLFMAN: ["Strong against Lycan", "+", "%"],
  APPLY_ATTBONUS_BOSS: ["Strong against Bosses", "+", "%"],
  APPLY_ATTBONUS_METIN: ["Strong against Metin Stones", "+", "%"],
  APPLY_STEAL_HP: ["Steal HP", "+", "%"],
  APPLY_STEAL_SP: ["Steal MP", "+", "%"],
  APPLY_MANA_BURN_PCT: ["Mana Burn", "+", "%"],
  APPLY_DAMAGE_SP_RECOVER: ["MP recover when hit", "+", "%"],
  APPLY_BLOCK: ["Block Melee", "+", "%"],
  APPLY_DODGE: ["Dodge Arrows", "+", "%"],
  APPLY_RESIST_SWORD: ["Sword Defense", "+", "%"],
  APPLY_RESIST_TWOHAND: ["Two-handed Defense", "+", "%"],
  APPLY_RESIST_DAGGER: ["Dagger Defense", "+", "%"],
  APPLY_RESIST_BELL: ["Bell Defense", "+", "%"],
  APPLY_RESIST_FAN: ["Fan Defense", "+", "%"],
  APPLY_RESIST_BOW: ["Arrow Defense", "+", "%"],
  APPLY_RESIST_CLAW: ["Claw Defense", "+", "%"],
  APPLY_RESIST_FIRE: ["Fire Resist", "+", "%"],
  APPLY_RESIST_ICE: ["Ice Resist", "+", "%"],
  APPLY_RESIST_EARTH: ["Earth Resist", "+", "%"],
  APPLY_RESIST_DARK: ["Darkness Resist", "+", "%"],
  APPLY_RESIST_ELEC: ["Lightning Resist", "+", "%"],
  APPLY_RESIST_MAGIC: ["Magic Resist", "+", "%"],
  APPLY_RESIST_WIND: ["Wind Resist", "+", "%"],
  APPLY_RESIST_HUMAN: ["Defense against Humans", "+", "%"],
  APPLY_RESIST_WARRIOR: ["Defense against Warrior", "+", "%"],
  APPLY_RESIST_ASSASSIN: ["Defense against Ninja", "+", "%"],
  APPLY_RESIST_SURA: ["Defense against Sura", "+", "%"],
  APPLY_RESIST_SHAMAN: ["Defense against Shaman", "+", "%"],
  APPLY_RESIST_WOLFMAN: ["Defense against Lycan", "+", "%"],
  APPLY_RESIST_BOSS: ["Defense against Bosses", "+", "%"],
  APPLY_REFLECT_MELEE: ["Reflect Melee", "+", "%"],
  APPLY_REFLECT_CURSE: ["Reflect Curse", "+", "%"],
  APPLY_POISON_REDUCE: ["Poison Resist", "+", "%"],
  APPLY_BLEEDING_REDUCE: ["Bleeding Resist", "+", "%"],
  APPLY_BLEEDING_PCT: ["Bleeding", "+", "%"],
  APPLY_KILL_HP_RECOVER: ["HP recover on kill", "+", "%"],
  APPLY_KILL_SP_RECOVER: ["MP recover on kill", "+", "%"],
  APPLY_EXP_DOUBLE_BONUS: ["EXP", "+", "%"],
  APPLY_GOLD_DOUBLE_BONUS: ["Yang drop", "+", "%"],
  APPLY_ITEM_DROP_BONUS: ["Item drop", "+", "%"],
  APPLY_POTION_BONUS: ["Potion effect", "+", "%"],
  APPLY_IMMUNE_STUN: ["Stun Immunity", "+", "%"],
  APPLY_IMMUNE_SLOW: ["Slow Immunity", "+", "%"],
  APPLY_IMMUNE_FALL: ["Knockdown Immunity", "+", "%"],
  APPLY_BOW_DISTANCE: ["Bow range", "+", ""],
  APPLY_ATT_GRADE_BONUS: ["Attack Value", "+", ""],
  APPLY_DEF_GRADE_BONUS: ["Defense Value", "+", ""],
  APPLY_MAGIC_ATT_GRADE: ["Magic Attack Value", "+", ""],
  APPLY_MAGIC_DEF_GRADE: ["Magic Defense Value", "+", ""],
  APPLY_CURSE_PCT: ["Curse", "+", "%"],
  APPLY_SKILL_DAMAGE_BONUS: ["Skill Damage", "+", "%"],
  APPLY_NORMAL_HIT_DAMAGE_BONUS: ["Average Damage", "+", "%"],
  APPLY_SKILL_DEFEND_BONUS: ["Skill Damage Defense", "+", "%"],
  APPLY_NORMAL_HIT_DEFEND_BONUS: ["Average Damage Defense", "+", "%"],
  APPLY_ANTI_CRITICAL_PCT: ["Critical Resist", "+", "%"],
  APPLY_ANTI_PENETRATE_PCT: ["Piercing Resist", "+", "%"],
  APPLY_ENERGY: ["Energy", "+", ""],
  APPLY_DEF_GRADE: ["Defense", "+", ""],
  APPLY_MOUNT: ["Mount", "vnum ", ""],
  APPLY_INVINCIBLE: ["Invincibility", "", ""]
};

function humanizeApply(apply, value) {
  if (!apply || apply === "APPLY_NONE" || !value) return null;
  const map = APPLY_DISPLAY[apply];
  if (map) {
    const [label, pre, suf] = map;
    return `${label} ${pre}${value}${suf}`;
  }
  // Fallback: humanize unknown bonus
  const pretty = apply.replace(/^APPLY_/, "").replace(/_/g, " ").toLowerCase()
                      .replace(/\b\w/g, c => c.toUpperCase());
  return `${pretty} +${value}`;
}

const CLASS_FLAG_MAP = [
  { flag: "ANTI_MUSA",     name: "Warrior" },
  { flag: "ANTI_ASSASSIN", name: "Ninja"   },
  { flag: "ANTI_SURA",     name: "Sura"    },
  { flag: "ANTI_MUDANG",   name: "Shaman"  },
  { flag: "ANTI_WOLFMAN",  name: "Lycan"   }
];

function allowedClasses(antiFlagsStr) {
  const set = new Set((antiFlagsStr || "").split("|").map(s => s.trim()));
  return CLASS_FLAG_MAP.filter(c => !set.has(c.flag)).map(c => c.name);
}

function buildTooltipHTML(it) {
  if (!it) return `<div class="wt-empty">No item selected</div>`;
  const n = k => parseInt(it["Value"+k] || "0", 10) || 0;
  const t = it.Type;
  const lines = [];

  // Title
  lines.push(`<div class="wt-title">${escapeHtml(it.Name || "Unnamed")}</div>`);

  // Level / Limits
  for (const i of [0, 1]) {
    const lt = it["LimitType"+i];
    const lv = parseInt(it["LimitValue"+i] || "0", 10);
    if (!lt || lt === "LIMIT_NONE" || !lv) continue;
    if (lt === "LEVEL")        lines.push(`<div class="wt-line wt-meta">From level: ${lv}</div>`);
    else if (lt === "STR")     lines.push(`<div class="wt-line wt-meta">Strength: ${lv}</div>`);
    else if (lt === "DEX")     lines.push(`<div class="wt-line wt-meta">Dexterity: ${lv}</div>`);
    else if (lt === "INT")     lines.push(`<div class="wt-line wt-meta">Intelligence: ${lv}</div>`);
    else if (lt === "CON")     lines.push(`<div class="wt-line wt-meta">Vitality: ${lv}</div>`);
    else if (lt === "REAL_TIME") lines.push(`<div class="wt-line wt-meta">Time limit: ${lv}s</div>`);
    else lines.push(`<div class="wt-line wt-meta">${lt}: ${lv}</div>`);
  }

  // Type-specific stats
  if (t === "ITEM_WEAPON") {
    const refine = n(5);
    const minP = n(1) + refine, maxP = n(2) + refine;
    const minM = n(3) + refine, maxM = n(4) + refine;
    lines.push(`<div class="wt-line">Attack Value ${minP} - ${maxP}</div>`);
    lines.push(`<div class="wt-line">Magical Attack Value ${minM} - ${maxM}</div>`);
  } else if (t === "ITEM_ARMOR" || t === "ITEM_BELT") {
    const def = n(1), mdef = n(5);
    if (def)  lines.push(`<div class="wt-line">Defense ${def}</div>`);
    if (mdef) lines.push(`<div class="wt-line">Magic Defense ${mdef}</div>`);
  } else if (t === "ITEM_RING") {
    const minP = n(0), maxP = n(1), minM = n(2), maxM = n(3);
    if (minP || maxP) lines.push(`<div class="wt-line">Attack Value ${minP} - ${maxP}</div>`);
    if (minM || maxM) lines.push(`<div class="wt-line">Magical Attack Value ${minM} - ${maxM}</div>`);
  }

  // Apply bonuses
  for (let i = 0; i < 4; i++) {
    const line = humanizeApply(it["ApplyType"+i], parseInt(it["ApplyValue"+i] || "0", 10));
    if (line) lines.push(`<div class="wt-line wt-bonus">${escapeHtml(line)}</div>`);
  }

  // Wearable + classes
  const wear = (it.WearFlags || "").trim();
  if (wear && wear !== "NONE") {
    lines.push(`<div class="wt-sep"></div>`);
    lines.push(`<div class="wt-wearable">[ Wearable ]</div>`);
    const classes = allowedClasses(it.AntiFlags);
    if (classes.length && classes.length < CLASS_FLAG_MAP.length + 1) {
      lines.push(`<div class="wt-classes">${classes.join(" ")}</div>`);
    }
  }

  return lines.join("");
}

function refreshWikiTooltip() {
  const tip = document.getElementById("wikiTip");
  if (!tip) return;
  const it = state.items[state.selectedIdx];
  tip.innerHTML = `<span class="wt-handle" title="Hide">×</span>` + buildTooltipHTML(it);
  tip.querySelector(".wt-handle").addEventListener("click", toggleWikiTip);
}

function toggleWikiTip() {
  const tip = document.getElementById("wikiTip");
  const btn = document.getElementById("wikiTipBtn");
  if (!tip) return;
  const hidden = tip.classList.toggle("hidden");
  if (btn) btn.classList.toggle("opacity-50", hidden);
  try { localStorage.setItem("metin2_wiki_tip_hidden", hidden ? "1" : "0"); } catch (e) {}
}

// ---------- Live computed stat preview ----------
// Renders an in-game-tooltip-style summary based on the type/subtype:
//   WEAPON  → Atk (v1+v5)–(v2+v5)  &  Magic Atk v3–v4
//   ARMOR   → Defense v1  &  Magic Defense v5
//   POTION  → HP +v0 / SP +v1 / HP %v2 / SP %v3 / Duration v4
//   METIN   → 3 socket bonuses with their resolved Apply names
function renderStatPreview(it) {
  const n = k => parseInt(it["Value"+k] || "0", 10) || 0;
  const t = it.Type;
  const st = it.SubType;
  // Static class lookup — Tailwind JIT only emits classes that appear
  // verbatim in source. Composing class names with template literals
  // (e.g. `bg-${color}-500/10`) is the classic JIT-CDN miss; some pills
  // would render unstyled and look invisible.
  const PILL_CLASSES = {
    rose:    "inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-rose-500/40 bg-rose-500/15 text-rose-200 text-[11px] font-medium",
    sky:     "inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-sky-500/40 bg-sky-500/15 text-sky-200 text-[11px] font-medium",
    violet:  "inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-violet-500/40 bg-violet-500/15 text-violet-200 text-[11px] font-medium",
    amber:   "inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-amber-500/40 bg-amber-500/15 text-amber-200 text-[11px] font-medium",
    emerald: "inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-emerald-500/40 bg-emerald-500/15 text-emerald-200 text-[11px] font-medium",
    stone:   "inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-stone-500/40 bg-stone-500/15 text-stone-200 text-[11px] font-medium"
  };
  const pill = (label, value, color = "amber") => `
    <span class="${PILL_CLASSES[color] || PILL_CLASSES.amber}">
      <span class="opacity-70">${label}</span>
      <span class="font-mono">${value}</span>
    </span>`;
  const wrap = (inner) => `<div class="flex flex-wrap gap-1.5 pt-1.5 border-t border-m2border/60">${inner}</div>`;

  if (t === "ITEM_WEAPON") {
    const refine = n(5);
    const minP = n(1) + refine, maxP = n(2) + refine;
    const minM = n(3) + refine, maxM = n(4) + refine;
    const magicPct = n(0);
    const parts = [];
    parts.push(pill("⚔ Atk", `${minP}–${maxP}` + (refine ? ` <span class="opacity-60">(+${refine})</span>` : ""), "rose"));
    parts.push(pill("✦ M.Atk", `${minM}–${maxM}` + (refine ? ` <span class="opacity-60">(+${refine})</span>` : ""), "sky"));
    if (magicPct) parts.push(pill("Magic %", `${magicPct}%`, "violet"));
    if (refine)   parts.push(pill("Refine bonus", `+${refine}`, "amber"));
    return wrap(parts.join(""));
  }
  if (t === "ITEM_ARMOR" || t === "ITEM_BELT") {
    const def = n(1), mdef = n(5);
    const parts = [
      pill("🛡 Def",   def,  "sky"),
      pill("✦ M.Def", mdef, "violet")
    ];
    return wrap(parts.join(""));
  }
  if (t === "ITEM_RING") {
    const minP = n(0), maxP = n(1), minM = n(2), maxM = n(3);
    const parts = [
      pill("⚔ Atk",   `${minP}–${maxP}`, "rose"),
      pill("✦ M.Atk", `${minM}–${maxM}`, "sky")
    ];
    return wrap(parts.join(""));
  }
  if (t === "ITEM_USE" && (st === "USE_POTION" || st === "USE_POTION_NODELAY")) {
    const hp = n(0), sp = n(1), hpPct = n(2), spPct = n(3), dur = n(4);
    const parts = [];
    if (hp)    parts.push(pill("♥ HP",  `+${hp}`,    "emerald"));
    if (sp)    parts.push(pill("✦ SP",  `+${sp}`,    "sky"));
    if (hpPct) parts.push(pill("♥ HP %", `+${hpPct}%`, "emerald"));
    if (spPct) parts.push(pill("✦ SP %", `+${spPct}%`, "sky"));
    if (dur)   parts.push(pill("⏱ Duration", `${dur}s`, "amber"));
    return parts.length ? wrap(parts.join("")) : "";
  }
  if (t === "ITEM_USE" && st === "USE_POTION_CONTINUE") {
    const hp = n(0), sp = n(1), hpPct = n(2), spPct = n(3), dur = n(4), tick = n(5);
    const parts = [];
    if (hp)    parts.push(pill("♥ HP/tick",  `+${hp}`,    "emerald"));
    if (sp)    parts.push(pill("✦ SP/tick",  `+${sp}`,    "sky"));
    if (hpPct) parts.push(pill("♥ HP%/tick", `+${hpPct}%`, "emerald"));
    if (spPct) parts.push(pill("✦ SP%/tick", `+${spPct}%`, "sky"));
    if (dur)   parts.push(pill("⏱ Duration", `${dur}s`,  "amber"));
    if (tick)  parts.push(pill("⏱ Interval", `${tick}s`, "stone"));
    return parts.length ? wrap(parts.join("")) : "";
  }
  if (t === "ITEM_METIN") {
    const slots = [[0,1],[2,3],[4,5]].map(([ti, vi]) => {
      const apply = APPLY_TYPES[n(ti)] || `#${n(ti)}`;
      const val = n(vi);
      return n(ti) ? pill(apply.replace(/^APPLY_/, ""), val, "rose") : null;
    }).filter(Boolean);
    return slots.length ? wrap(slots.join("")) : "";
  }
  return "";
}

function computeValueLabels(type, subType) {
  // Try the most specific key first
  if (subType && VALUE_HINTS[subType]) return { labels: VALUE_HINTS[subType], context: subType };
  // Try a "WEAPON" group key
  if (type === "ITEM_WEAPON") return { labels: VALUE_HINTS.WEAPON, context: "weapon" };
  if (type && VALUE_HINTS[type]) return { labels: VALUE_HINTS[type], context: type };
  return { labels: VALUE_HINTS.default, context: "" };
}

// ---------- Editor event binding ----------
function bindEditorEvents() {
  const editor = document.getElementById("editor");
  // simple fields
  editor.querySelectorAll("[data-field]").forEach(el => {
    if (el.dataset.combo !== undefined || el.hasAttribute("data-combo-input")) return; // handled below
    const handler = () => {
      const it = state.items[state.selectedIdx];
      const field = el.dataset.field;
      const oldVnum = it.Vnum;
      it[field] = el.value;
      if (field === "Type") {
        // when Type changes, reset SubType to first valid
        const idx = ITEM_TYPES.indexOf(el.value);
        const subList = ITEM_SUBTYPES[idx];
        if (subList && subList.length) it.SubType = subList[0];
        else it.SubType = "0";
        markDirtyAndRefresh(oldVnum, it);
        renderEditor(); // SubType selector & value labels need rebuild
        return;
      }
      if (field === "SubType") {
        renderEditor(); // value labels may change
        markDirtyAndRefresh(oldVnum, it);
        return;
      }
      markDirtyAndRefresh(oldVnum, it);
      if (field === "Vnum" || field === "Name") renderList();
      // Live-refresh stat preview without full re-render (keeps focus)
      if (/^Value[0-5]$/.test(field)) {
        const previewEl = document.querySelector("[data-stat-preview]");
        if (previewEl) previewEl.innerHTML = renderStatPreview(it);
      }
      refreshWikiTooltip();
    };
    el.addEventListener("input", handler);
    el.addEventListener("change", handler);
  });

  // Flag chips
  editor.querySelectorAll('input[type="checkbox"][data-flag]').forEach(cb => {
    cb.addEventListener("change", () => {
      const field = cb.dataset.flag;
      const it = state.items[state.selectedIdx];
      const block = editor.querySelector(`[data-flag-block="${field}"]`);
      const checked = [...block.querySelectorAll('input[type="checkbox"]:checked')]
                        .map(c => c.dataset.flagName);
      it[field] = checked.length ? checked.join(" | ") : "NONE";
      // Update mask pill & active classes
      const table = ({ AntiFlags: ANTI_FLAGS, Flags: ITEM_FLAGS, WearFlags: WEAR_FLAGS, ImmuneFlags: IMMUNE_FLAGS })[field];
      const numeric = encodeMaskNumeric(it[field], table);
      block.querySelector(".mask-pill").innerHTML = `0x${numeric.toString(16).toUpperCase()} <span class="text-slate-500">(${numeric})</span>`;
      block.querySelectorAll(".flag-chip").forEach(chip => {
        const c = chip.querySelector("input");
        chip.classList.toggle("active", c.checked);
      });
      markDirtyAndRefresh(it.Vnum, it);
      refreshWikiTooltip();
    });
  });
  editor.querySelectorAll("[data-clear-flag]").forEach(btn => {
    btn.addEventListener("click", () => {
      const field = btn.dataset.clearFlag;
      const it = state.items[state.selectedIdx];
      it[field] = "NONE";
      renderEditor();
      markDirtyAndRefresh(it.Vnum, it);
    });
  });

  // Comboboxes
  editor.querySelectorAll(".combo").forEach(combo => {
    const field = combo.dataset.combo;
    const input = combo.querySelector("input");
    const list = combo.querySelector(".combo-list");
    const items = [...list.querySelectorAll(".combo-item")];

    const filter = () => {
      const q = input.value.toLowerCase();
      let firstVisible = null;
      items.forEach(li => {
        const match = li.dataset.comboOption.toLowerCase().includes(q);
        li.style.display = match ? "" : "none";
        if (match && !firstVisible) firstVisible = li;
      });
      items.forEach(li => li.classList.remove("active"));
      if (firstVisible) firstVisible.classList.add("active");
    };

    // position:fixed list — must be placed relative to viewport AND
    // re-positioned on scroll/resize while open.
    const positionList = () => {
      const r = input.getBoundingClientRect();
      const spaceBelow = window.innerHeight - r.bottom;
      const listH = Math.min(280, list.scrollHeight || 280);
      const openUp = spaceBelow < listH + 8 && r.top > listH + 8;
      list.style.left = `${r.left}px`;
      list.style.width = `${r.width}px`;
      if (openUp) {
        list.style.top = `${r.top - listH - 4}px`;
      } else {
        list.style.top = `${r.bottom + 4}px`;
      }
    };

    let scrollHandler = null;
    const open = () => {
      combo.classList.add("open");
      positionList();
      // re-position on any scroll/resize while open
      scrollHandler = () => positionList();
      window.addEventListener("scroll", scrollHandler, true);
      window.addEventListener("resize", scrollHandler);
    };
    const close = () => {
      combo.classList.remove("open");
      if (scrollHandler) {
        window.removeEventListener("scroll", scrollHandler, true);
        window.removeEventListener("resize", scrollHandler);
        scrollHandler = null;
      }
    };

    input.addEventListener("focus", () => { open(); filter(); });
    input.addEventListener("input", () => {
      open();
      filter();
      positionList();
      // store as raw text (may not be a valid enum until they pick one)
      const it = state.items[state.selectedIdx];
      it[field] = input.value;
      markDirtyAndRefresh(it.Vnum, it);
      refreshWikiTooltip();
    });
    input.addEventListener("keydown", e => {
      const visible = items.filter(li => li.style.display !== "none");
      const activeIdx = visible.findIndex(li => li.classList.contains("active"));
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (activeIdx >= 0) visible[activeIdx].classList.remove("active");
        const n = visible[Math.min(activeIdx + 1, visible.length - 1)];
        if (n) { n.classList.add("active"); n.scrollIntoView({ block: "nearest" }); }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (activeIdx >= 0) visible[activeIdx].classList.remove("active");
        const n = visible[Math.max(activeIdx - 1, 0)];
        if (n) { n.classList.add("active"); n.scrollIntoView({ block: "nearest" }); }
      } else if (e.key === "Enter") {
        e.preventDefault();
        const sel = visible[activeIdx >= 0 ? activeIdx : 0];
        if (sel) {
          input.value = sel.dataset.comboOption;
          const it = state.items[state.selectedIdx];
          it[field] = input.value;
          markDirtyAndRefresh(it.Vnum, it);
          close();
        }
      } else if (e.key === "Escape") {
        close();
      }
    });
    items.forEach(li => {
      li.addEventListener("mousedown", e => {
        e.preventDefault();
        input.value = li.dataset.comboOption;
        const it = state.items[state.selectedIdx];
        it[field] = input.value;
        markDirtyAndRefresh(it.Vnum, it);
        close();
      });
    });
    input.addEventListener("blur", () => {
      // Defer so a click on a list item still registers via mousedown
      setTimeout(() => close(), 120);
    });
    document.addEventListener("click", e => {
      if (!combo.contains(e.target) && !list.contains(e.target)) close();
    });
  });
}

function bindSectionToggles() {
  document.querySelectorAll(".m2-section-header").forEach(h => {
    h.addEventListener("click", () => h.parentElement.classList.toggle("collapsed"));
  });
}

function markDirtyAndRefresh(oldVnum, it) {
  // If Vnum changed, transfer dirty marker
  if (oldVnum && oldVnum !== it.Vnum) state.dirty.delete(oldVnum);
  state.dirty.add(it.Vnum);
  updateStatusBar();
  autosave();
  // refresh just the row in the list quickly
  const ul = document.getElementById("itemList");
  // cheap: re-render list to update name/badge/dirty marker
  renderList();
}

// ---------- Toasts & confirm ----------
function toast(msg, kind = "info") {
  const stack = document.getElementById("toastStack");
  const t = document.createElement("div");
  t.className = `toast ${kind}`;
  t.textContent = msg;
  stack.appendChild(t);
  setTimeout(() => {
    t.style.transition = "opacity .2s, transform .2s";
    t.style.opacity = "0";
    t.style.transform = "translateY(8px)";
    setTimeout(() => t.remove(), 200);
  }, 2400);
}

function showConfirm(message, onConfirm) {
  const root = document.getElementById("modalRoot");
  root.innerHTML = `
    <div class="modal-backdrop">
      <div class="modal">
        <div class="px-5 py-4 border-b border-slate-800">
          <h3 class="text-amber-400 text-sm font-semibold uppercase tracking-wider">Confirm</h3>
        </div>
        <div class="px-5 py-5 text-sm text-slate-200">${escapeHtml(message)}</div>
        <div class="px-5 py-3 border-t border-slate-800 flex justify-end gap-2 bg-slate-900/50">
          <button class="m2-btn m2-btn-ghost" data-action="cancel">Cancel</button>
          <button class="m2-btn m2-btn-danger" data-action="ok">Delete</button>
        </div>
      </div>
    </div>`;
  const close = () => { root.innerHTML = ""; };
  root.querySelector('[data-action="cancel"]').onclick = close;
  root.querySelector('[data-action="ok"]').onclick = () => { close(); onConfirm(); };
  root.querySelector(".modal-backdrop").addEventListener("click", e => {
    if (e.target.classList.contains("modal-backdrop")) close();
  });
}
