// media.js — большие файлы чанками, ровно как PikApi в приложении:
// files/{id}/chunks/0..N (поле data, по 500000 символов), метаданные files/{id} {chunks, size, createdAt}
import { db, doc, collection, getDoc, getDocs, setDoc, deleteDoc } from "./firebase.js";

export const CHUNK_THRESHOLD = 600000;
export const CHUNK_SIZE = 500000;

export const isChunkRef = (ref) => typeof ref === "string" && ref.startsWith("chunk:");

// из data:URL — голый base64 (как в приложении); обычный base64 проходит насквозь
export const rawOf = (s) => (typeof s === "string" && s.startsWith("data:")) ? s.slice(s.indexOf(",") + 1) : s;

// голый base64 -> data:URL для показа в браузере
export const imgSrc = (s, mime = "image/jpeg") => (!s) ? "" : (s.startsWith("data:") ? s : `data:${mime};base64,${s}`);

export async function uploadFile(b64) {
  if (!b64) throw new Error("Пустой файл");
  const id = "f" + Date.now() + "_r" + Math.floor(Math.random() * 100000);
  const total = Math.ceil(b64.length / CHUNK_SIZE);
  for (let i = 0; i < total; i++) {
    await setDoc(doc(db, "files", id, "chunks", String(i)), { data: b64.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE) });
  }
  await setDoc(doc(db, "files", id), { chunks: total, size: b64.length, createdAt: Date.now() });
  return id;
}

export async function loadFileData(fileId) {
  const meta = await getDoc(doc(db, "files", fileId));
  const total = meta.exists() ? Number(meta.data().chunks || 0) : 0;
  if (total < 0) throw new Error("Файл не найден");
  const snap = await getDocs(collection(db, "files", fileId, "chunks"));
  const parts = snap.docs
    .map((d) => ({ i: Number(d.id), data: d.data().data || "" }))
    .sort((a, b) => a.i - b.i);
  let out = "";
  for (let i = 0; i < total; i++) {
    const p = parts[i];
    if (!p || p.i !== i || !p.data) throw new Error("Часть файла не загрузилась — попробуйте ещё раз");
    out += p.data;
  }
  return out;
}

// как PikApi.resolveMedia: голый base64 или "chunk:id" -> base64
export async function resolveMedia(s) {
  if (!s) return "";
  if (isChunkRef(s)) return loadFileData(s.slice(6));
  return s;
}

// принимает data:URL или base64; маленькое возвращает raw, большое режет на чанки
export async function storeBig(dataUrl) {
  const raw = rawOf(dataUrl);
  if (raw.length > CHUNK_THRESHOLD) return "chunk:" + await uploadFile(raw);
  return raw;
}

export async function deleteFile(ref) {
  if (!isChunkRef(ref)) return;
  const id = ref.slice(6);
  try {
    const snap = await getDocs(collection(db, "files", id, "chunks"));
    await Promise.all(snap.docs.map((d) => deleteDoc(d.ref)));
    await deleteDoc(doc(db, "files", id));
  } catch (e) { /* уже удалено или недоступно — молча */ }
}
