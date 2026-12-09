// media.js — единая работа с вложениями: маленькие — base64, большие — чанки (как PikApi)
const CHUNK_THRESHOLD = 600000; // символов base64 — как CHUNK_THRESHOLD в приложении

export const isChunkRef = (ref) => typeof ref === "string" && ref.startsWith("chunk:");

// Чанковая загрузка появится после сверки с PikApi.java (формат коллекции files).
export async function storeBig(dataUrl) {
  if (dataUrl.length > CHUNK_THRESHOLD) throw new Error("Файл слишком большой для документа — чанковая загрузка на сайте пока не подключена");
  return dataUrl;
}

// resolveMedia: пока понимает только обычный base64; "chunk:…" — после сверки с PikApi.java
export async function resolveMedia(ref) {
  if (isChunkRef(ref)) throw new Error("Чанковые данные пока не поддерживаются на сайте");
  return ref;
}
