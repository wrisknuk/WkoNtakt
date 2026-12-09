// stickers.js — паки стикеров: свои, общие, установка копий. Формат как в приложении:
// документ пака { name, ownerUid, ownerName, isPublic, stickers: [base64|chunk:…] }
import { db, doc, collection, query, where, getDocs, addDoc, updateDoc, deleteDoc, arrayUnion, serverTimestamp } from "./firebase.js";
import { state } from "./state.js";
import { $, h, toast, errText, compressImage } from "./utils.js";
import { isChunkRef, storeBig, resolveMedia } from "./media.js";

const COL = "stickerPacks";
const MAX_PER_PACK = 40; // сверить с PikApi.MAX_STICKERS_PER_PACK

let packs = [], publicPacks = [];
let currentIdx = -1, viewingPublic = -1, loaded = false;
const cache = new Map(); // resolve чанковых стикеров

async function loadPacks() {
  const snap = await getDocs(query(collection(db, COL), where("ownerUid", "==", state.me.uid)));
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

// нода стикера для сообщений и сетки: chunk — resolve в фоне, на месте показываем «Стикер»
export function createStickerNode(ref, size) {
  const wrap = h("span", { class: "stk-holder" });
  const put = (data) => {
    const img = h("img", { class: "m-sticker-img", src: data, alt: "Стикер" });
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
    ? `🌐 ${pack.name} · от ${pack.ownerName || "?"} (${pack.stickers.length})`
    : `${pack.name} (${pack.stickers.length}/${MAX_PER_PACK})`;
  pack.stickers.forEach((ref, i) => {
    const cell = h("button", { class: "stk-cell", title: viewingPublic >= 0 ? "" : "Правая кнопка — удалить стикер" });
    if (ref) {
      cell.append(createStickerNode(ref, 64));
      cell.onclick = () => { panel.remove(); sendSticker(ref); };
      if (viewingPublic < 0) cell.oncontextmenu = (e) => { e.preventDefault(); removeSticker(i, pack); };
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
  packs.forEach((p, i) => add(`${currentIdx === i && viewingPublic < 0 ? "▸ " : "  "}${p.name} (${p.stickers.length})${p.isPublic ? " 🌐" : ""}`, () => { currentIdx = i; viewingPublic = -1; drawPanel(panel); }));
  add("＋ Создать новый пак", () => createPack(panel));
  if (viewingPublic < 0 && currentIdx >= 0) {
    add("🗑 Удалить выбранный пак", () => deletePack(panel));
    add(displayed()?.isPublic ? "🔒 Убрать из общих" : "🌐 Сделать пак общим", () => togglePublic(panel));
  }
  add("🌐 Смотреть общие паки", () => publicMenu(panel));
  panel.append(menu);
}

function createPack(panel) {
  const name = prompt("Название пака");
  if (!name || !name.trim()) return;
  addDoc(collection(db, COL), { name: name.trim(), ownerUid: state.me.uid, ownerName: state.me.name, isPublic: false, stickers: [], createdAt: serverTimestamp() })
    .then(() => loadPacks().then(() => {
      packs.forEach((p, i) => { if (p.name === name.trim()) currentIdx = i; });
      viewingPublic = -1;
      drawPanel(panel);
    }))
    .catch((e) => toast(errText(e)));
}

function deletePack(panel) {
  const pack = displayed();
  if (!pack || viewingPublic >= 0) return;
  if (!confirm(`Пак «${pack.name}» и все его стикеры будут удалены.`)) return;
  deleteDoc(doc(db, COL, pack.id))
    .then(() => loadPacks().then(() => drawPanel(panel)))
    .catch((e) => toast(errText(e)));
}

function togglePublic(panel) {
  const pack = displayed();
  if (!pack || viewingPublic >= 0) return;
  updateDoc(doc(db, COL, pack.id), { isPublic: !pack.isPublic })
    .then(() => loadPacks().then(() => { toast(pack.isPublic ? "Пак скрыт из общих" : "Пак теперь виден всем"); drawPanel(panel); }))
    .catch((e) => toast(errText(e)));
}

function publicMenu(panel) {
  toast("Загружаем общие паки…");
  getDocs(query(collection(db, COL), where("isPublic", "==", true)))
    .then((snap) => {
      publicPacks = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((p) => p.ownerUid !== state.me.uid);
      if (!publicPacks.length) { toast("Общих паков пока нет"); return; }
      $("#packMenu")?.remove();
      const menu = h("div", { class: "foot-menu", id: "packMenu" });
      publicPacks.forEach((p, i) => menu.append(h("button", { class: "foot-menu-item", text: `${p.name} · от ${p.ownerName || "?"} (${p.stickers.length})`, onclick: () => {
        menu.remove();
        if (confirm(`${p.name}\nАвтор: ${p.ownerName || "?"}\nСтикеров: ${p.stickers.length}\n\nOK — установить копию, отмена — посмотреть`)) installCopy(p, panel);
        else { viewingPublic = i; drawPanel(panel); }
      } })));
      panel.append(menu);
    })
    .catch((e) => toast(errText(e)));
}

function installCopy(src, panel) {
  toast("Устанавливаем копию…");
  addDoc(collection(db, COL), {
    name: src.name + " (копия)", ownerUid: state.me.uid, ownerName: state.me.name,
    isPublic: false, stickers: [...src.stickers], createdAt: serverTimestamp()
  })
    .then(() => loadPacks().then(() => {
      packs.forEach((p, i) => { if (p.name === src.name + " (копия)") currentIdx = i; });
      viewingPublic = -1;
      drawPanel(panel);
    }))
    .catch((e) => toast("Ошибка установки: " + errText(e)));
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
      const b64 = await compressImage(f, { max: 256, square: true }); // как compressSticker в приложении
      const ref = await storeBig(b64);
      await updateDoc(doc(db, COL, pack.id), { stickers: arrayUnion(ref) });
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
    await updateDoc(doc(db, COL, pack.id), { stickers: pack.stickers.filter((_, i) => i !== pos) });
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
