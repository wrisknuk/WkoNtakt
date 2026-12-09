import { db, doc, collection, getDocs, query, where, orderBy, limit } from "./firebase.js";
import { state, bus } from "./state.js";
import { $, h, avatar, toast, errText, ts } from "./utils.js";
import { openViewer } from "./viewer.js";
import { when } from "./wall.js";
import { openChannel } from "./search.js";
import { subsOf, membersOf } from "./dialogs.js";
import { resolveMedia, imgSrc } from "./media.js";

const setNav = (id) => ["navMessages", "navRecs", "navWall"].forEach((x) => $("#" + x)?.classList.toggle("on", x === id));

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

// подписан ли я на канал (поддерживаем оба формата каналов)
function joinedOf(c) {
  if (c.channelRef || !Array.isArray(c.members)) return subsOf(c).includes(state.me.uid) || c.adminId === state.me.uid;
  return membersOf(c).includes(state.me.uid);
}

async function loadPosts() {
  const channels = new Map();
  for (const c of state.chats.values()) {
    if (c.type !== "channel") continue;
    const ref = c.channelRef || c.id;
    const kind = c.channelRef ? "app" : "web";
    channels.set(kind + ":" + ref, { kind, id: ref, data: { ...c, id: ref } });
  }
  try {
    const s = await getDocs(query(collection(db, "chats"), where("type", "==", "channel"), limit(30)));
    s.docs.forEach((d) => { if (!channels.has("web:" + d.id)) channels.set("web:" + d.id, { kind: "web", id: d.id, data: { id: d.id, ...d.data() } }); });
  } catch (e) {}
  try {
    // каналы из приложения живут в отдельной коллекции channels
    const s2 = await getDocs(query(collection(db, "channels"), limit(50)));
    s2.docs.forEach((d) => { if (!channels.has("app:" + d.id)) channels.set("app:" + d.id, { kind: "app", id: d.id, data: { id: d.id, ...d.data() } }); });
  } catch (e) {}

  const appIds = new Set([...channels.values()].filter((x) => x.kind === "app").map((x) => x.id));
  const posts = [];
  let denied = false;

  // посты веб-каналов: в подколлекции messages каждого чата-канала
  const res = await Promise.allSettled([...channels.values()].filter((x) => x.kind === "web").map(async (c) => {
    const s = await getDocs(query(collection(db, "chats", c.id, "messages"), orderBy("createdAt", "desc"), limit(6)));
    return s.docs.map((d) => ({ id: d.id, channel: c.data, ...d.data() }));
  }));
  posts.push(...res.flatMap((r) => (r.status === "fulfilled" ? r.value : [])));
  if (res.some((r) => r.status === "rejected")) denied = true;

  // посты каналов из приложения: верхнеуровневая коллекция channelPosts
  if (appIds.size) {
    try {
      const s3 = await getDocs(query(collection(db, "channelPosts"), limit(100)));
      const byId = new Map([...channels.values()].filter((x) => x.kind === "app").map((x) => [x.id, x.data]));
      const items = s3.docs.map((d) => {
        const x = d.data();
        return { id: d.id, channelId: x.channelId || x.chatId || "", channel: byId.get(x.channelId || x.chatId) || null, text: x.text || "", image: x.image || "", createdAt: x.createdAt, authorId: x.authorId || "" };
      }).filter((p) => p.channel);
      posts.push(...items);
    } catch (e) { denied = true; }
  }

  const visible = posts.filter((p) => p.text || p.image);
  visible.sort((a, b) => (ts(b.createdAt) || 0) - (ts(a.createdAt) || 0));
  return { posts: shuffle(visible).slice(0, 60), denied };
}

function card(p) {
  const c = p.channel, joined = joinedOf(c);
  // фото из приложения — голый base64 или чанк: resolve, потом data:URL (иначе 414)
  const picBox = p.image ? h("div") : null;
  if (p.image) resolveMedia(p.image).then((raw) => {
    const url = imgSrc(raw);
    picBox.replaceChildren(h("img", { class: "rec-pic", src: url, alt: "Фото", onclick: () => openViewer(url) }));
  }).catch(() => {});
  return h("div", { class: "rec-post" },
    avatar(c.avatar, c.name, 44),
    h("div", { class: "rec-body" },
      h("div", { class: "rec-top" },
        h("button", { class: "link rec-name", type: "button", text: c.name || "Канал", onclick: () => openChannel(c) }),
        h("span", { class: "rec-time", text: when(p.createdAt) })),
      picBox,
      p.text ? h("div", { class: "rec-txt", text: p.text }) : null,
      h("div", { class: "rec-foot" },
        h("button", { class: "mini" + (joined ? "" : " main"), type: "button", onclick: () => openChannel(c) }, joined ? "Открыть канал" : "Подписаться"))));
}

async function show() {
  bus.emit("chat:close");
  setNav("navRecs");
  $("#app").classList.add("chat-open");

  const list = h("div", { class: "feed-body" }, h("div", { class: "empty", text: "Загружаю публикации…" }));
  const again = h("button", { class: "leave", type: "button", onclick: show }, "Перемешать");
  const box = h("div", { class: "feed" },
    h("div", { class: "chat-head" },
      h("button", { class: "back-link", type: "button", onclick: () => bus.emit("chat:close") }, "‹ Диалоги"),
      h("div", { class: "chat-meta" }, h("div", { class: "chat-title", text: "Рекомендации" }), h("div", { class: "chat-sub", text: "Публикации из каналов вперемешку" })),
      again),
    list);
  $("#chat").replaceChildren(box);

  let r;
  try { r = await loadPosts(); } catch (e) { r = null; toast(errText(e)); }
  if (!box.isConnected) return;
  list.replaceChildren();
  if (!r || !r.posts.length) { list.append(h("div", { class: "empty", text: "Пока нет публикаций в каналах" })); return; }
  r.posts.forEach((p) => list.append(card(p)));
  if (r.denied) list.append(h("div", { class: "rec-note", text: "Часть каналов скрыта: опубликуйте обновлённый файл firestore.main.rules, чтобы видеть посты всех каналов." }));
}

export function initRecs() {
  $("#navRecs").onclick = show;
  bus.on("chat:open", () => setNav("navMessages"));
  bus.on("chat:close", () => setNav("navMessages"));
  bus.on("auth:out", () => setNav("navMessages"));
}
