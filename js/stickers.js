// stickers.js — паки стикеров, формат ровно как в приложении:
// users/{uid}/stickerPacks/{packId}: {name, stickers[], public, ownerId, ownerName, updatedAt}
// Лимиты приложения: 24 стикера в паке, 10 паков на человека, стикер PNG до 180px.
import { db, doc, collection, getDocs, setDoc, updateDoc, deleteDoc, collectionGroup, query, where } from "./firebase.js";
import { state } from "./state.js";
import { $, h, toast, errText } from "./utils.js";
import { isChunkRef, storeBig, resolveMedia, rawOf, imgSrc, deleteFile } from "./media.js";

const MAX_PER_PACK = 24;
const MAX_PACKS = 10;
const STICKER_DIM = 180;

let packs = [], publicPacks = [];
let currentIdx = -1, viewingPublic = -1, loaded = false;
const cache = new Map(); // ref -> data:URL (resolve чанковых стикеров)

const packPath = (packId) => doc(db, "users", state.me.uid, "stickerPacks", packId);

async function loadPacks() {
  const snap = await getDocs(collection(db, "users", state.me.uid, "stickerPacks"));
  packs = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  loaded = true;
  if (currentIdx < 0 && packs.length) currentIdx = 0;
  if (currentIdx >= packs.length) currentIdx = packs.length - 1;
}

const displayed = () => {
  if (viewingPublic >= 0 && viewingPublic < publicPacks.length) return publicPacks[viewingPublic];
  if (currentIdx >= 0 && currentIdx < packs.length) return packs[currentIdx];
  return null;
};

// сжатие стикера: квадрат-вписывание до 180px, PNG (прозрачность как в приложении)
async function compressStickerFile(file) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, STICKER_DIM / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const hgt = Math.max(1, Math.round(bmp.height * scale));
  const c = document.createElement("canvas");
  c.width = w; c.height = hgt;
  c.getContext("2d").drawImage(bmp, 0, 0, w, hgt);
  bmp.close?.();
  return rawOf(c.toDataURL("image/png"));
}

// нода стикера для сообщений и сетки: chunk — resolve в фоне, на месте «Стикер»
export function createStickerNode(ref, size) {
  const wrap = h("span", { class: "stk-holder" });
  const put = (data) => {
    const img = h("img", { class: "m-sticker-img", src: imgSrc(data, "image/png"), alt: "Стикер" });
    if (size) { img.style.width = size + "px"; img.style.height = size + "px"; }
    wrap.replaceChildren(img);
  };
  const cached = cache.get(ref);
  if (cached) { put(cached); return wrap; }
  if (isChunkRef(ref)) {
    wrap.append(h("span", { class: "m-sticker-wait", text: "Стикер" }));
    resolveMedia(ref).then((d) => { cache.set(ref, d); if (wrap.isConnected) put(d); }).catch(() => {});
  } else put(ref);
  return wrap;
}

function drawGrid(panel, pack) {
  const grid = panel.querySelector(".stk-grid");
  const head = panel.querySelector(".stk-name");
  grid.replaceChildren();
  if (!pack) { head.textContent = "Паков нет — создайте через меню"; return; }
  head.textContent = viewingPublic >= 0
    ? `🌐 ${pack.name} · от ${pack.ownerName || "?"} (${(pack.stickers || []).length})`
    : `${pack.name} (${(pack.stickers || []).length}/${MAX_PER_PACK})`;
  (pack.stickers || []).forEach((ref, i) => {
    const cell = h("button", { class: "stk-cell", title: viewingPublic >= 0 ? "" : "Правая кнопка — удалить стикер" });
    if (ref) {
      cell.append(createStickerNode(ref, 64));
      cell.onclick = () => { panel.remove(); sendSticker(ref); };
      if (viewingPublic < 0 && pack.ownerUid === state.me.uid) cell.oncontextmenu = (e) => { e.preventDefault(); removeSticker(i, pack); };
    }
    grid.append(cell);
  });
}

function drawPanel(panel) {
  drawGrid(panel, displayed());
}

function renderPanel(panel) {
  panel.replaceChildren(
    h("div", { class: "stk-head" },
      h("button", { class: "stk-btn", title: "Паки", onclick: () => packMenu(panel) }, "☰"),
      h("span", { class: "stk-name", text: loaded ? "" : "Загрузка паков…" }),
      h("button", { class: "stk-btn", title: "Добавить стикер", onclick: addStickerPick }, "＋")),
    h("div", { class: "stk-grid" }));
  if (!loaded) {
    loadPacks()
      .then(() => { if (panel.isConnected) drawPanel(panel); })
      .catch((e) => { toast("Ошибка стикеров: " + errText(e)); panel.querySelector(".stk-name").textContent = "Ошибка паков"; });
  } else drawPanel(panel);
}

export function toggleStickerPanel(foot) {
  const old = $("#stickerPanel");
  if (old) { old.remove(); return; }
  $("#footMenu")?.remove();
  const panel = h("div", { class: "foot-menu sticker-panel", id: "stickerPanel" });
  renderPanel(panel);
  const close = (e) => { if (!panel.contains(e.target) && !e.target.closest(".icon-btn")) { panel.remove(); document.removeEventListener("mousedown", close); } };
  document.addEventListener("mousedown", close);
  foot.append(panel);
}

function packMenu(panel) {
  $("#packMenu")?.remove();
  if (!loaded) { toast("Паки ещё загружаются"); return; }
  const menu = h("div", { class: "foot-menu", id: "packMenu" });
  const add = (label, act) => menu.append(h("button", { class: "foot-menu-item", text: label, onclick: () => { menu.remove(); act(); } }));
  packs.forEach((p, i) => add(`${currentIdx === i && viewingPublic < 0 ? "▸ " : "  "}${p.name} (${(p.stickers || []).length})${p.public ? " 🌐" : ""}`, () => { currentIdx = i; viewingPublic = -1; drawPanel(panel); }));
  add("＋ Создать новый пак", () => createPack(panel));
  if (viewingPublic < 0 && currentIdx >= 0) {
    add("🗑 Удалить выбранный пак", () => deletePack(panel));
    add(displayed()?.public ? "🔒 Убрать из общих" : "🌐 Сделать пак общим", () => togglePublic(panel));
  }
  add("🌐 Смотреть общие паки", () => publicMenu(panel));
  panel.append(menu);
}

async function createPack(panel) {
  const name = prompt("Название пака");
  if (!name || !name.trim()) return;
  try {
    if (packs.length >= MAX_PACKS) { toast("Максимум " + MAX_PACKS + " паков на пользователя"); return; }
    const id = "sp" + Date.now() + "_r" + Math.floor(Math.random() * 100000);
    await setDoc(packPath(id), {
      name: name.trim(), stickers: [], public: false,
      ownerId: state.me.uid, ownerName: state.me.name, updatedAt: Date.now()
    });
    await loadPacks();
    packs.forEach((p, i) => { if (p.id === id) currentIdx = i; });
    viewingPublic = -1;
    drawPanel(panel);
  } catch (e) { toast(errText(e)); }
}

async function deletePack(panel) {
  const pack = displayed();
  if (!pack || viewingPublic >= 0) return;
  if (!confirm(`Пак «${pack.name}» и все его стикеры будут удалены.`)) return;
  try {
    for (const s of (pack.stickers || [])) await deleteFile(s);
    await deleteDoc(packPath(pack.id));
    await loadPacks();
    drawPanel(panel);
  } catch (e) { toast(errText(e)); }
}

async function togglePublic(panel) {
  const pack = displayed();
  if (!pack || viewingPublic >= 0) return;
  try {
    await updateDoc(packPath(pack.id), { public: !pack.public });
    await loadPacks();
    toast(pack.public ? "Пак скрыт из общих" : "Пак теперь виден всем");
    drawPanel(panel);
  } catch (e) { toast(errText(e)); }
}

async function publicMenu(panel) {
  toast("Загружаем общие паки…");
  try {
    const snap = await getDocs(query(collectionGroup(db, "stickerPacks"), where("public", "==", true)));
    publicPacks = snap.docs
      .map((d) => {
        const ownerUid = d.ref.path.split("/")[1] || "";
        return { id: d.id, ownerUid, ...d.data() };
      })
      .filter((p) => p.ownerUid !== state.me.uid)
      .sort((a, b) => String(a.ownerName || "").localeCompare(String(b.ownerName || "")));
    if (!publicPacks.length) { toast("Общих паков пока нет"); return; }
    $("#packMenu")?.remove();
    const menu = h("div", { class: "foot-menu", id: "packMenu" });
    publicPacks.forEach((p, i) => menu.append(h("button", { class: "foot-menu-item", text: `${p.name} · от ${p.ownerName || "?"} (${(p.stickers || []).length})`, onclick: () => {
      menu.remove();
      if (confirm(`${p.name}\nАвтор: ${p.ownerName || "?"}\nСтикеров: ${(p.stickers || []).length}\n\nOK — установить копию, отмена — посмотреть`)) installCopy(p, panel);
      else { viewingPublic = i; drawPanel(panel); }
    } })));
    panel.append(menu);
  } catch (e) { toast(errText(e)); }
}

// установка копии: каждая картинка скачивается целиком (resolve чанков) и кладётся в свои данные
async function installCopy(src, panel) {
  toast("Устанавливаем копию…");
  try {
    if (packs.length >= MAX_PACKS) { toast("Максимум " + MAX_PACKS + " паков на пользователя"); return; }
    const id = "sp" + Date.now() + "_r" + Math.floor(Math.random() * 100000);
    const newName = src.name + " (копия)";
    const copied = [];
    for (const s of (src.stickers || [])) {
      if (copied.length >= MAX_PER_PACK) break;
      try { copied.push(await resolveMedia(s)); } catch (e) { /* битый стикер пропускаем */ }
    }
    await setDoc(packPath(id), {
      name: newName, stickers: copied, public: false,
      ownerId: state.me.uid, ownerName: state.me.name, updatedAt: Date.now()
    });
    await loadPacks();
    packs.forEach((p, i) => { if (p.id === id) currentIdx = i; });
    viewingPublic = -1;
    drawPanel(panel);
  } catch (e) { toast("Ошибка установки: " + errText(e)); }
}

async function addStickerPick() {
  const pack = displayed();
  if (viewingPublic >= 0) { toast("Это общий пак — установите копию через меню паков"); return; }
  if (!pack) { toast("Сначала выберите или создайте пак"); return; }
  let input = document.getElementById("fileSticker");
  if (!input) { input = h("input", { type: "file", accept: "image/*", id: "fileSticker" }); input.hidden = true; document.body.append(input); }
  input.onchange = async () => {
    const f = input.files[0]; input.value = "";
    if (!f) return;
    try {
      if ((pack.stickers || []).length >= MAX_PER_PACK) { toast("В паке максимум " + MAX_PER_PACK + " стикеров"); return; }
      const b64 = await compressStickerFile(f);
      const ref = await storeBig(b64);
      const stickers = [...(pack.stickers || []), ref];
      await updateDoc(packPath(pack.id), { stickers, updatedAt: Date.now() });
      await loadPacks();
      const p = $("#stickerPanel");
      if (p) drawPanel(p);
    } catch (e) { toast(errText(e)); }
  };
  input.click();
}

async function removeSticker(pos, pack) {
  if (!confirm(`Удалить стикер из пака «${pack.name}»?`)) return;
  try {
    const stickers = (pack.stickers || []).filter((_, i) => i !== pos);
    await deleteFile((pack.stickers || [])[pos]);
    await updateDoc(packPath(pack.id), { stickers, updatedAt: Date.now() });
    await loadPacks();
    const p = $("#stickerPanel");
    if (p) drawPanel(p);
  } catch (e) { toast(errText(e)); }
}

// отправка через событие — chat.js ловит и отправляет
export function sendSticker(ref) {
  if (!ref) return;
  document.dispatchEvent(new CustomEvent("sticker:send", { detail: ref }));
}
