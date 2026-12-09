import {
  db, doc, collection, query, orderBy, limitToLast, onSnapshot, addDoc, updateDoc, setDoc, getDoc, serverTimestamp
} from "./firebase.js";
import { state, bus } from "./state.js";
import { $, h, avatar, fmtClock, fmtDay, toast, errText, compressImage, hueOf, ts } from "./utils.js";
import { getUser, cachedUser } from "./users.js";
import { chatInfo, membersOf } from "./dialogs.js";
import { openViewer } from "./viewer.js";
import { toggleStickerPanel, createStickerNode } from "./stickers.js";
import { storeBig, resolveMedia, rawOf, imgSrc } from "./media.js";

let unsub = null;
let pending = freshPending();
let lastMsgs = [];
const pollData = new Map(); // {scopeId}__{msgId} -> {uid: номер варианта}

const MAX_PHOTOS = 6;
const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const VOICE_MAX_MS = 60000;

const ICON_CLIP = '<svg viewBox="0 0 24 24"><path d="M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.8-8.8a3.7 3.7 0 0 1 5.2 5.2l-8.8 8.8a1.8 1.8 0 0 1-2.6-2.6l8-8"/></svg>';
const ICON_SMILE = '<svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16zM8.5 11a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zm7-1.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zM12 17.5c2.03 0 3.8-1.11 4.75-2.75h-9.5c.95 1.64 2.72 2.75 4.75 2.75z"/></svg>';
const ICON_MIC = '<svg viewBox="0 0 24 24"><path d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-2.08A7 7 0 0 0 19 12h-2z"/></svg>';
const svgEl = (s) => { const t = document.createElement("span"); t.innerHTML = s; return t.firstElementChild; };

// канал из приложения (коллекция channels) или с сайта (документ в chats)
const isAppChannel = (c) => !!c.channelRef;
const chOwner = (c) => c.adminId || c.ownerId;
// для опросов и прочего скоуп — реальный id канала, без префикса ch_
const scopeOf = (c) => c.channelRef || c.id;

function freshPending() {
  return { images: [], thumb: "", voice: null, voiceMime: "", audio: null, audioName: "", audioMime: "", video: null, videoName: "", videoMime: "", videoThumb: null, poll: null };
}
const pendingEmpty = () => !pending.images.length && !pending.voice && !pending.audio && !pending.video && !pending.poll;

const dataUrlMime = (s) => (typeof s === "string" && s.startsWith("data:")) ? s.slice(5, s.indexOf(";")) : "";

const readAsDataURL = (f) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(r.result);
  r.onerror = () => rej(new Error("Не удалось прочитать файл"));
  r.readAsDataURL(f);
});
const blobToDataUrl = (b) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(r.result);
  r.onerror = () => rej(new Error("Не удалось прочитать запись"));
  r.readAsDataURL(b);
});

function videoThumbOf(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    v.muted = true;
    v.preload = "metadata";
    v.src = url;
    v.addEventListener("loadeddata", () => {
      let out = "";
      try {
        const c = document.createElement("canvas");
        const scale = Math.min(1, 360 / Math.max(v.videoWidth, v.videoHeight));
        c.width = Math.round(v.videoWidth * scale);
        c.height = Math.round(v.videoHeight * scale);
        c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
        out = c.toDataURL("image/jpeg", 0.6);
      } catch (e) {}
      URL.revokeObjectURL(url);
      resolve(out);
    });
    v.addEventListener("error", () => { URL.revokeObjectURL(url); resolve(""); });
  });
}

// ===== запись голоса =====
let recorder = null, recChunks = [], recTick = null;

async function toggleRecording() {
  if (recorder) { finishRecording(true); return; }
  if (!navigator.mediaDevices?.getUserMedia) { toast("Запись голоса недоступна в этом браузере"); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    recorder = new MediaRecorder(stream, { audioBitsPerSecond: 32000 });
    recChunks = [];
    recorder.ondataavailable = (e) => { if (e.data.size) recChunks.push(e.data); };
    recorder.start();
    const micBtn = $("#micBtn");
    micBtn.classList.add("rec");
    let sec = 0;
    micBtn.textContent = "0:00";
    recTick = setInterval(() => {
      sec++;
      micBtn.textContent = Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0");
      if (sec * 1000 >= VOICE_MAX_MS) finishRecording(true);
    }, 1000);
  } catch (e) { toast("Микрофон недоступен: " + e.message); }
}

function finishRecording(keep) {
  if (!recorder) return;
  const rec = recorder, chunks = recChunks;
  clearInterval(recTick); recTick = null;
  const micBtn = $("#micBtn");
  if (micBtn) { micBtn.classList.remove("rec"); micBtn.innerHTML = ICON_MIC; }
  rec.onstop = async () => {
    rec.stream.getTracks().forEach((t) => t.stop());
    recorder = null;
    if (!keep) return;
    try {
      const blob = new Blob(chunks, { type: chunks[0]?.type || "audio/webm" });
      if (blob.size > MAX_MEDIA_BYTES) { toast("Голосовое получилось слишком длинным"); return; }
      pending.voice = await blobToDataUrl(blob);
      pending.voiceMime = blob.type || "audio/webm";
      renderAttach();
    } catch (e) { toast(e.message); }
  };
  rec.stop();
}

// mime аудио по имени файла (для сообщений из приложения, где mime не записан)
const audioMimeOf = (name) => {
  const n = (name || "").toLowerCase();
  if (n.endsWith(".ogg") || n.endsWith(".opus")) return "audio/ogg";
  if (n.endsWith(".wav")) return "audio/wav";
  if (n.endsWith(".aac") || n.endsWith(".m4a") || n.endsWith(".mp4")) return "audio/mp4";
  return "audio/mpeg";
};

// ===== чат =====
function senderOf(c, m) {
  if (c.type === "channel") return { name: m.authorName || c.name, avatar: c.avatar };
  return cachedUser(m.senderId) || { name: "…", avatar: "" };
}

function showPlaceholder() {
  $("#chat").replaceChildren(h("div", { class: "chat-empty" }, "Выберите контакт слева — или найдите кого-нибудь по @юзернейму."));
}

function openChat(id) {
  const c = state.chats.get(id);
  if (!c) return;
  state.currentId = id; pending = freshPending(); lastMsgs = [];
  unsub?.();
  $("#chat").replaceChildren(h("div", { class: "chat-head", id: "head" }), h("div", { class: "msgs", id: "msgs" }), h("div", { id: "foot" }));
  renderHead(); renderFoot();
  $("#app").classList.add("chat-open");
  bus.emit("chats:render");

  // посты каналов из приложения лежат в channelPosts/{канал}/posts, остальное — в messages
  const col = isAppChannel(c) ? collection(db, "channelPosts", c.channelRef, "posts") : collection(db, "chats", id, "messages");
  const q = query(col, orderBy("createdAt"), limitToLast(150));
  unsub = onSnapshot(q, (snap) => {
    if (state.currentId !== id) return;
    lastMsgs = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    drawMessages();
    const missing = [...new Set(lastMsgs.map((m) => m.senderId || m.authorId))].filter((u) => u && !cachedUser(u));
    if (missing.length && c.type !== "channel") Promise.all(missing.map(getUser)).then(() => { if (state.currentId === id) drawMessages(); });
  }, (e) => toast(errText(e)));
}

function closeChat() {
  unsub?.(); unsub = null;
  state.currentId = null; pending = freshPending();
  $("#app").classList.remove("chat-open");
  showPlaceholder();
  bus.emit("chats:render");
}

function renderHead() {
  const c = state.chats.get(state.currentId), head = $("#head");
  if (!c || !head) return;
  const i = chatInfo(c);
  const sub = c.type === "channel" && c.about ? `${i.sub} · ${c.about}` : i.sub;
  const owner = c.type === "channel" ? chOwner(c) : null;
  const showInfo = () => bus.emit("chat:info", c.id);
  const meta = h("div", { class: "chat-meta", onclick: showInfo }, h("div", { class: "chat-title", text: i.title }), h("div", { class: "chat-sub", text: sub }));
  meta.style.cursor = "pointer";
  const ava = avatar(i.avatar, i.title, 36);
  ava.style.cursor = "pointer";
  ava.addEventListener("click", showInfo);
  head.replaceChildren(
    h("button", { class: "back-link", onclick: closeChat }, "‹ Диалоги"),
    meta,
    c.type === "channel" && owner !== state.me.uid ? h("button", { class: "leave", onclick: leaveChannel }, "Отписаться") : null,
    c.type === "channel" && owner === state.me.uid ? h("button", { class: "leave", onclick: () => bus.emit("chat:edit", scopeOf(c)) }, "Изменить") : null,
    c.type === "direct" ? h("button", { class: "leave", style: "color:var(--danger)", onclick: () => bus.emit("chat:delete", c.id) }, "Удалить") : null,
    ava
  );
}

async function leaveChannel() {
  const c = state.chats.get(state.currentId);
  if (!c || !confirm(`Отписаться от «${c.name}»?`)) return;
  try {
    if (isAppChannel(c)) {
      // канал приложения: убираю себя из карты subscribers документа channels
      const subs = { ...(c.subscribers || {}) };
      delete subs[state.me.uid];
      await updateDoc(doc(db, "channels", c.channelRef), { subscribers: subs });
    } else {
      // канал с сайта: перезаписываю members без моего uid
      const rest = membersOf(c).filter((x) => x !== state.me.uid);
      await updateDoc(doc(db, "chats", c.id), { members: Object.fromEntries(rest.map((u) => [u, true])) });
    }
    state.chats.delete(c.id);
    closeChat();
  } catch (e) { toast(errText(e)); }
}

// ===== композер =====
function footMenu(items) {
  $("#stickerPanel")?.remove();
  $("#footMenu")?.remove();
  const menu = h("div", { class: "foot-menu", id: "footMenu" });
  for (const it of items) menu.append(h("button", { class: "foot-menu-item", text: it.label, onclick: () => { menu.remove(); it.act(); } }));
  const close = (e) => { if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener("mousedown", close); } };
  document.addEventListener("mousedown", close);
  $("#foot").append(menu);
}

function attachMenu() {
  footMenu([
    { label: `Фото (до ${MAX_PHOTOS})`, act: () => $("#fileImage").click() },
    { label: "Аудио (до 5 МБ)", act: () => $("#fileAudio").click() },
    { label: "Видео (до 5 МБ)", act: () => $("#fileVideo").click() },
    { label: "Опрос", act: showPollDialog },
    { label: "Стикеры", act: () => toggleStickerPanel($("#foot")) }
  ]);
}

function showPollDialog() {
  const q = h("input", { placeholder: "Вопрос" });
  const ta = h("textarea", { rows: "4", placeholder: "Варианты, каждый с новой строки (от 2 до 6)" });
  const overlay = h("div", { class: "modal", onclick: (e) => { if (e.target === overlay) overlay.remove(); } },
    h("div", { class: "pop" },
      h("div", { class: "pop-head", text: "Опрос к сообщению" }),
      h("div", { class: "pop-body" }, q, ta),
      h("div", { class: "pop-foot" },
        h("button", { class: "btn light", text: "Отмена", onclick: () => overlay.remove() }),
        h("button", { class: "btn", text: "Прикрепить", onclick: () => {
          const question = q.value.trim();
          const options = ta.value.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 6);
          if (!question || options.length < 2) { toast("Нужен вопрос и хотя бы 2 варианта"); return; }
          pending.poll = { q: question, options };
          overlay.remove();
          renderAttach();
        } }))));
  document.body.append(overlay);
}

function renderFoot() {
  const c = state.chats.get(state.currentId), foot = $("#foot");
  if (!c || !foot) return;
  foot.replaceChildren();
  const owner = c.type === "channel" ? chOwner(c) : null;
  if (c.type === "channel" && owner !== state.me.uid) {
    foot.append(h("div", { class: "readonly", text: "Писать в канале может только его владелец" }));
    return;
  }
  const ta = h("textarea", { id: "input", rows: "2", placeholder: c.type === "channel" ? "Опубликовать в канале…" : "Чирикни что-нибудь…" });
  ta.addEventListener("input", () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 160) + "px"; });
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !matchMedia("(pointer:coarse)").matches) { e.preventDefault(); sendMessage(); }
  });
  foot.append(
    h("div", { id: "attachSlot" }),
    h("div", { class: "composer" }, ta,
      h("div", { class: "composer-bar" },
        h("div", { class: "composer-actions" },
          h("button", { class: "icon-btn", type: "button", title: "Прикрепить", onclick: attachMenu }, svgEl(ICON_CLIP)),
          h("button", { class: "icon-btn", type: "button", title: "Стикеры", onclick: () => toggleStickerPanel($("#foot")) }, svgEl(ICON_SMILE)),
          h("button", { class: "icon-btn", id: "micBtn", type: "button", title: "Голосовое сообщение", onclick: toggleRecording }, svgEl(ICON_MIC))),
        h("button", { class: "btn", type: "button", onclick: () => sendMessage() }, "Отправить")))
  );
  renderAttach();
}

function renderAttach() {
  const slot = $("#attachSlot");
  if (!slot) return;
  const wrap = h("div", { class: "chips" });
  const chip = (label, clear) => h("div", { class: "chip" }, h("span", { text: label }), h("button", { class: "chip-x", text: "✕", onclick: clear }));
  if (pending.images.length) wrap.append(chip(`Фото ${pending.images.length}/${MAX_PHOTOS}`, () => { pending.images = []; pending.thumb = ""; renderAttach(); }));
  if (pending.voice) wrap.append(chip("Голосовое сообщение", () => { pending.voice = null; pending.voiceMime = ""; renderAttach(); }));
  if (pending.audio) wrap.append(chip("Аудио: " + pending.audioName, () => { pending.audio = null; pending.audioMime = ""; renderAttach(); }));
  if (pending.video) wrap.append(chip("Видео: " + pending.videoName, () => { pending.video = null; pending.videoName = ""; pending.videoMime = ""; pending.videoThumb = null; renderAttach(); }));
  if (pending.poll) wrap.append(chip("Опрос: " + pending.poll.q, () => { pending.poll = null; renderAttach(); }));
  slot.replaceChildren(wrap);
}

function previewText(sticker, text) {
  if (sticker) return "Стикер";
  if (pending.poll) return "📊 " + pending.poll.q;
  if (pending.video) return "Видео";
  if (pending.audio) return "Аудио: " + (pending.audioName || "файл");
  if (pending.voice) return "Голосовое сообщение";
  if (pending.images.length > 1) return `Фото (${pending.images.length})`;
  if (pending.images.length) return "Фото";
  return text.slice(0, 120);
}

// ===== опросы: голоса в pollVotes/{scopeId}__{msgId}, как в приложении =====
async function hydratePolls(c) {
  const targets = lastMsgs.filter((m) => m.pollQuestion && m.pollOptions);
  const missing = targets.filter((m) => !pollData.has(scopeOf(c) + "__" + m.id));
  if (!missing.length) return;
  await Promise.all(missing.map(async (m) => {
    try {
      const s = await getDoc(doc(db, "pollVotes", scopeOf(c) + "__" + m.id));
      pollData.set(scopeOf(c) + "__" + m.id, s.exists() ? (s.data().votes || {}) : {});
    } catch (e) { pollData.set(scopeOf(c) + "__" + m.id, {}); }
  }));
  if (state.currentId === c.id) drawMessages();
}

async function votePoll(c, m, idx) {
  const key = scopeOf(c) + "__" + m.id;
  const votes = { ...(pollData.get(key) || {}) };
  if (votes[state.me.uid] === idx) return;
  votes[state.me.uid] = idx;
  try {
    await setDoc(doc(db, "pollVotes", key), { scopeId: scopeOf(c), msgId: m.id, votes }, { merge: true });
    pollData.set(key, votes);
    drawMessages();
  } catch (e) { toast(errText(e)); }
}

// ===== отрисовка =====
function drawMessages() {
  const box = $("#msgs"), c = state.chats.get(state.currentId);
  if (!box || !c) return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120 || !box.childElementCount;
  box.replaceChildren();
  if (!lastMsgs.length) box.append(h("div", { class: "chat-empty", text: c.type === "channel" ? "В канале пока нет публикаций" : "Сообщений пока нет. Напишите первым!" }));

  let lastDay = "", prev = null, prevDate = null;
  for (const m of lastMsgs) {
    // числа (формат приложения) и Firestore Timestamp — оба формата
    const d = new Date(ts(m.createdAt) || Date.now());
    const day = d.toDateString();
    if (day !== lastDay) { box.append(h("div", { class: "day" }, h("span", { text: fmtDay(m.createdAt) }))); lastDay = day; prev = null; }
    const senderKey = m.senderId || m.authorId;
    const grouped = prev && (prev.senderId || prev.authorId) === senderKey && d - prevDate < 5 * 60 * 1000;
    const u = senderOf(c, m);

    const body = h("div", { class: "m-body" });
    if (!grouped) body.append(h("div", { class: "m-top" }, h("span", { class: "m-name", text: u.name }), h("span", { class: "m-time", text: fmtClock(m.createdAt) })));

    if (m.sticker) body.append(createStickerNode(m.sticker, 200));
    const pics = m.images?.length ? m.images : (m.image ? [m.image] : []);
    if (pics.length) {
      const wrap = h("div", { class: "m-imgs" });
      for (const src of pics) wrap.append(h("img", { class: "m-pic", src: imgSrc(src), alt: "Фото", onclick: () => openViewer(imgSrc(src)) }));
      body.append(wrap);
    }
    if (m.voice) {
      const label = "▶ Голосовое сообщение";
      body.append(h("button", { class: "m-audio-btn", "data-label": label, onclick: (e) => playRef(m.voice, e.currentTarget, label, m.voiceMime || "audio/aac") }, label));
    }
    if (m.audio) {
      const label = "▶ " + (m.audioName || "Аудио");
      body.append(h("button", { class: "m-audio-btn", "data-label": label, onclick: (e) => playRef(m.audio, e.currentTarget, label, m.audioMime || audioMimeOf(m.audioName)) }, label));
    }
    if (m.video) {
      const thumb = m.videoThumb
        ? h("div", { class: "m-video-thumb", onclick: () => playVideoOverlay(m.video, m.videoName, m.videoMime) }, h("img", { src: imgSrc(m.videoThumb), alt: "Видео" }), h("span", { text: "▶" }))
        : h("button", { class: "m-audio-btn", text: "▶ " + (m.videoName || "Видео"), onclick: () => playVideoOverlay(m.video, m.videoName, m.videoMime) });
      body.append(thumb);
    }
    if (m.pollQuestion && m.pollOptions) {
      body.append(h("div", { class: "m-poll-q", text: "📊 " + m.pollQuestion }));
      const votes = pollData.get(scopeOf(c) + "__" + m.id) || {};
      const myVote = votes[state.me.uid];
      m.pollOptions.forEach((opt, i) => {
        const cnt = Object.values(votes).filter((v) => v === i).length;
        const mine = myVote === i;
        body.append(h("button", {
          class: "m-poll-opt" + (mine ? " my" : ""),
          text: `${opt} · ${cnt}${mine ? " ✓" : ""}`,
          onclick: () => votePoll(c, m, i)
        }));
      });
    }
    if (m.text) body.append(h("div", { class: "m-txt", text: m.text + (m.edited ? "  (изменено)" : "") }));

    const mine = c.type !== "channel" && senderKey === state.me.uid;
    const row = h("div", { class: "m" + (mine ? " mine" : ""), title: fmtClock(m.createdAt) }, grouped ? h("div", { class: "m-gap" }) : avatar(u.avatar, u.name, 38), body);
    row.style.setProperty("--hue", hueOf(u.name));
    if (u.username && u.username !== "?" && u.username !== "deleted") row.dataset.username = u.username;
    box.append(row);
    prev = m; prevDate = d;
  }
  if (nearBottom) box.scrollTop = box.scrollHeight;
  hydratePolls(c);
}

// ===== воспроизведение (чанковые файлы resolve'ятся на лету) =====
let curAudio = null, curBtn = null;

function playRef(ref, btn, label, mime) {
  if (curAudio && curBtn === btn) { curAudio.pause(); audioStop(); return; }
  if (curAudio) { curAudio.pause(); if (curBtn) curBtn.textContent = curBtn.dataset.label; }
  curBtn = btn;
  resolveMedia(ref).then((raw) => {
    if (curBtn !== btn) return;
    curAudio = new Audio(imgSrc(raw, mime));
    btn.textContent = "■ " + label.replace("▶ ", "");
    curAudio.onended = audioStop;
    curAudio.onerror = audioStop;
    curAudio.play().catch(audioStop);
  }).catch((e) => { audioStop(); toast(errText(e)); });
}
function audioStop() {
  if (curBtn) curBtn.textContent = curBtn.dataset.label;
  curAudio = null; curBtn = null;
}

async function playVideoOverlay(ref, name, mime) {
  let dataUrl;
  try { dataUrl = imgSrc(await resolveMedia(ref), mime || "video/mp4"); }
  catch (e) { toast(errText(e)); return; }
  const overlay = h("div", { class: "modal", onclick: (e) => { if (e.target === overlay) overlay.remove(); } },
    h("div", { class: "pop" },
      h("div", { class: "pop-head", text: name || "Видео" }),
      h("div", { class: "pop-body" }, h("video", { controls: true, autoplay: true, src: dataUrl })),
      h("div", { class: "pop-foot" }, h("button", { class: "btn light", text: "Закрыть", onclick: () => overlay.remove() }))));
  document.body.append(overlay);
}

// ===== отправка =====
async function sendMessage(sticker) {
  const ta = $("#input"), c = state.chats.get(state.currentId);
  if (!ta || !c) return;
  const text = ta.value.trim();
  if (pendingEmpty() && !text && !sticker) return;

  const snap = pending;
  const prev = previewText(sticker, text);

  ta.value = ""; ta.style.height = "auto";
  pending = freshPending(); renderAttach();

  const pack = (msg) => {
    if (sticker) msg.sticker = sticker;
    if (text) msg.text = text;
    if (snap.images.length) {
      msg.images = snap.images.map(rawOf);
      msg.image = msg.images[0];
      if (snap.thumb) msg.thumb = rawOf(snap.thumb);
    }
    if (snap.voice) { msg.voice = rawOf(snap.voice); if (snap.voiceMime) msg.voiceMime = snap.voiceMime; }
    if (snap.audio) { msg.audio = rawOf(snap.audio); msg.audioName = snap.audioName; msg.audioMime = snap.audioMime; }
    if (snap.video) { msg.video = rawOf(snap.video); msg.videoName = snap.videoName; msg.videoMime = snap.videoMime; if (snap.videoThumb) msg.videoThumb = rawOf(snap.videoThumb); }
    if (snap.poll) { msg.pollQuestion = snap.poll.q; msg.pollOptions = snap.poll.options; }
    return msg;
  };

  try {
    if (isAppChannel(c)) {
      // публикация в канал приложения: channelPosts/{канал}/posts, формат полей — как в приложении
      await addDoc(collection(db, "channelPosts", c.channelRef, "posts"), pack({
        authorId: state.me.uid,
        authorName: state.me.name,
        channelId: c.channelRef,
        channelName: c.name,
        createdAt: Date.now()
      }));
    } else {
      // личные чаты и каналы, созданные на сайте: как раньше
      const msg = pack({ senderId: state.me.uid, createdAt: serverTimestamp() });
      await addDoc(collection(db, "chats", c.id, "messages"), msg);
      await updateDoc(doc(db, "chats", c.id), {
        lastMessage: { text: prev, image: !!msg.image, senderId: state.me.uid, senderName: state.me.name },
        updatedAt: serverTimestamp()
      });
    }
  } catch (e) {
    pending = snap; renderAttach();
    ta.value = text; ta.style.height = "auto";
    toast(errText(e));
  }
}

export function initChat() {
  showPlaceholder();
  const ensureInput = (id, accept) => {
    let el = document.getElementById(id);
    if (!el) { el = h("input", { type: "file", accept, id }); el.hidden = true; document.body.append(el); }
    return el;
  };
  ensureInput("fileImage", "image/*");
  ensureInput("fileAudio", "audio/*");
  ensureInput("fileVideo", "video/*");

  bus.on("chat:open", openChat);
  bus.on("chat:close", closeChat);
  bus.on("chat:head", renderHead);
  bus.on("chats:updated", () => { if (state.currentId && state.chats.has(state.currentId)) renderHead(); });
  bus.on("auth:out", () => { unsub?.(); unsub = null; pending = freshPending(); pollData.clear(); showPlaceholder(); $("#app").classList.remove("chat-open"); });

  document.addEventListener("sticker:send", (e) => sendMessage(e.detail));

  $("#fileImage").addEventListener("change", async (e) => {
    const files = [...e.target.files]; e.target.value = "";
    if (!files.length) return;
    for (const f of files) {
      if (pending.images.length >= MAX_PHOTOS) { toast("Максимум " + MAX_PHOTOS + " фото"); break; }
      try {
        const b64 = await compressImage(f, { max: 1280 });
        if (!pending.thumb) pending.thumb = b64;
        pending.images.push(b64);
      } catch (err) { toast(err.message); }
    }
    renderAttach();
  });

  $("#fileAudio").addEventListener("change", async (e) => {
    const f = e.target.files[0]; e.target.value = "";
    if (!f) return;
    if (f.size > MAX_MEDIA_BYTES) { toast("Аудио больше 5 МБ — выберите файл поменьше"); return; }
    try {
      toast("Загружаем аудио…");
      pending.audio = await readAsDataURL(f);
      pending.audioMime = dataUrlMime(pending.audio) || "audio/mpeg";
      pending.audio = await storeBig(pending.audio); // storeBig возвращает raw или chunk:id
      pending.audioName = f.name;
      renderAttach();
    } catch (err) { toast(err.message); }
  });

  $("#fileVideo").addEventListener("change", async (e) => {
    const f = e.target.files[0]; e.target.value = "";
    if (!f) return;
    if (f.size > MAX_MEDIA_BYTES) { toast("Видео больше 5 МБ — выберите короткий ролик"); return; }
    try {
      toast("Готовим видео…");
      const dataUrl = await readAsDataURL(f);
      pending.videoThumb = await videoThumbOf(f);
      pending.videoMime = dataUrlMime(dataUrl) || "video/mp4";
      pending.video = await storeBig(dataUrl);
      pending.videoName = f.name;
      renderAttach();
    } catch (err) { toast(err.message); }
  });
}
