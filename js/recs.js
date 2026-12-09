import { db, doc, collection, getDocs, query, where, orderBy, limit } from "./firebase.js";
import { state, bus } from "./state.js";
import { $, h, avatar, toast, errText } from "./utils.js";
import { openViewer } from "./viewer.js";
import { when } from "./wall.js";
import { openChannel } from "./search.js";
import { subsOf, membersOf } from "./dialogs.js";
import { resolveMedia, imgSrc } from "./media.js";

const setNav = (id) => ["navMessages", "navRecs", "navWall"].forEach((x) => $("#" + x)?.classList.toggle("on", x === id));

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = a[j], a[i]]; }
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
      const items = s3.docs.map((d) => {
        const x = d.data();
        return { id: d.id, channelId: x.channelId || x.chatId || "", channel: null, text: x.text || "", image: x.image || "", createdAt: x.createdAt, authorId: x.authorId || "" };
      }).filter((p) => appIds.has(p.channelId));
      // подписываем к каждому посту его канал и сортируем по свежести
      const byId = new Map([...channels.values()].filter((x) => x.kind === "app").map((x) => [x.id, x.data]));
      for (const p of items) { p.channel = byId.get(p.channelId); }
      posts.push(...items.filter((p) => p.channel));
    } catch (e) { denied = true; }
  }

  const visible = posts.filter((p) => p.text || p.image);
  visible.sort((a, b) => (ts(b.createdAt) || 0) - (ts(a.createdAt) || 0));
  return { posts: shuffle(visible).slice(0, 60), denied };
}
