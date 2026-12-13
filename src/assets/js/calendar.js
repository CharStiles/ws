(() => {
  const cfg = window.MEL_CALENDAR || {};
  const YEAR = cfg.YEAR || 2027;
  const DUE = cfg.DUE || "2026-12-21";
  const LIMIT = cfg.MESSAGE_LIMIT || 100;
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
  let saveTimer = null;
  const noteTimers = {};
  let syncing = false;
  let lastCloudAt = null;

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  function loadProfile() {
    try {
      const raw = localStorage.getItem(PROFILE_KEY);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return { id: crypto.randomUUID(), name: "" };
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

  function mirrorLocal(data) {
    try {
      localStorage.setItem(LOCAL_KEY, JSON.stringify(data));
    } catch (_) {
      // Custom fonts can blow the localStorage quota; keep a slim mirror.
      try {
        const slim = {
          ...data,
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
        localStorage.setItem(LOCAL_KEY, JSON.stringify(slim));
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
        store = cloud;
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
        store = normalize(JSON.parse(raw));
        return;
      }
    } catch (_) {}

    const idb = await latestIdbSnapshot();
    if (idb) {
      store = normalize(idb);
      return;
    }

    const backup = await loadBackupFile();
    store = backup || emptyStore();
  }

  async function persistEntry(type, key, entry) {
    store.updatedAt = new Date().toISOString();
    if (type === "day") store.days[key] = entry;
    else store.months[key] = entry;
    mirrorLocal(store);
    if (!CLOUD) return;
    await cloudPutNode(`${type === "day" ? "days" : "months"}/${key}`, entry);
    await cloudTouchMeta();
    mirrorLocal(store);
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
    if (type === "day") delete store.days[key];
    else delete store.months[key];
    store.updatedAt = new Date().toISOString();
    mirrorLocal(store);
    if (!CLOUD) return;
    await cloudDeleteNode(`${type === "day" ? "days" : "months"}/${key}`);
    await cloudTouchMeta();
    mirrorLocal(store);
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

  function queueSave(job, { closeAfter = false, rerender = true } = {}) {
    setStatus("Saving…");
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      try {
        await job();
        setStatus(CLOUD ? "Saved." : "Saved on this device.");
        if (closeAfter) hideModal();
        if (rerender) renderAll();
      } catch (err) {
        setStatus(err.message || "Save failed; your draft is still on this device.");
        if (rerender) renderAll();
      }
    }, 280);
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
      : "Reserve month page (image)";
    monthBtn.addEventListener("click", () => openEditor("month", monthKey(monthIndex)));
    head.appendChild(monthBtn);
    section.appendChild(head);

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

        const body = document.createElement("span");
        body.className = "cal-day-body";
        if (entry.secret && !mine) {
          body.classList.add("is-secret");
          body.textContent = "Melanie’s eyes only";
        } else if (entry.secret && mine) {
          body.classList.add("is-secret");
          body.textContent = entry.message
            ? entry.message
            : entry.kind === "image"
              ? "square image (eyes only)"
              : "Melanie’s eyes only (yours)";
          if (entry.message) applyFontClass(body, entry.font || "regtimes");
        } else if (entry.kind === "image") {
          body.classList.add("is-image");
          body.textContent = "square image";
        } else {
          body.textContent = entry.message || (mine ? "(your draft)" : `${entry.name || "Reserved"}`);
          if (entry.message) applyFontClass(body, entry.font || "regtimes");
          else body.classList.add("is-secret");
        }
        if (body.textContent) btn.appendChild(body);
        const who = entry.name || "someone";
        if (entry.secret) {
          btn.title = `${who} · Melanie’s eyes only${entry.ready ? " · ready" : ""}${
            mine ? " · you · click to edit" : ""
          }`;
        } else {
          btn.title =
            entry.kind === "image"
              ? `${who} · square image${entry.ready ? " · ready" : ""}${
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
    return String(Number(key.split("-")[2]));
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
    } else {
      previewMsg.classList.remove("is-secret");
      applyFontClass(previewMsg, selectedFont());
    }
  }

  function showLockedPreview(key, entry) {
    const wrap = $("#cal-locked-preview");
    if (!wrap) return;
    if (entry.secret) {
      wrap.hidden = false;
      $("#cal-locked-preview-date").textContent = dayNumberLabel(key);
      const msg = $("#cal-locked-preview-msg");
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
    if (entry.kind !== "message" || !entry.message) {
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    $("#cal-locked-preview-date").textContent = dayNumberLabel(key);
    const msg = $("#cal-locked-preview-msg");
    msg.textContent = entry.message;
    msg.classList.remove("is-secret");
    applyFontClass(msg, entry.font || "regtimes");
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
              ? "square image promised"
              : "message"
          : "month image promised";
      $("#cal-editor-locked-text").textContent = `${entry.name} · ${detail} · ${
        entry.ready ? "ready" : "in progress"
      }. If this is yours, type the same name above to edit.`;
      if (type === "day") showLockedPreview(key, entry);
      else $("#cal-locked-preview").hidden = true;
      $("#cal-release").hidden = !admin;
      $("#cal-release").textContent = admin ? "Force release" : "Release this slot";
      $("#cal-save").hidden = true;
      showModal();
      return;
    }

    $("#cal-editor-body").hidden = false;
    $("#cal-editor-locked").hidden = true;
    $("#cal-preview").hidden = true;
    if ($("#cal-preview-toggle")) $("#cal-preview-toggle").textContent = "Preview";

    const kindWrap = $("#cal-kind-wrap");
    const messageWrap = $("#cal-message-wrap");
    if (type === "month") {
      kindWrap.hidden = true;
      messageWrap.hidden = true;
      $("#cal-editor-hint").textContent =
        "Month pages are for a square (or calendar-proportion) image. Promise the file to Char by the due date.";
    } else {
      kindWrap.hidden = false;
      const kind = entry?.kind || "message";
      $$(`input[name="cal-kind"]`).forEach((input) => {
        input.checked = input.value === kind;
      });
      rebuildFontPicker(entry?.font || "regtimes");
      messageWrap.hidden = kind !== "message";
      $("#cal-message").value = entry?.message || "";
      $("#cal-message").maxLength = LIMIT;
      updateCount();
      $("#cal-editor-hint").textContent =
        "A short anniversary note, or a plan for that day, whatever fits the printed square. Pick a font and preview before you mark ready.";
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
    const len = ($("#cal-message").value || "").length;
    const el = $("#cal-count");
    el.textContent = `${len} / ${LIMIT}`;
    el.classList.toggle("is-over", len > LIMIT);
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

  function saveSelection() {
    const nameInput = $("#cal-name");
    if (nameInput) {
      profile.name = nameInput.value;
      saveProfile();
    }
    if (!selected || !requireName()) return;
    const { type, key } = selected;
    const existing = type === "day" ? store.days[key] : store.months[key];
    if (existing && !isMine(existing) && !admin) {
      setStatus("That slot was just taken.");
      hideModal();
      renderAll();
      return;
    }

    let entry;
    if (type === "month") {
      entry = {
        contributorId: profile.id,
        name: profile.name.trim(),
        ready: $("#cal-ready").checked,
        updatedAt: new Date().toISOString(),
      };
    } else {
      const kind = $('input[name="cal-kind"]:checked')?.value || "message";
      const message = ($("#cal-message").value || "").trim();
      if (kind === "message") {
        if (!message) {
          setStatus("Write a message, or switch to an image promise.");
          return;
        }
        if (message.length > LIMIT) {
          setStatus(`Message must be ${LIMIT} characters or fewer.`);
          return;
        }
      }
      entry = {
        contributorId: profile.id,
        name: profile.name.trim(),
        kind,
        message: kind === "message" ? message : "",
        font: kind === "message" ? selectedFont() : "",
        secret: isSecretChecked(),
        ready: $("#cal-ready").checked,
        updatedAt: new Date().toISOString(),
      };
    }

    // Show it on the grid immediately, then sync.
    if (type === "day") store.days[key] = entry;
    else store.months[key] = entry;
    store.updatedAt = entry.updatedAt;
    mirrorLocal(store);
    hideModal();
    renderAll();

    queueSave(async () => {
      if (CLOUD) {
        const remote = await fetchJson(
          `${ROOT}/${type === "day" ? "days" : "months"}/${key}.json`
        );
        if (remote && !isMine(remote) && !admin) {
          throw new Error("Someone else just reserved this; refreshing.");
        }
      }
      await persistEntry(type, key, entry);
    });
  }

  function releaseSelection() {
    if (!selected) return;
    const { type, key } = selected;
    const existing = type === "day" ? store.days[key] : store.months[key];
    if (!existing) return;
    if (!isMine(existing) && !admin) return;
    if (isMine(existing) && !requireName()) return;
    queueSave(async () => {
      await persistRelease(type, key);
      hideModal();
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
    if (selected) openEditor(selected.type, selected.key);
  }

  async function refresh() {
    if (syncing) return;
    syncing = true;
    try {
      await fetchStore();
      ensureFontFaces();
      renderAll();
      if (CLOUD) setStatus("");
    } catch (err) {
      setStatus(err.message || "Sync failed");
      renderAll();
    } finally {
      syncing = false;
    }
  }

  function exportJson() {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const blob = new Blob([JSON.stringify(store, null, 2)], {
      type: "application/json",
    });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `melanie-calendar-${YEAR}-backup-${stamp}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    setStatus("Backup downloaded; keep it somewhere safe (and in git).");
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
    $("#cal-limit").textContent = String(LIMIT);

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
        const isMessage = $('input[name="cal-kind"]:checked')?.value === "message";
        $("#cal-message-wrap").hidden = !isMessage;
        if (!isMessage) $("#cal-preview").hidden = true;
      });
    });

    $("#cal-font").addEventListener("change", () => {
      syncFontSelectLook();
      updateLivePreview();
    });

    $("#cal-font-upload").addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) uploadCustomFont(file);
      e.target.value = "";
    });

    $("#cal-message").addEventListener("input", () => {
      updateCount();
      updateLivePreview();
    });

    $("#cal-secret")?.addEventListener("change", updateLivePreview);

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
      if (e.key === "Escape" && !$("#cal-modal")?.hidden) hideModal();
    });
    $("#cal-refresh").addEventListener("click", () => refresh());
    $("#cal-backup").addEventListener("click", exportJson);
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
