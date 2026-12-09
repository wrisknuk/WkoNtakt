import {
  db, doc, collection, query, orderBy, limitToLast, onSnapshot, addDoc, updateDoc, serverTimestamp, arrayRemove
} from "./firebase.js";
import { state, bus } from "./state.js";
import { $, h, avatar, fmtClock, fmtDay, toast, errText, compressImage, hueOf } from "./utils.js";
import { getUser, cachedUser } from "./users.js";
import { chatInfo } from "./dialogs.js";
import { openViewer } from "./viewer.js";

let unsub = null;
let pending = freshPending();
let lastMsgs = [];

const MAX_PHOTOS = 6;
const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const VOICE_MAX_MS = 60000;
const STICKERS = ["😀","😂","😍","😎","🥳","😭","😡","🤔","👍","❤️","🔥","🎉","🤝","☕","🍕","🐱","🐶","⚽","🚀","🌙","⭐","💯"];

const ICON_CLIP = '<svg viewBox="0 0 24 24"><path d="M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.8-8.8a3.7 3.7 0 0 1 5.2 5.2l-8.8 8.8a1.8 1.8 0 0 1-2.6-2.6l8-8"/></svg>';
const ICON_SMILE = '<svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16zM8.5 11a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zm7-1.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zM12 17.5c2.03 0 3.8-1.11 4.75-2.75h-9.5c.95 1.64 2.72 2.75 4.75 2.75z"/></svg>';
const ICON_MIC = '<svg viewBox="0 0 24 24"><path d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-2.08A7 7 0 0 0 19 12h-2z"/></svg>';
const svgEl = (s) => { const t = document.createElement("span"); t.innerHTML = s; return t.firstElementChild; };

function freshPending() {
  return { images: [], voice: null, audio: null, audioName: "", video: null, videoName: "", videoThumb: null, poll: null };
}
const pendingEmpty = () => !pending.images.length && !pending.voice && !pending.audio && !pending.video && !pending.poll;
const clearPending = () => { pending = freshPending(); renderAttach(); };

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

// Большие файлы в приложении уходят чанками (PikApi.uploadFile → "chunk:…").
// Когда подключим тот же механизм на сайте — вызов появится здесь.
async function storeBig(dataUrl) {
  if (dataUrl.length > 950000) throw new Error("Файл больше ~700 КБ: чанковая загрузка на сайте пока не подключена");
  return dataUrl;
}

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
      renderAttach();
    } catch (e) { toast(e.message); }
  };
  rec.stop();
}

// ===== чат =====
function senderOf(c, m) {
  if (c.type === "channel") return { name: c.name, avatar: c.avatar };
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

  const q = query(collection(db, "chats", id, "messages"), orderBy("createdAt"), limitToLast(150));
  unsub = onSnapshot(q, (snap) => {
    if (state.currentId !== id) return;
    lastMsgs = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    drawMessages();
    const missing = [...new Set(lastMsgs.map((m) => m.senderId))].filter((u) => !cachedUser(u));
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
  const showInfo = () => bus.emit("chat:info", c.id);
  const meta = h("div", { class: "chat-meta", onclick: showInfo }, h("div", { class: "chat-title", text: i.title }), h("div", { class: "chat-sub", text: sub }));
  meta.style.cursor = "pointer";
  const ava = avatar(i.avatar, i.title, 36);
  ava.style.cursor = "pointer";
  ava.addEventListener("click", showInfo);
  head.replaceChildren(
    h("button", { class: "back-link", onclick: closeChat }, "‹ Диалоги"),
    meta,
    c.type === "channel" && c.ownerId !== state.me.uid ? h("button", { class: "leave", onclick: leaveChannel }, "Отписаться") : null,
    c.type === "channel" && c.ownerId === state.me.uid ? h("button", { class: "leave", onclick: () => bus.emit("chat:edit", c.id) }, "Изменить") : null,
    c.type === "direct" || c.ownerId === state.me.uid ? h("button", { class: "leave", style: "color:var(--danger)", onclick: () => bus.emit("chat:delete", c.id) }, "Удалить") : null,
    ava
  );
}

async function leaveChannel() {
  const c = state.chats.get(state.currentId);
  if (!c || !confirm(`Отписаться от «${c.name}»?`)) return;
  try {
    await updateDoc(doc(db, "chats", c.id), { members: arrayRemove(state.me.uid) });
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
    { label: "Опрос", act: showPollDialog }
  ]);
}

function stickerPanel() {
  const old = $("#stickerPanel");
  if (old) { old.remove(); return; }
  $("#footMenu")?.remove();
  const panel = h("div", { class: "foot-menu sticker-grid", id: "stickerPanel" });
  for (const s of STICKERS) panel.append(h("button", { class: "sticker", text: s, onclick: () => { panel.remove(); sendMessage(s); } }));
  const close = (e) => { if (!panel.contains(e.target)) { panel.remove(); document.removeEventListener("mousedown", close); } };
  document.addEventListener("mousedown", close);
  $("#foot").append(panel);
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
  if (c.type === "channel" && c.ownerId !== state.me.uid) {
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
        h("button", { class: "icon-btn", type: "button", title: "Прикрепить", onclick: attachMenu }, svgEl(ICON_CLIP)),
        h("button", { class: "icon-btn", type: "button", title: "Стикеры", onclick: stickerPanel }, svgEl(ICON_SMILE)),
        h("button", { class: "icon-btn", id: "micBtn", type: "button", title: "Голосовое сообщение", onclick: toggleRecording }, svgEl(ICON_MIC)),
        h("button", { class: "btn", type: "button", onclick: () => sendMessage() }, "Отправить")))
  );
  renderAttach();
}

function renderAttach() {
  const slot = $("#attachSlot");
  if (!slot) return;
  slot.replaceChildren();
  const chip = (label, clear) => h("div", { class: "chip" }, h("span", { text: label }), h("button", { class: "chip-x", text: "✕", onclick: clear }));
  if (pending.images.length) slot.append(chip(`Фото ${pending.images.length}/${MAX_PHOTOS}`, () => { pending.images = []; renderAttach(); }));
  if (pending.voice) slot.append(chip("Голосовое сообщение", () => { pending.voice = null; renderAttach(); }));
  if (pending.audio) slot.append(chip("Аудио: " + pending.audioName, () => { pending.audio = null; renderAttach(); }));
  if (pending.video) slot.append(chip("Видео: " + pending.videoName, () => { pending.video = null; pending.videoThumb = null; renderAttach(); }));
  if (pending.poll) slot.append(chip("Опрос: " + pending.poll.q, () => { pending.poll = null; renderAttach(); }));
}

function previewText(sticker, text) {
  if (sticker) return "Стикер " + sticker;
  if (pending.video) return "Видео: " + pending.videoName;
  if (pending.audio) return "Аудио: " + pending.audioName;
  if (pending.voice) return "Голосовое сообщение";
  if (pending.poll) return "Опрос: " + pending.poll.q;
  if (pending.images.length > 1) return `Фото (${pending.images.length})`;
  if (pending.images.length) return "Фото";
  return text.slice(0, 120);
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
    const d = m.createdAt?.toDate ? m.createdAt.toDate() : new Date();
    const day = d.toDateString();
    if (day !== lastDay) { box.append(h("div", { class: "day" }, h("span", { text: fmtDay(m.createdAt) }))); lastDay = day; prev = null; }
    const grouped = prev && prev.senderId === m.senderId && d - prevDate < 5 * 60 * 1000;
    const u = senderOf(c, m);

    const body = h("div", { class: "m-body" });
    if (!grouped) body.append(h("div", { class: "m-top" }, h("span", { class: "m-name", text: u.name }), h("span", { class: "m-time", text: fmtClock(m.createdAt) })));

    if (m.sticker) body.append(h("div", { class: "m-sticker", text: m.sticker }));
    const pics = m.images?.length ? m.images : (m.image ? [m.image] : []);
    if (pics.length) {
      const wrap = h("div", { class: "m-imgs" });
      for (const src of pics) wrap.append(h("img", { class: "m-pic", src, alt: "Фото", onclick: () => openViewer(src) }));
      body.append(wrap);
    }
    if (m.voice) body.append(h("button", { class: "m-audio-btn", "data-label": "▶ Голосовое сообщение", onclick: (e) => toggleAudio(m.voice, e.currentTarget, "▶ Голосовое сообщение") }, "▶ Голосовое сообщение"));
    if (m.audio) {
      const label = "▶ " + (m.audioName || "Аудио");
      body.append(h("button", { class: "m-audio-btn", "data-label": label, onclick: (e) => toggleAudio(m.audio, e.currentTarget, label) }, label));
    }
    if (m.video) {
      const thumb = m.videoThumb
        ? h("div", { class: "m-video-thumb", onclick: () => playVideoOverlay(m.video, m.videoName) }, h("img", { src: m.videoThumb, alt: "Видео" }), h("span", { text: "▶" }))
        : h("button", { class: "m-audio-btn", text: "▶ " + (m.videoName || "Видео"), onclick: () => playVideoOverlay(m.video, m.videoName) });
      body.append(thumb);
    }
    if (m.pollQuestion && m.pollOptions) {
      body.append(h("div", { class: "m-poll-q", text: "Опрос: " + m.pollQuestion }));
      const votes = m.pollVotes || {};
      const myVote = votes[state.me.uid];
      m.pollOptions.forEach((opt, i) => {
        const cnt = Object.values(votes).filter((v) => v === i).length;
        const mine = myVote === i;
        body.append(h("button", {
          class: "m-poll-opt" + (mine ? " my" : ""),
          text: `${opt} · ${cnt}${mine ? " ✓" : ""}`,
          onclick: () => votePoll(c.id, m, i)
        }));
      });
    }
    if (m.text) body.append(h("div", { class: "m-txt", text: m.text }));

    const mine = c.type !== "channel" && m.senderId === state.me.uid;
    const row = h("div", { class: "m" + (mine ? " mine" : ""), title: fmtClock(m.createdAt) }, grouped ? h("div", { class: "m-gap" }) : avatar(u.avatar, u.name, 38), body);
    row.style.setProperty("--hue", hueOf(u.name));
    if (u.username && u.username !== "?" && u.username !== "deleted") row.dataset.username = u.username;
    box.append(row);
    prev = m; prevDate = d;
  }
  if (nearBottom) box.scrollTop = box.scrollHeight;
}

// ===== воспроизведение =====
let curAudio = null, curBtn = null;

function toggleAudio(dataUrl, btn, label) {
  if (curAudio && curBtn === btn) { curAudio.pause(); audioStop(); return; }
  if (curAudio) { curAudio.pause(); if (curBtn) curBtn.textContent = curBtn.dataset.label; }
  curBtn = btn; curAudio = new Audio(dataUrl);
  btn.textContent = "■ " + label.replace("▶ ", "");
  curAudio.onended = audioStop;
  curAudio.onerror = audioStop;
  curAudio.play().catch(audioStop);
}
function audioStop() {
  if (curBtn) curBtn.textContent = curBtn.dataset.label;
  curAudio = null; curBtn = null;
}

function playVideoOverlay(dataUrl, name) {
  const overlay = h("div", { class: "modal", onclick: (e) => { if (e.target === overlay) overlay.remove(); } },
    h("div", { class: "pop" },
      h("div", { class: "pop-head", text: name || "Видео" }),
      h("div", { class: "pop-body" }, h("video", { controls: true, autoplay: true, src: dataUrl })),
      h("div", { class: "pop-foot" }, h("button", { class: "btn light", text: "Закрыть", onclick: () => overlay.remove() }))));
  document.body.append(overlay);
}

// ===== голосование в опросе =====
async function votePoll(chatId, m, idx) {
  try {
    const votes = { ...(m.pollVotes || {}) };
    if (votes[state.me.uid] === idx) return;
    votes[state.me.uid] = idx;
    await updateDoc(doc(db, "chats", chatId, "messages", m.id), { pollVotes: votes });
  } catch (e) { toast(errText(e)); }
}

// ===== отправка =====
async function sendMessage(sticker) {
  const ta = $("#input"), c = state.chats.get(state.currentId);
  if (!ta || !c) return;
  const text = ta.value.trim();
  if (pendingEmpty() && !text && !sticker) return;

  const snap = pending;
  const msg = { senderId: state.me.uid, createdAt: serverTimestamp() };
  if (sticker) msg.sticker = sticker;
  if (text) msg.text = text;
  if (snap.images.length) { msg.image = snap.images[0]; if (snap.images.length > 1) msg.images = snap.images; }
  if (snap.voice) msg.voice = snap.voice;
  if (snap.audio) { msg.audio = snap.audio; msg.audioName = snap.audioName; }
  if (snap.video) { msg.video = snap.video; msg.videoName = snap.videoName; if (snap.videoThumb) msg.videoThumb = snap.videoThumb; }
  if (snap.poll) { msg.pollQuestion = snap.poll.q; msg.pollOptions = snap.poll.options; msg.pollVotes = {}; }
  const prev = previewText(sticker, text);

  ta.value = ""; ta.style.height = "auto";
  pending = freshPending(); renderAttach();
  try {
    await addDoc(collection(db, "chats", c.id, "messages"), msg);
    await updateDoc(doc(db, "chats", c.id), {
      lastMessage: { text: prev, image: !!msg.image, senderId: state.me.uid, senderName: state.me.name },
      updatedAt: serverTimestamp()
    });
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
  bus.on("auth:out", () => { unsub?.(); unsub = null; pending = freshPending(); showPlaceholder(); $("#app").classList.remove("chat-open"); });

  $("#fileImage").addEventListener("change", async (e) => {
    const files = [...e.target.files]; e.target.value = "";
    if (!files.length) return;
    for (const f of files) {
      if (pending.images.length >= MAX_PHOTOS) { toast("Максимум " + MAX_PHOTOS + " фото"); break; }
      try { pending.images.push(await compressImage(f, { max: 1280 })); }
      catch (err) { toast(err.message); }
    }
    renderAttach();
  });

  $("#fileAudio").addEventListener("change", async (e) => {
    const f = e.target.files[0]; e.target.value = "";
    if (!f) return;
    if (f.size > MAX_MEDIA_BYTES) { toast("Аудио больше 5 МБ — выберите файл поменьше"); return; }
    try {
      toast("Загружаем аудио…");
      pending.audio = await storeBig(await readAsDataURL(f));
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
      pending.video = await storeBig(dataUrl);
      pending.videoName = f.name;
      renderAttach();
    } catch (err) { toast(err.message); }
  });
}
