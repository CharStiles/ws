(() => {
  const cfg = window.MEL_CALENDAR || {};
  const YEAR = cfg.YEAR || 2027;
  const DUE = cfg.DUE || "2026-12-21";
  const BASE_LIMIT = cfg.MESSAGE_LIMIT || 100;
  const TEXT_SIZES = {
    small: { id: "small", label: "Small", limit: Math.round(BASE_LIMIT * 1.6), px: 18 },
    medium: { id: "medium", label: "Medium", limit: BASE_LIMIT, px: 26 },
    large: { id: "large", label: "Large", limit: Math.round(BASE_LIMIT * 0.55), px: 36 },
  };
  const ADMIN_PIN = cfg.ADMIN_PIN || "char";
  const STORE_BASE = (cfg.STORE_BASE || "").replace(/\/$/, "");
  const STORE_PATH = (cfg.STORE_PATH || "melanie-calendar").replace(/^\/|\/$/g, "");
  const CLOUD = Boolean(STORE_BASE);
  const ROOT = CLOUD ? `${STORE_BASE}/${STORE_PATH}` : "";
  const BACKUP_URL = "/assets/data/melanie-calendar.backup.json";
  const LOCAL_KEY = "mel-calendar-v1";
  const PROFILE_KEY = "mel-calendar-profile";
  const IDB_NAME = "mel-calendar-idb";
  const IDB_STORE = "snapshots";
  const FONT_MAX_BYTES = 1.2 * 1024 * 1024;
  const IMAGE_MAX_EDGE = 900;
  const IMAGE_JPEG_QUALITY = 0.78;
  const BUILTIN_FONTS = [
    {
      id: "regtimes",
      label: "RegTimes",
      family: '"RegTimes", "Times New Roman", serif',
      style: "normal",
    },
    {
      id: "times",
      label: "Times New Roman",
      family: '"Times New Roman", Times, serif',
      style: "normal",
    },
    {
      id: "baskerville",
      label: "ANRT Baskerville",
      family: '"ANRT Baskerville", "Times New Roman", serif',
      style: "italic",
    },
  ];

  const MONTHS = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ];

  const emptyStore = () => ({
    version: 1,
    days: {},
    months: {},
    notes: {},
    fonts: {},
    updatedAt: null,
  });

  let store = emptyStore();
  let profile = loadProfile();
  let admin = false;
  let selected = null;
  const noteTimers = {};
  let syncing = false;
  let lastCloudAt = null;
  let savesInFlight = 0;
  let saveChain = Promise.resolve();
  // Pending cloud writes win over stale refresh responses.
  const pendingDays = new Map(); // key -> entry | null (null = deleted)
  const pendingMonths = new Map();
  let draftImageDataUrl = "";
  let draftImageSourceUrl = "";
  let draftAutosaveTimer = null;
  const DRAFT_AUTOSAVE_MS = 3000;
  let cropState = null;

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  function loadProfile() {
    try {
      const raw = localStorage.getItem(PROFILE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          if (!(parsed.name || "").trim()) parsed.name = "dolly";
          return parsed;
        }
      }
    } catch (_) {}
    return { id: crypto.randomUUID(), name: "dolly" };
  }

  function saveProfile() {
    localStorage.setItem(PROFILE_KEY, JSON.stringify(profile));
  }

  function daysInMonth(year, monthIndex) {
    return new Date(year, monthIndex + 1, 0).getDate();
  }

  function dayKey(monthIndex, day) {
    return `${YEAR}-${String(monthIndex + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }

  function monthKey(monthIndex) {
    return `${YEAR}-${String(monthIndex + 1).padStart(2, "0")}`;
  }

  function formatDue() {
    const d = new Date(DUE + "T12:00:00");
    return d.toLocaleDateString("en-US", {
      month: "long",
      day: "numeric",
      year: "numeric",
    });
  }

  function normalize(data) {
    const next = { ...emptyStore(), ...(data && typeof data === "object" ? data : {}) };
    if (!next.days || typeof next.days !== "object") next.days = {};
    if (!next.months || typeof next.months !== "object") next.months = {};
    if (!next.notes || typeof next.notes !== "object") next.notes = {};
    if (!next.fonts || typeof next.fonts !== "object") next.fonts = {};
    next.version = 1;
    return next;
  }

  function slimDayOrMonth(entry) {
    if (!entry || typeof entry !== "object") return entry;
    if (!entry.imageDataUrl) return entry;
    const { imageDataUrl, ...rest } = entry;
    return { ...rest, _imageOmitted: true };
  }

  function slimForLocal(data) {
    return {
      ...data,
      days: Object.fromEntries(
        Object.entries(data.days || {}).map(([k, v]) => [k, slimDayOrMonth(v)])
      ),
      months: Object.fromEntries(
        Object.entries(data.months || {}).map(([k, v]) => [k, slimDayOrMonth(v)])
      ),
      fonts: Object.fromEntries(
        Object.entries(data.fonts || {}).map(([id, font]) => [
          id,
          {
            id: font.id,
            name: font.name,
            family: font.family,
            format: font.format,
            uploadedBy: font.uploadedBy,
            updatedAt: font.updatedAt,
            _payloadOmitted: true,
          },
        ])
      ),
    };
  }

  function mirrorLocal(data) {
    try {
      localStorage.setItem(LOCAL_KEY, JSON.stringify(slimForLocal(data)));
    } catch (_) {
      try {
        localStorage.setItem(LOCAL_KEY, JSON.stringify(slimForLocal(data)));
      } catch (_) {}
    }
    snapshotIdb(data).catch(() => {});
  }

  function openIdb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: "id", autoIncrement: true });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function snapshotIdb(data) {
    const db = await openIdb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const storeOs = tx.objectStore(IDB_STORE);
      storeOs.add({
        savedAt: new Date().toISOString(),
        data: JSON.parse(JSON.stringify(data)),
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    // Keep last 30 snapshots
    const db2 = await openIdb();
    await new Promise((resolve, reject) => {
      const tx = db2.transaction(IDB_STORE, "readwrite");
      const storeOs = tx.objectStore(IDB_STORE);
      const getAll = storeOs.getAllKeys();
      getAll.onsuccess = () => {
        const keys = getAll.result || [];
        const extra = keys.length - 30;
        if (extra > 0) {
          keys.slice(0, extra).forEach((k) => storeOs.delete(k));
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function latestIdbSnapshot() {
    try {
      const db = await openIdb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, "readonly");
        const storeOs = tx.objectStore(IDB_STORE);
        const req = storeOs.getAll();
        req.onsuccess = () => {
          const rows = req.result || [];
          if (!rows.length) return resolve(null);
          resolve(rows[rows.length - 1].data);
        };
        req.onerror = () => reject(req.error);
      });
    } catch (_) {
      return null;
    }
  }

  async function fetchJson(url, options) {
    const res = await fetch(url, { cache: "no-store", ...options });
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    if (res.status === 204) return null;
    const text = await res.text();
    if (!text || text === "null") return null;
    return JSON.parse(text);
  }

  async function cloudGet() {
    return normalize(await fetchJson(`${ROOT}.json`));
  }

  async function cloudPutNode(path, value) {
    const url = `${ROOT}/${path}.json`;
    const body = JSON.stringify(value);
    await fetchJson(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body,
    });
    const verify = await fetchJson(url);
    if (value != null && verify == null) {
      throw new Error("Save could not be verified; try again");
    }
    if (
      value &&
      typeof value === "object" &&
      value.contributorId &&
      verify &&
      verify.contributorId !== value.contributorId
    ) {
      throw new Error("Save could not be verified; try again");
    }
    return verify;
  }

  async function cloudDeleteNode(path) {
    await fetchJson(`${ROOT}/${path}.json`, { method: "DELETE" });
  }

  async function cloudTouchMeta() {
    const stamp = new Date().toISOString();
    await cloudPutNode("updatedAt", stamp);
    await cloudPutNode("version", 1);
    store.updatedAt = stamp;
    lastCloudAt = stamp;
  }

  async function loadBackupFile() {
    try {
      const data = await fetchJson(BACKUP_URL);
      return data ? normalize(data) : null;
    } catch (_) {
      return null;
    }
  }

  function stampMs(iso) {
    const t = Date.parse(iso || "");
    return Number.isFinite(t) ? t : 0;
  }

  function applyPendingOverrides(next) {
    pendingDays.forEach((entry, key) => {
      if (entry == null) delete next.days[key];
      else next.days[key] = entry;
    });
    pendingMonths.forEach((entry, key) => {
      if (entry == null) delete next.months[key];
      else next.months[key] = entry;
    });
    return next;
  }

  function mergeRemoteStore(remote) {
    const local = store;
    const next = normalize(remote);

    const preferEntry = (localEntry, remoteEntry) => {
      if (!localEntry) return remoteEntry;
      if (!remoteEntry) return localEntry;
      const lt = stampMs(localEntry.updatedAt);
      const rt = stampMs(remoteEntry.updatedAt);
      if (lt > rt) return localEntry;
      if (rt > lt) return remoteEntry;
      // Same stamp: keep whichever still has image bytes (localStorage often strips them).
      if (remoteEntry.imageDataUrl && !localEntry.imageDataUrl) return remoteEntry;
      if (localEntry.imageDataUrl && !remoteEntry.imageDataUrl) return localEntry;
      return remoteEntry;
    };

    const mergeMap = (localMap, remoteMap) => {
      const out = { ...remoteMap };
      Object.entries(localMap || {}).forEach(([key, localEntry]) => {
        const remoteEntry = remoteMap[key];
        if (!remoteEntry) {
          // Keep a newer local-only write that cloud hasn't echoed yet.
          if (stampMs(localEntry.updatedAt) >= stampMs(remote.updatedAt)) {
            out[key] = localEntry;
          }
          return;
        }
        out[key] = preferEntry(localEntry, remoteEntry);
      });
      return out;
    };

    next.days = mergeMap(local.days, next.days);
    next.months = mergeMap(local.months, next.months);
    next.notes = mergeMap(local.notes, next.notes);
    next.fonts = { ...(local.fonts || {}), ...(next.fonts || {}) };
    if (stampMs(local.updatedAt) > stampMs(next.updatedAt)) {
      next.updatedAt = local.updatedAt;
    }
    return applyPendingOverrides(next);
  }

  async function fetchStore() {
    if (CLOUD) {
      try {
        const cloud = await cloudGet();
        const cloudEmpty =
          !cloud.updatedAt &&
          !Object.keys(cloud.days).length &&
          !Object.keys(cloud.months).length;
        if (cloudEmpty) {
          const backup = await loadBackupFile();
          const local = normalize(JSON.parse(localStorage.getItem(LOCAL_KEY) || "null"));
          const idb = normalize(await latestIdbSnapshot());
          // Prefer the richest non-empty source to seed the cloud once
          const candidates = [backup, local, idb].filter(
            (s) => s && (Object.keys(s.days).length || Object.keys(s.months).length)
          );
          if (candidates.length) {
            store = candidates.sort(
              (a, b) =>
                Object.keys(b.days).length +
                Object.keys(b.months).length -
                (Object.keys(a.days).length + Object.keys(a.months).length)
            )[0];
            await fetchJson(`${ROOT}.json`, {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(store),
            });
            lastCloudAt = store.updatedAt;
            mirrorLocal(store);
            return;
          }
        }
        store = mergeRemoteStore(cloud);
        lastCloudAt = cloud.updatedAt;
        mirrorLocal(store);
        return;
      } catch (err) {
        // Fall through to local mirrors if cloud is briefly down
        console.warn(err);
        setStatus("Cloud unreachable; showing last local copy.");
      }
    }

    try {
      const raw = localStorage.getItem(LOCAL_KEY);
      if (raw) {
        store = applyPendingOverrides(normalize(JSON.parse(raw)));
        return;
      }
    } catch (_) {}

    const idb = await latestIdbSnapshot();
    if (idb) {
      store = applyPendingOverrides(normalize(idb));
      return;
    }

    const backup = await loadBackupFile();
    store = applyPendingOverrides(backup || emptyStore());
  }

  async function persistEntry(type, key, entry) {
    store.updatedAt = new Date().toISOString();
    entry = { ...entry, updatedAt: store.updatedAt };
    if (type === "day") {
      store.days[key] = entry;
      pendingDays.set(key, entry);
    } else {
      store.months[key] = entry;
      pendingMonths.set(key, entry);
    }
    mirrorLocal(store);
    if (!CLOUD) {
      pendingDays.delete(key);
      pendingMonths.delete(key);
      return;
    }
    try {
      await cloudPutNode(`${type === "day" ? "days" : "months"}/${key}`, entry);
      await cloudTouchMeta();
      mirrorLocal(store);
    } finally {
      if (type === "day") pendingDays.delete(key);
      else pendingMonths.delete(key);
    }
  }

  async function persistMonthNote(key, note) {
    if (!store.notes) store.notes = {};
    if (note && (note.text || "").trim()) {
      store.notes[key] = note;
    } else {
      delete store.notes[key];
    }
    store.updatedAt = new Date().toISOString();
    mirrorLocal(store);
    if (!CLOUD) return;
    if (store.notes[key]) {
      await cloudPutNode(`notes/${key}`, store.notes[key]);
    } else {
      await cloudDeleteNode(`notes/${key}`);
    }
    await cloudTouchMeta();
    mirrorLocal(store);
  }

  async function persistRelease(type, key) {
    if (type === "day") {
      delete store.days[key];
      pendingDays.set(key, null);
    } else {
      delete store.months[key];
      pendingMonths.set(key, null);
    }
    store.updatedAt = new Date().toISOString();
    mirrorLocal(store);
    if (!CLOUD) {
      pendingDays.delete(key);
      pendingMonths.delete(key);
      return;
    }
    try {
      await cloudDeleteNode(`${type === "day" ? "days" : "months"}/${key}`);
      await cloudTouchMeta();
      mirrorLocal(store);
    } finally {
      if (type === "day") pendingDays.delete(key);
      else pendingMonths.delete(key);
    }
  }

  async function persistFullStore() {
    store.updatedAt = new Date().toISOString();
    mirrorLocal(store);
    if (!CLOUD) return;
    await fetchJson(`${ROOT}.json`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(store),
    });
    const verify = await cloudGet();
    if (
      Object.keys(verify.days).length !== Object.keys(store.days).length ||
      Object.keys(verify.months).length !== Object.keys(store.months).length
    ) {
      throw new Error("Full save could not be verified; try again");
    }
    store = verify;
    lastCloudAt = store.updatedAt;
    mirrorLocal(store);
  }

  function runSave(job, { rerender = true } = {}) {
    setStatus("Saving…");
    savesInFlight += 1;
    const task = saveChain.then(async () => {
      try {
        await job();
        setStatus(CLOUD ? "Saved." : "Saved on this device.");
      } catch (err) {
        setStatus(err.message || "Save failed; your draft is still on this device.");
        throw err;
      } finally {
        savesInFlight = Math.max(0, savesInFlight - 1);
        if (rerender) renderAll();
      }
    });
    saveChain = task.catch(() => {});
    return task;
  }

  // Back-compat alias used by import.
  function queueSave(job, opts) {
    return runSave(job, opts);
  }

  function queueMonthNote(key, text) {
    clearTimeout(noteTimers[key]);
    noteTimers[key] = setTimeout(async () => {
      const trimmed = (text || "").trim();
      const note = trimmed
        ? {
            text: trimmed,
            updatedBy: (profile.name || "").trim() || "someone",
            updatedAt: new Date().toISOString(),
          }
        : null;
      try {
        await persistMonthNote(key, note);
        setStatus(CLOUD ? "Notes saved." : "Notes saved on this device.");
      } catch (err) {
        setStatus(err.message || "Could not save notes.");
      }
    }, 600);
  }

  function formatStamp(iso) {
    if (!iso) return "not yet";
    try {
      return new Date(iso).toLocaleString();
    } catch (_) {
      return iso;
    }
  }

  function setStatus(msg) {
    const el = $("#cal-status");
    if (el) el.textContent = msg || "";
  }

  function setEditorError(msg) {
    const el = $("#cal-editor-error");
    if (!el) return;
    if (msg) {
      el.hidden = false;
      el.textContent = msg;
    } else {
      el.hidden = true;
      el.textContent = "";
    }
  }

  function isMine(entry) {
    if (!entry) return false;
    if (entry.contributorId && entry.contributorId === profile.id) return true;
    const myName = (profile.name || "").trim().toLowerCase();
    const theirName = (entry.name || "").trim().toLowerCase();
    return Boolean(myName && theirName && myName === theirName);
  }

  function counts() {
    const dayCount = Object.keys(store.days || {}).length;
    const monthCount = Object.keys(store.months || {}).length;
    const dayReady = Object.values(store.days || {}).filter((d) => d.ready).length;
    const monthReady = Object.values(store.months || {}).filter((m) => m.ready).length;
    const totalDays = Array.from({ length: 12 }, (_, m) => daysInMonth(YEAR, m)).reduce(
      (a, b) => a + b,
      0
    );
    return { dayCount, monthCount, dayReady, monthReady, totalDays };
  }

  function showModal() {
    const modal = $("#cal-modal");
    if (!modal) return;
    modal.hidden = false;
    document.body.classList.add("is-cal-modal-open");
  }

  function hideModal() {
    clearTimeout(draftAutosaveTimer);
    draftAutosaveTimer = null;
    closeCropper();
    const modal = $("#cal-modal");
    if (modal) modal.hidden = true;
    document.body.classList.remove("is-cal-modal-open");
    selected = null;
  }

  function buildYear() {
    const root = $("#cal-year");
    root.innerHTML = "";
    for (let m = 0; m < 12; m++) root.appendChild(buildMonth(m));
  }

  function buildMonth(monthIndex) {
    const section = document.createElement("section");
    section.className = "cal-month";
    section.dataset.month = monthKey(monthIndex);

    const monthEntry = store.months[monthKey(monthIndex)];
    const monthTaken = Boolean(monthEntry);
    const monthMine = isMine(monthEntry);

    const head = document.createElement("div");
    head.className = "cal-month-head";

    const title = document.createElement("h2");
    title.textContent = MONTHS[monthIndex];
    head.appendChild(title);

    const monthBtn = document.createElement("button");
    monthBtn.type = "button";
    monthBtn.className = "cal-month-slot";
    if (monthTaken) monthBtn.classList.add("is-taken");
    if (monthMine) monthBtn.classList.add("is-mine");
    if (monthEntry?.ready) monthBtn.classList.add("is-ready");
    monthBtn.textContent = monthTaken
      ? `Month page · ${monthEntry.name}${monthEntry.ready ? " · ready" : ""}${
          monthMine ? " · you" : ""
        }`
      : "Reserve month page";
    monthBtn.addEventListener("click", () => openEditor("month", monthKey(monthIndex)));
    head.appendChild(monthBtn);
    section.appendChild(head);

    if (monthTaken && monthEntry.imageDataUrl && (!monthEntry.secret || monthMine)) {
      const monthImg = document.createElement("img");
      monthImg.className = "cal-month-thumb";
      monthImg.src = monthEntry.imageDataUrl;
      monthImg.alt = `Month page image from ${monthEntry.name || "someone"}`;
      section.appendChild(monthImg);
    } else if (monthTaken && monthEntry.secret && !monthMine) {
      const monthSecret = document.createElement("p");
      monthSecret.className = "cal-quiet cal-month-secret";
      monthSecret.textContent = "Month page · Melanie’s eyes only";
      section.appendChild(monthSecret);
    }

    const mKey = monthKey(monthIndex);
    const notesWrap = document.createElement("div");
    notesWrap.className = "cal-month-notes";
    const notesLabel = document.createElement("label");
    notesLabel.className = "cal-month-notes-label";
    notesLabel.htmlFor = `cal-notes-${mKey}`;
    notesLabel.textContent = "Communal notes";
    const notesHint = document.createElement("span");
    notesHint.className = "cal-quiet";
    notesHint.textContent = " (shared for the group)";
    notesLabel.appendChild(notesHint);
    const notesArea = document.createElement("textarea");
    notesArea.id = `cal-notes-${mKey}`;
    notesArea.className = "cal-month-notes-input";
    notesArea.rows = 3;
    notesArea.placeholder = `Ideas, themes, or reminders for ${MONTHS[monthIndex]}…`;
    notesArea.value = store.notes?.[mKey]?.text || "";
    notesArea.addEventListener("input", () => queueMonthNote(mKey, notesArea.value));
    notesWrap.appendChild(notesLabel);
    notesWrap.appendChild(notesArea);
    section.appendChild(notesWrap);

    const grid = document.createElement("div");
    grid.className = "cal-grid";
    ["S", "M", "T", "W", "T", "F", "S"].forEach((d) => {
      const el = document.createElement("span");
      el.className = "cal-dow";
      el.textContent = d;
      grid.appendChild(el);
    });

    const first = new Date(YEAR, monthIndex, 1).getDay();
    for (let i = 0; i < first; i++) {
      const pad = document.createElement("span");
      pad.className = "cal-pad";
      pad.setAttribute("aria-hidden", "true");
      grid.appendChild(pad);
    }

    const n = daysInMonth(YEAR, monthIndex);
    for (let d = 1; d <= n; d++) {
      const key = dayKey(monthIndex, d);
      const entry = store.days[key];
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cal-day";
      btn.dataset.key = key;

      const num = document.createElement("span");
      num.className = "cal-day-num";
      num.textContent = String(d);
      btn.appendChild(num);

      if (entry) {
        btn.classList.add("is-taken");
        const mine = isMine(entry);
        if (mine) btn.classList.add("is-mine");
        if (entry.ready) btn.classList.add("is-ready");

        if (entry.secret && !mine) {
          const body = document.createElement("span");
          body.className = "cal-day-body is-secret";
          body.textContent = "Melanie’s eyes only";
          btn.appendChild(body);
        } else if (entry.kind === "image" && entry.imageDataUrl) {
          const img = document.createElement("img");
          img.className = "cal-day-image";
          img.src = entry.imageDataUrl;
          img.alt = mine ? "Your uploaded image" : `Image from ${entry.name || "someone"}`;
          btn.appendChild(img);
        } else if (entry.kind === "image") {
          const body = document.createElement("span");
          body.className = "cal-day-body is-image";
          body.textContent = mine ? "image (re-upload needed)" : "square image";
          btn.appendChild(body);
        } else {
          const body = document.createElement("span");
          body.className = "cal-day-body";
          if (entry.secret && mine) body.classList.add("is-secret");
          body.textContent =
            entry.message || (mine ? "(your draft)" : `${entry.name || "Reserved"}`);
          if (entry.message) {
            applyFontClass(body, entry.font || "regtimes");
            applyTextSize(body, entry.textSize || "medium");
          } else body.classList.add("is-secret");
          btn.appendChild(body);
        }
        const who = entry.name || "someone";
        if (entry.secret) {
          btn.title = mine
            ? `Melanie’s eyes only · you · click to edit`
            : `Melanie’s eyes only · reserved`;
        } else {
          btn.title =
            entry.kind === "image"
              ? `${who} · image${entry.ready ? " · ready" : ""}${
                  mine ? " · you · click to edit" : ""
                }`
              : `${who}${entry.message ? ` · ${entry.message}` : " · message"}${
                  entry.ready ? " · ready" : ""
                }${mine ? " · you · click to edit" : ""}`;
        }
      }
      if (monthIndex === 11 && d === 31) btn.classList.add("is-birthday");
      btn.addEventListener("click", () => openEditor("day", key));
      grid.appendChild(btn);
    }

    section.appendChild(grid);
    return section;
  }

  function selectedFont() {
    return $("#cal-font")?.value || "regtimes";
  }

  function normalizeTextSize(id) {
    return TEXT_SIZES[id] ? id : "medium";
  }

  function selectedTextSize() {
    return normalizeTextSize($("#cal-text-size")?.value || "medium");
  }

  function limitForSize(sizeId) {
    return TEXT_SIZES[normalizeTextSize(sizeId)].limit;
  }

  function applyTextSize(el, sizeId) {
    if (!el) return;
    el.classList.remove("size-small", "size-medium", "size-large");
    el.classList.add(`size-${normalizeTextSize(sizeId)}`);
  }

  function syncMessageLimitUI() {
    const sizeId = selectedTextSize();
    const limit = limitForSize(sizeId);
    const message = $("#cal-message");
    const limitEl = $("#cal-limit");
    if (message) message.maxLength = limit;
    if (limitEl) limitEl.textContent = String(limit);
    updateCount();
    updateLivePreview();
  }

  function customFont(id) {
    return (store.fonts || {})[id] || null;
  }

  function builtinFont(id) {
    return BUILTIN_FONTS.find((f) => f.id === id) || null;
  }

  function fontLook(fontId) {
    const builtin = builtinFont(fontId);
    if (builtin) {
      return { family: builtin.family, style: builtin.style };
    }
    const custom = customFont(fontId);
    if (custom?.family) {
      return {
        family: `"${custom.family}", "Times New Roman", serif`,
        style: "normal",
      };
    }
    return fontLook("regtimes");
  }

  function fontFormatFromName(name) {
    const lower = (name || "").toLowerCase();
    if (lower.endsWith(".woff2")) return "woff2";
    if (lower.endsWith(".woff")) return "woff";
    if (lower.endsWith(".ttf")) return "truetype";
    if (lower.endsWith(".otf")) return "opentype";
    return "";
  }

  function ensureFontFaces() {
    let style = $("#cal-font-faces");
    if (!style) {
      style = document.createElement("style");
      style.id = "cal-font-faces";
      document.head.appendChild(style);
    }
    const rules = Object.values(store.fonts || {})
      .filter((f) => f && f.family && f.dataUrl && f.format)
      .map(
        (f) =>
          `@font-face{font-family:"${f.family}";src:url("${f.dataUrl}") format("${f.format}");font-display:swap;}`
      );
    style.textContent = rules.join("\n");
  }

  function applyFontClass(el, fontId) {
    if (!el) return;
    el.classList.remove(
      "font-regtimes",
      "font-times",
      "font-baskerville",
      "font-custom"
    );
    el.style.fontFamily = "";
    el.style.fontStyle = "";
    if (fontId === "baskerville") {
      el.classList.add("font-baskerville");
      return;
    }
    if (fontId === "times") {
      el.classList.add("font-times");
      return;
    }
    if (fontId === "regtimes" || !fontId) {
      el.classList.add("font-regtimes");
      return;
    }
    const custom = customFont(fontId);
    if (custom?.family) {
      el.classList.add("font-custom");
      el.style.fontFamily = `"${custom.family}", "Times New Roman", serif`;
      el.style.fontStyle = "normal";
      return;
    }
    el.classList.add("font-regtimes");
  }

  function syncFontSelectLook() {
    const select = $("#cal-font");
    if (!select) return;
    const look = fontLook(select.value);
    select.style.fontFamily = look.family;
    select.style.fontStyle = look.style;
  }

  function rebuildFontPicker(selectedId) {
    const select = $("#cal-font");
    if (!select) return;
    const current = selectedId || selectedFont();
    select.innerHTML = "";

    BUILTIN_FONTS.forEach((font) => {
      const opt = document.createElement("option");
      opt.value = font.id;
      opt.textContent = font.label;
      opt.style.fontFamily = font.family;
      opt.style.fontStyle = font.style;
      select.appendChild(opt);
    });

    Object.values(store.fonts || {})
      .filter((f) => f && f.id && f.name)
      .sort((a, b) => a.name.localeCompare(b.name))
      .forEach((font) => {
        const opt = document.createElement("option");
        opt.value = font.id;
        opt.textContent = font.uploadedBy
          ? `${font.name} · ${font.uploadedBy}`
          : font.name;
        opt.style.fontFamily = `"${font.family}", "Times New Roman", serif`;
        opt.style.fontStyle = "normal";
        select.appendChild(opt);
      });

    const hasCurrent = [...select.options].some((o) => o.value === current);
    select.value = hasCurrent ? current : "regtimes";
    syncFontSelectLook();
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error("Could not read file"));
      reader.readAsDataURL(file);
    });
  }

  function loadImageElement(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Could not read that image."));
      img.src = src;
    });
  }

  function setDraftImage(dataUrl) {
    draftImageDataUrl = dataUrl || "";
    const wrap = $("#cal-image-preview");
    const img = $("#cal-image-preview-img");
    const recrop = $("#cal-image-recrop");
    if (!wrap || !img) return;
    if (draftImageDataUrl) {
      img.src = draftImageDataUrl;
      wrap.hidden = false;
      if (recrop) recrop.hidden = !draftImageSourceUrl;
    } else {
      img.removeAttribute("src");
      wrap.hidden = true;
      if (recrop) recrop.hidden = true;
    }
  }

  function closeCropper() {
    const crop = $("#cal-crop");
    if (crop) crop.hidden = true;
    cropState = null;
    document.body.classList.remove("is-cal-crop-open");
  }

  function layoutCropImage() {
    if (!cropState) return;
    const stage = $("#cal-crop-stage");
    const canvas = $("#cal-crop-canvas");
    const img = $("#cal-crop-img");
    if (!stage || !canvas || !img || !cropState.naturalW) return;

    const pad = 16;
    const maxW = Math.max(200, stage.clientWidth - pad);
    const maxH = Math.max(200, stage.clientHeight - pad);
    const baseScale = Math.min(maxW / cropState.naturalW, maxH / cropState.naturalH);
    const scale = baseScale * cropState.zoom;
    const dispW = cropState.naturalW * scale;
    const dispH = cropState.naturalH * scale;
    canvas.style.width = `${dispW}px`;
    canvas.style.height = `${dispH}px`;
    img.style.width = "100%";
    img.style.height = "100%";
    cropState.dispW = dispW;
    cropState.dispH = dispH;
    cropState.scale = scale;
    clampCropFrame();
    drawCropFrame();
  }

  function clampCropFrame() {
    if (!cropState) return;
    const minSide = 40;
    let { x, y, side, dispW, dispH } = cropState;
    side = Math.max(minSide, Math.min(side, dispW, dispH));
    x = Math.min(Math.max(0, x), dispW - side);
    y = Math.min(Math.max(0, y), dispH - side);
    cropState.x = x;
    cropState.y = y;
    cropState.side = side;
  }

  function drawCropFrame() {
    const frame = $("#cal-crop-frame");
    if (!frame || !cropState) return;
    frame.style.left = `${cropState.x}px`;
    frame.style.top = `${cropState.y}px`;
    frame.style.width = `${cropState.side}px`;
    frame.style.height = `${cropState.side}px`;
  }

  function initCropFrameCentered() {
    if (!cropState) return;
    const side = Math.min(cropState.dispW, cropState.dispH) * 0.85;
    cropState.side = side;
    cropState.x = (cropState.dispW - side) / 2;
    cropState.y = (cropState.dispH - side) / 2;
    clampCropFrame();
    drawCropFrame();
  }

  async function openCropper(sourceUrl) {
    if (!sourceUrl) return;
    const crop = $("#cal-crop");
    const img = $("#cal-crop-img");
    if (!crop || !img) return;
    const loaded = await loadImageElement(sourceUrl);
    if (loaded.naturalWidth < 8 || loaded.naturalHeight < 8) {
      throw new Error("Image is too small.");
    }
    draftImageSourceUrl = sourceUrl;
    cropState = {
      naturalW: loaded.naturalWidth,
      naturalH: loaded.naturalHeight,
      zoom: 1,
      x: 0,
      y: 0,
      side: 100,
      dispW: 0,
      dispH: 0,
      scale: 1,
    };
    img.src = sourceUrl;
    crop.hidden = false;
    document.body.classList.add("is-cal-crop-open");
    // Wait a frame so stage has size.
    requestAnimationFrame(() => {
      layoutCropImage();
      initCropFrameCentered();
    });
  }

  function exportCrop() {
    if (!cropState || !draftImageSourceUrl) {
      throw new Error("Nothing to crop.");
    }
    const scale = cropState.scale || 1;
    const sx = cropState.x / scale;
    const sy = cropState.y / scale;
    const sSide = cropState.side / scale;
    if (sSide < 8) throw new Error("Crop area is too small.");
    const out = Math.min(IMAGE_MAX_EDGE, Math.round(sSide));
    const canvas = document.createElement("canvas");
    canvas.width = out;
    canvas.height = out;
    const ctx = canvas.getContext("2d");
    const source = $("#cal-crop-img");
    ctx.drawImage(source, sx, sy, sSide, sSide, 0, 0, out, out);
    return canvas.toDataURL("image/jpeg", IMAGE_JPEG_QUALITY);
  }

  function wireCropper() {
    const frame = $("#cal-crop-frame");
    const stage = $("#cal-crop-stage");
    const canvas = $("#cal-crop-canvas");
    if (!frame || !stage || !canvas) return;

    let mode = null;
    let startX = 0;
    let startY = 0;
    let origX = 0;
    let origY = 0;
    let origSide = 0;

    const onMove = (clientX, clientY) => {
      if (!mode || !cropState) return;
      const dx = clientX - startX;
      const dy = clientY - startY;
      if (mode === "move") {
        cropState.x = origX + dx;
        cropState.y = origY + dy;
      } else if (mode === "se") {
        const delta = Math.max(dx, dy);
        cropState.side = origSide + delta;
      }
      clampCropFrame();
      drawCropFrame();
    };

    const endDrag = () => {
      mode = null;
    };

    frame.addEventListener("pointerdown", (e) => {
      if (!cropState) return;
      if (e.target && e.target.dataset && e.target.dataset.handle === "se") {
        mode = "se";
      } else {
        mode = "move";
      }
      frame.setPointerCapture?.(e.pointerId);
      startX = e.clientX;
      startY = e.clientY;
      origX = cropState.x;
      origY = cropState.y;
      origSide = cropState.side;
      e.preventDefault();
    });

    frame.addEventListener("pointermove", (e) => {
      if (!mode) return;
      onMove(e.clientX, e.clientY);
    });
    frame.addEventListener("pointerup", endDrag);
    frame.addEventListener("pointercancel", endDrag);

    stage.addEventListener(
      "wheel",
      (e) => {
        if (!cropState) return;
        e.preventDefault();
        const prevZoom = cropState.zoom;
        const nextZoom = Math.min(4, Math.max(1, cropState.zoom * (e.deltaY < 0 ? 1.08 : 0.92)));
        if (nextZoom === prevZoom) return;
        const ratio = nextZoom / prevZoom;
        cropState.zoom = nextZoom;
        // Keep crop center stable while zooming.
        const cx = cropState.x + cropState.side / 2;
        const cy = cropState.y + cropState.side / 2;
        layoutCropImage();
        cropState.side *= ratio;
        cropState.x = cx * ratio - cropState.side / 2;
        cropState.y = cy * ratio - cropState.side / 2;
        clampCropFrame();
        drawCropFrame();
      },
      { passive: false }
    );

    window.addEventListener("resize", () => {
      if ($("#cal-crop")?.hidden || !cropState) return;
      layoutCropImage();
    });

    $("#cal-crop-apply")?.addEventListener("click", () => {
      try {
        const dataUrl = exportCrop();
        setDraftImage(dataUrl);
        closeCropper();
        setStatus("Image ready; auto-saving soon.");
        scheduleDraftAutosave();
      } catch (err) {
        setEditorError(err.message || "Could not crop that image.");
      }
    });

    const cancel = () => closeCropper();
    $("#cal-crop-cancel")?.addEventListener("click", cancel);
    $("#cal-crop-scrim")?.addEventListener("click", cancel);
  }

  function syncKindPanels() {
    const kind =
      selected?.type === "month"
        ? "image"
        : $('input[name="cal-kind"]:checked')?.value || "message";
    const messageWrap = $("#cal-message-wrap");
    const imageWrap = $("#cal-image-wrap");
    if (messageWrap) messageWrap.hidden = kind !== "message";
    if (imageWrap) imageWrap.hidden = kind !== "image";
    if (kind !== "message") {
      const preview = $("#cal-preview");
      if (preview) preview.hidden = true;
    }
  }

  async function uploadCustomFont(file) {
    if (!requireName()) return;
    if (!file) return;
    const format = fontFormatFromName(file.name);
    if (!format) {
      setStatus("Use an .otf, .ttf, .woff, or .woff2 font file.");
      return;
    }
    if (file.size > FONT_MAX_BYTES) {
      setStatus("Font is too large; keep it under about 1 MB.");
      return;
    }
    const defaultName = file.name.replace(/\.(otf|ttf|woff2?)$/i, "");
    const name = (window.prompt("Name for this font", defaultName) || "").trim();
    if (!name) return;

    setStatus("Uploading font…");
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const id = `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
      const family = `MelCustom_${id}`;
      const font = {
        id,
        name,
        family,
        format,
        dataUrl,
        uploadedBy: profile.name.trim(),
        updatedAt: new Date().toISOString(),
      };
      if (!store.fonts) store.fonts = {};
      store.fonts[id] = font;
      ensureFontFaces();
      rebuildFontPicker(id);
      updateLivePreview();
      if (CLOUD) {
        await cloudPutNode(`fonts/${id}`, font);
        await cloudTouchMeta();
        mirrorLocal(store);
      } else {
        store.updatedAt = new Date().toISOString();
        mirrorLocal(store);
      }
      setStatus(`Font “${name}” saved; anyone can use it now.`);
    } catch (err) {
      setStatus(err.message || "Font upload failed.");
    }
  }

  function dayNumberLabel(key) {
    const parts = String(key || "").split("-");
    if (parts.length < 3) return "";
    return String(Number(parts[2]));
  }

  function isSecretChecked() {
    return Boolean($("#cal-secret")?.checked);
  }

  function updateLivePreview() {
    const preview = $("#cal-preview");
    if (!preview || preview.hidden || !selected || selected.type !== "day") return;
    const secret = isSecretChecked();
    const msg = secret
      ? "Melanie’s eyes only"
      : ($("#cal-message").value || "").trim() || "…";
    $("#cal-preview-date").textContent = dayNumberLabel(selected.key);
    $("#cal-preview-msg").textContent = msg;
    const previewMsg = $("#cal-preview-msg");
    if (secret) {
      previewMsg.classList.remove(
        "font-regtimes",
        "font-times",
        "font-baskerville",
        "font-custom"
      );
      previewMsg.classList.add("is-secret");
      previewMsg.style.fontFamily = "";
      previewMsg.style.fontStyle = "";
      applyTextSize(previewMsg, "medium");
    } else {
      previewMsg.classList.remove("is-secret");
      applyFontClass(previewMsg, selectedFont());
      applyTextSize(previewMsg, selectedTextSize());
    }
  }

  function showLockedPreview(key, entry) {
    const wrap = $("#cal-locked-preview");
    if (!wrap) return;
    const cell = $("#cal-locked-preview-cell");
    let img = cell?.querySelector(".cal-locked-image");
    if (img) img.remove();
    if (entry.secret) {
      wrap.hidden = false;
      $("#cal-locked-preview-date").textContent = dayNumberLabel(key);
      const msg = $("#cal-locked-preview-msg");
      msg.hidden = false;
      msg.textContent = "Melanie’s eyes only";
      msg.classList.remove(
        "font-regtimes",
        "font-times",
        "font-baskerville",
        "font-custom"
      );
      msg.classList.add("is-secret");
      msg.style.fontFamily = "";
      msg.style.fontStyle = "";
      return;
    }
    if (entry.kind === "image" && entry.imageDataUrl) {
      wrap.hidden = false;
      $("#cal-locked-preview-date").textContent = dayNumberLabel(key);
      $("#cal-locked-preview-msg").hidden = true;
      img = document.createElement("img");
      img.className = "cal-locked-image";
      img.src = entry.imageDataUrl;
      img.alt = "Reserved image";
      cell?.appendChild(img);
      return;
    }
    if (entry.kind !== "message" || !entry.message) {
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    $("#cal-locked-preview-date").textContent = dayNumberLabel(key);
    const msg = $("#cal-locked-preview-msg");
    msg.hidden = false;
    msg.textContent = entry.message;
    msg.classList.remove("is-secret");
    applyFontClass(msg, entry.font || "regtimes");
    applyTextSize(msg, entry.textSize || "medium");
  }

  function openEditor(type, key) {
    selected = { type, key };
    const entry = type === "day" ? store.days[key] : store.months[key];
    const taken = Boolean(entry);
    const mine = isMine(entry);

    $("#cal-editor-title").textContent =
      type === "day" ? formatDayTitle(key) : formatMonthTitle(key);

    if (taken && !mine) {
      $("#cal-editor-body").hidden = true;
      $("#cal-editor-locked").hidden = false;
      const detail =
        type === "day"
          ? entry.secret
            ? "Melanie’s eyes only"
            : entry.kind === "image"
              ? "Square image reserved"
              : "Already reserved"
          : entry.secret
            ? "Melanie’s eyes only"
            : "Month image reserved";
      $("#cal-editor-locked-text").textContent = entry.secret
        ? `${detail}. If this is yours, enter the name you used when you reserved it above, and you can edit it.`
        : `${detail}${entry.ready ? " · ready" : " · in progress"}. If this is yours, enter the name you used when you reserved it above, and you can edit it.`;
      if (type === "day") showLockedPreview(key, entry);
      else if (entry.imageDataUrl && !entry.secret) {
        showLockedPreview(key, { ...entry, kind: "image" });
      } else {
        $("#cal-locked-preview").hidden = true;
      }
      $("#cal-release").hidden = !admin;
      $("#cal-release").textContent = admin ? "Force release" : "Release this slot";
      $("#cal-save").hidden = true;
      showModal();
      return;
    }

    $("#cal-editor-body").hidden = false;
    $("#cal-editor-locked").hidden = true;
    setEditorError("");
    $("#cal-preview").hidden = true;
    if ($("#cal-preview-toggle")) $("#cal-preview-toggle").textContent = "Preview";

    const kindWrap = $("#cal-kind-wrap");
    const imageInput = $("#cal-image-upload");
    if (imageInput) imageInput.value = "";
    draftImageSourceUrl = entry?.imageDataUrl || "";
    setDraftImage(entry?.imageDataUrl || "");

    if (type === "month") {
      kindWrap.hidden = true;
      $("#cal-editor-hint").textContent =
        "Upload a square (or calendar-proportion) image for this month page.";
      syncKindPanels();
    } else {
      kindWrap.hidden = false;
      const kind = entry?.kind || "message";
      $$(`input[name="cal-kind"]`).forEach((input) => {
        input.checked = input.value === kind;
      });
      rebuildFontPicker(entry?.font || "regtimes");
      if ($("#cal-text-size")) {
        $("#cal-text-size").value = normalizeTextSize(entry?.textSize || "medium");
      }
      $("#cal-message").value = entry?.message || "";
      syncMessageLimitUI();
      $("#cal-editor-hint").textContent =
        "A short anniversary note, or a plan for that day, whatever fits the printed square. Or upload a square image.";
      syncKindPanels();
    }

    if ($("#cal-secret")) $("#cal-secret").checked = Boolean(entry?.secret);
    $("#cal-ready").checked = Boolean(entry?.ready);
    $("#cal-release").hidden = !(taken && mine);
    $("#cal-release").textContent = "Release this slot";
    $("#cal-save").hidden = false;
    $("#cal-save").textContent = taken ? "Update" : "Reserve";
    showModal();
  }

  function formatDayTitle(key) {
    const [y, m, d] = key.split("-").map(Number);
    return new Date(y, m - 1, d).toLocaleDateString("en-US", {
      weekday: "long",
      month: "long",
      day: "numeric",
      year: "numeric",
    });
  }

  function formatMonthTitle(key) {
    const [y, m] = key.split("-").map(Number);
    return `${MONTHS[m - 1]} ${y}: month page`;
  }

  function updateCount() {
    const limit = limitForSize(selectedTextSize());
    const len = ($("#cal-message").value || "").length;
    const el = $("#cal-count");
    el.textContent = `${len} / ${limit}`;
    el.classList.toggle("is-over", len > limit);
  }

  function requireName() {
    const name = (profile.name || "").trim();
    if (!name) {
      setStatus("Add your name in the reservation form (visible to the group, not printed).");
      $("#cal-name")?.focus();
      return false;
    }
    return true;
  }

  function syncNameFromInput() {
    const nameInput = $("#cal-name");
    if (nameInput) {
      profile.name = nameInput.value;
      saveProfile();
    }
  }

  function buildEntryFromEditor({ quiet = false } = {}) {
    if (!selected) return { skip: true };
    syncNameFromInput();
    const name = (profile.name || "").trim();
    if (!name) {
      if (!quiet) {
        setStatus("Add your name in the reservation form (visible to the group, not printed).");
        $("#cal-name")?.focus();
      }
      return { skip: true };
    }

    const { type, key } = selected;
    const existing = type === "day" ? store.days[key] : store.months[key];
    if (existing && !isMine(existing) && !admin) {
      return { error: "That slot was just taken." };
    }

    const ownerId = existing?.contributorId || profile.id;
    if (type === "month") {
      if (!draftImageDataUrl) {
        return quiet
          ? { skip: true }
          : { error: "Upload a square image for this month page." };
      }
      return {
        type,
        key,
        entry: {
          contributorId: ownerId,
          name,
          kind: "image",
          imageDataUrl: draftImageDataUrl,
          secret: isSecretChecked(),
          ready: $("#cal-ready").checked,
          updatedAt: new Date().toISOString(),
        },
      };
    }

    const kind = $('input[name="cal-kind"]:checked')?.value || "message";
    const message = ($("#cal-message").value || "").trim();
    const textSize = selectedTextSize();
    const limit = limitForSize(textSize);
    if (kind === "message") {
      if (!message) {
        if (quiet) return { skip: true };
        return {
          error: existing
            ? "Message can’t be blank. Write something, or use “Release this slot” to remove it."
            : "Write a message, or switch to a square image.",
          focusMessage: true,
        };
      }
      if (message.length > limit) {
        return quiet
          ? { skip: true }
          : {
              error: `At this text size, messages can be ${limit} characters or fewer. Shorten it, or pick a smaller size.`,
            };
      }
    } else if (!draftImageDataUrl) {
      return quiet
        ? { skip: true }
        : { error: "Upload a square image, or switch back to a message." };
    }

    return {
      type,
      key,
      entry: {
        contributorId: ownerId,
        name,
        kind,
        message: kind === "message" ? message : "",
        font: kind === "message" ? selectedFont() : "",
        textSize: kind === "message" ? textSize : "",
        imageDataUrl: kind === "image" ? draftImageDataUrl : "",
        secret: isSecretChecked(),
        ready: $("#cal-ready").checked,
        updatedAt: new Date().toISOString(),
      },
    };
  }

  function applyEntryLocally(type, key, entry) {
    if (type === "day") {
      store.days[key] = entry;
      pendingDays.set(key, entry);
    } else {
      store.months[key] = entry;
      pendingMonths.set(key, entry);
    }
    store.updatedAt = entry.updatedAt;
    mirrorLocal(store);
  }

  function persistEntryJob(type, key, entry) {
    return runSave(
      async () => {
        if (CLOUD) {
          const remote = await fetchJson(
            `${ROOT}/${type === "day" ? "days" : "months"}/${key}.json`
          );
          if (remote && !isMine(remote) && !admin) {
            throw new Error("Someone else just reserved this; refreshing.");
          }
        }
        await persistEntry(type, key, entry);
      },
      { rerender: false }
    );
  }

  function scheduleDraftAutosave() {
    clearTimeout(draftAutosaveTimer);
    draftAutosaveTimer = setTimeout(() => {
      void autosaveDraft();
    }, DRAFT_AUTOSAVE_MS);
  }

  async function autosaveDraft() {
    if (!selected || $("#cal-modal")?.hidden) return;
    const built = buildEntryFromEditor({ quiet: true });
    if (built.skip || built.error || !built.entry) return;

    const { type, key, entry } = built;
    const previous = type === "day" ? store.days[key] : store.months[key];
    // Skip no-op writes (same content).
    if (
      previous &&
      previous.message === entry.message &&
      previous.kind === entry.kind &&
      previous.font === entry.font &&
      (previous.textSize || "medium") === (entry.textSize || "medium") &&
      previous.secret === entry.secret &&
      previous.ready === entry.ready &&
      (previous.imageDataUrl || "") === (entry.imageDataUrl || "") &&
      previous.name === entry.name
    ) {
      return;
    }

    applyEntryLocally(type, key, entry);
    $("#cal-save").textContent = "Update";
    $("#cal-release").hidden = false;
    setStatus("Auto-saving draft…");
    try {
      await persistEntryJob(type, key, entry);
      if (!$("#cal-modal")?.hidden) setStatus("Draft saved.");
      renderProgress();
    } catch (_) {
      // Status already set by runSave.
    }
  }

  function saveSelection() {
    clearTimeout(draftAutosaveTimer);
    draftAutosaveTimer = null;
    setEditorError("");
    const built = buildEntryFromEditor({ quiet: false });
    if (built.skip) return;
    if (built.error) {
      setEditorError(built.error);
      if (built.focusMessage) $("#cal-message")?.focus();
      if (built.error === "That slot was just taken.") {
        hideModal();
        renderAll();
      }
      return;
    }

    const { type, key, entry } = built;
    applyEntryLocally(type, key, entry);
    hideModal();
    renderAll();
    persistEntryJob(type, key, entry).then(() => renderAll());
  }

  function releaseSelection() {
    clearTimeout(draftAutosaveTimer);
    draftAutosaveTimer = null;
    syncNameFromInput();
    if (!selected) return;
    const { type, key } = selected;
    const existing = type === "day" ? store.days[key] : store.months[key];
    if (!existing) return;
    if (!isMine(existing) && !admin) {
      setStatus("Only the person who reserved this can release it.");
      return;
    }
    if (!admin && !requireName()) return;

    // Clear the cell immediately, then sync the delete.
    if (type === "day") {
      delete store.days[key];
      pendingDays.set(key, null);
    } else {
      delete store.months[key];
      pendingMonths.set(key, null);
    }
    store.updatedAt = new Date().toISOString();
    mirrorLocal(store);
    hideModal();
    renderAll();

    runSave(async () => {
      await persistRelease(type, key);
    });
  }

  function renderProgress() {
    const c = counts();
    $("#cal-progress").textContent = `${c.dayCount} / ${c.totalDays} days reserved · ${c.dayReady} ready · ${c.monthCount} / 12 month pages · ${c.monthReady} ready`;
  }

  function renderAll() {
    ensureFontFaces();
    const activeNotes = document.activeElement?.classList?.contains("cal-month-notes-input")
      ? {
          id: document.activeElement.id,
          value: document.activeElement.value,
          start: document.activeElement.selectionStart,
          end: document.activeElement.selectionEnd,
        }
      : null;
    const draftNotes = {};
    $$(".cal-month-notes-input").forEach((el) => {
      const key = el.id.replace(/^cal-notes-/, "");
      if (key) draftNotes[key] = el.value;
    });
    buildYear();
    Object.entries(draftNotes).forEach(([key, text]) => {
      const el = document.getElementById(`cal-notes-${key}`);
      if (el) el.value = text;
    });
    if (activeNotes) {
      const el = document.getElementById(activeNotes.id);
      if (el) {
        el.focus();
        try {
          el.setSelectionRange(activeNotes.start, activeNotes.end);
        } catch (_) {}
      }
    }
    renderProgress();
    const modalOpen = Boolean($("#cal-modal") && !$("#cal-modal").hidden);
    // Don't rebuild the open form mid-edit (autosave / background refresh).
    if (selected && !modalOpen) openEditor(selected.type, selected.key);
  }

  async function refresh() {
    if (syncing || savesInFlight > 0) return;
    syncing = true;
    try {
      await fetchStore();
      ensureFontFaces();
      renderAll();
      if (CLOUD && !savesInFlight) setStatus("");
    } catch (err) {
      setStatus(err.message || "Sync failed");
      renderAll();
    } finally {
      syncing = false;
    }
  }

  function importJsonFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = normalize(JSON.parse(reader.result));
        if (
          !window.confirm(
            `Replace the current calendar with this backup?\n${Object.keys(data.days).length} days · ${Object.keys(data.months).length} months`
          )
        ) {
          return;
        }
        store = data;
        queueSave(async () => {
          await persistFullStore();
        });
      } catch (_) {
        setStatus("Could not read that backup file.");
      }
    };
    reader.readAsText(file);
  }

  function wire() {
    $("#cal-due").textContent = formatDue();
    $("#cal-year-label").textContent = String(YEAR);
    syncMessageLimitUI();

    const nameInput = $("#cal-name");
    nameInput.value = profile.name || "";
    nameInput.addEventListener("input", () => {
      profile.name = nameInput.value;
      saveProfile();
      // Same name as a claim (e.g. new browser) unlocks editing.
      if (!selected) return;
      const entry =
        selected.type === "day" ? store.days[selected.key] : store.months[selected.key];
      if (entry && $("#cal-editor-body")?.hidden && isMine(entry)) {
        openEditor(selected.type, selected.key);
      }
    });

    $$('input[name="cal-kind"]').forEach((input) => {
      input.addEventListener("change", () => {
        syncKindPanels();
        setEditorError("");
        scheduleDraftAutosave();
      });
    });

    $("#cal-font").addEventListener("change", () => {
      syncFontSelectLook();
      updateLivePreview();
      scheduleDraftAutosave();
    });

    $("#cal-text-size")?.addEventListener("change", () => {
      syncMessageLimitUI();
      scheduleDraftAutosave();
    });

    $("#cal-font-upload").addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) uploadCustomFont(file);
      e.target.value = "";
    });

    $("#cal-image-upload").addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = "";
      if (!file) return;
      if (!file.type.startsWith("image/")) {
        setEditorError("Choose a JPG, PNG, or WebP image.");
        return;
      }
      setEditorError("");
      setStatus("Opening crop tool…");
      try {
        const rawUrl = await readFileAsDataUrl(file);
        await openCropper(rawUrl);
        setStatus("Adjust the crop, then click Use this crop.");
      } catch (err) {
        setEditorError(err.message || "Could not use that image.");
        setStatus("");
      }
    });

    $("#cal-image-recrop")?.addEventListener("click", async () => {
      const source = draftImageSourceUrl || draftImageDataUrl;
      if (!source) return;
      setEditorError("");
      try {
        await openCropper(source);
        setStatus("Adjust the crop, then click Use this crop.");
      } catch (err) {
        setEditorError(err.message || "Could not reopen crop tool.");
      }
    });

    $("#cal-message").addEventListener("input", () => {
      updateCount();
      updateLivePreview();
      scheduleDraftAutosave();
    });

    $("#cal-name").addEventListener("input", () => {
      scheduleDraftAutosave();
    });

    $("#cal-secret")?.addEventListener("change", () => {
      updateLivePreview();
      scheduleDraftAutosave();
    });
    $("#cal-ready")?.addEventListener("change", scheduleDraftAutosave);

    $("#cal-preview-toggle").addEventListener("click", () => {
      const preview = $("#cal-preview");
      preview.hidden = !preview.hidden;
      if (!preview.hidden) updateLivePreview();
      $("#cal-preview-toggle").textContent = preview.hidden ? "Preview" : "Hide preview";
    });

    $("#cal-save").addEventListener("click", saveSelection);
    $("#cal-release").addEventListener("click", releaseSelection);
    $("#cal-close").addEventListener("click", hideModal);
    $("#cal-modal-scrim").addEventListener("click", hideModal);
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      if (!$("#cal-crop")?.hidden) {
        closeCropper();
        return;
      }
      if (!$("#cal-modal")?.hidden) hideModal();
    });
    $("#cal-refresh").addEventListener("click", () => refresh());
    wireCropper();
  }

  wire();
  refresh();
  setInterval(() => {
    if (CLOUD && !document.hidden) refresh();
  }, 20000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && CLOUD) refresh();
  });
})();
