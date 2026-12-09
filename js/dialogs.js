import { db, collection, query, where, onSnapshot, getDocs } from "./firebase.js";
import { state, bus } from "./state.js";
import { $, h, avatar, fmtTime, ts, plural, toast, errText } from "./utils.js";
import { getUser, cachedUser } from "./users.js";

let unsubMain = null;
let mainChats = new Map();   // чаты из коллекции chats
const chanChats = new Map(); // каналы из коллекции channels (формат приложения)
const CH = "ch_";            // префикс, чтобы не путать каналы с чатами
const seen = new Set();

// участники: приложение хранит карту {uid: true}, веб — массив. Поддерживаем оба формата
export const membersOf = (c) => Array.isArray(c.members) ? c.members : Object.keys(c.members || {});
// подписчики канала: поле subscribers — карта {uid: true}
export const subsOf = (c) => Array.isArray(c.subscribers) ? c.subscribers : Object.keys(c.subscribers || {});
export const isChannel = (c) => c.type === "channel";
// нормализация id личного диалога: приложение писало dm_uid1_uid2, веб — uid1_uid2
export const normDirectId = (id) => (id || "").startsWith("dm_") ? id.slice(3) : id;
export const CH_PREFIX = CH;

export function chatInfo(c) {
  if (isChannel(c)) {
    const n = subsOf(c).length;
    const base = c.handle ? "@" + c.handle : "Канал";
    return { title: c.name || "Канал", sub: `${base} · ${n} ${plural(n, "подписчик", "подписчика", "подписчиков")}`, avatar: c.avatar, channel: true };
  }
  const otherId = membersOf(c).find((x) => x !== state.me.uid) || state.me.uid;
  const u = cachedUser(otherId);
  if (!u) {
    getUser(otherId).then(() => { renderChats(); if (state.currentId === c.id) bus.emit("chat:head"); });
    return { title: "…", sub: "", avatar: "" };
  }
  return { title: u.name, sub: "@" + u.username, avatar: u.avatar };
}

// из двух близнецов оставляем более полезный: с сообщениями, затем более свежий
function better(a, b) {
  if (!!a.lastMessage !== !!b.lastMessage) return a.lastMessage ? a : b;
  return ts(b.updatedAt) > ts(a.updatedAt) ? b : a;
}

function merge() {
  const old = state.chats;
  const next = new Map(mainChats);
  for (const [id, c] of chanChats) next.set(id, c);
  next.forEach((_, id) => seen.add(id));
  let gone = false;
  if (state.currentId && old.has(state.currentId) && !next.has(state.currentId)) {
    if (seen.has(state.currentId)) gone = true; else next.set(state.currentId, old.get(state.currentId));
  }
  state.chats = next;
  renderChats();
  bus.emit("chats:updated");
  if (gone) { bus.emit("chat:close"); toast("Чат удалён или больше недоступен"); }
}

function listen() {
  unsubMain?.();
  mainChats = new Map();
  loadChannelSide();
  // members — карта {uid: true} (формат приложения), запрос по ключу карты
  unsubMain = onSnapshot(query(collection(db, "chats"), where(`members.${state.me.uid}`, "==", true)), (snap) => {
    mainChats = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]));
    merge();
  }, (e) => toast(errText(e)));
}

// каналы из приложения: я подписан или я владелец
async function loadChannelSide() {
  const uid = state.me.uid;
  try {
    const [subs, own] = await Promise.all([
      getDocs(query(collection(db, "channels"), where(`subscribers.${uid}`, "==", true))),
      getDocs(query(collection(db, "channels"), where("adminId", "==", uid)))
    ]);
    chanChats.clear();
    for (const d of subs.docs) chanChats.set(CH + d.id, { id: CH + d.id, channelRef: d.id, ...d.data() });
    for (const d of own.docs) if (!chanChats.has(CH + d.id)) chanChats.set(CH + d.id, { id: CH + d.id, channelRef: d.id, ...d.data() });
    merge();
  } catch (e) { toast(errText(e)); }
}

export function renderChats() {
  if (state.searching) return;
  const list = $("#dialogs");
  list.replaceChildren();
  const arr = [...state.chats.values()].sort((a, b) => ts(b.updatedAt) - ts(a.updatedAt));
  if (!arr.length) {
    list.append(h("div", { class: "empty", text: "Список контактов пуст. Найдите кого-нибудь по @юзернейму в поиске сверху." }));
    return;
  }
  // дедупликация на показе: dm_uid1_uid2 и uid1_uid2 — один диалог, показываем один раз
  const shown = new Set();
  for (const c of arr) {
    const key = isChannel(c) ? c.id : normDirectId(c.id);
    if (shown.has(key)) continue;
    shown.add(key);
    const i = chatInfo(c);
    let prev = "Нет сообщений";
    const lm = c.lastMessage;
    if (lm) {
      const body = lm.text || (lm.image ? "Фото" : "");
      prev = (lm.senderId === state.me.uid && !i.channel ? "Вы: " : "") + body;
    }
    list.append(
      h("button", { class: "dlg" + (c.id === state.currentId ? " on" : ""), onclick: () => bus.emit("chat:open", c.id) },
        avatar(i.avatar, i.title, 50),
        h("div", { class: "dlg-meta" },
          h("div", { class: "dlg-top" }, h("span", { class: "dlg-name", text: i.title }), h("span", { class: "dlg-time", text: fmtTime(c.updatedAt) })),
          h("div", { class: "dlg-prev", text: prev })))
    );
  }
}

export function initDialogs() {
  bus.on("auth:in", listen);
  bus.on("auth:out", () => {
    unsubMain?.(); unsubMain = null;
    mainChats = new Map(); chanChats.clear(); seen.clear();
    $("#dialogs").replaceChildren();
  });
  bus.on("chats:render", renderChats);
  bus.on("channels:refresh", loadChannelSide);
}
