import { \$, h } from "./utils.js";
import { imgSrc } from "./media.js";

export function openViewer(src) {
  if (!src) return;

  // ГЛАВНОЕ ИСПРАВЛЕНИЕ:
  // Если src уже начинается с data:, оставляем как есть.
  // Если это просто Base64 (как у тебя в базе), imgSrc добавит нужный префикс.
  const safeSrc = src.startsWith('data:') ? src : imgSrc(src);

  const overlay = h("div", { class: "viewer-overlay" });
  const img = h("img", { class: "viewer-img", src: safeSrc });
  const close = h("button", { class: "viewer-close", type: "button", text: "×" });

  close.onclick = () => overlay.remove();
  
  // Плавное появление
  img.onload = () => {
    img.classList.add("loaded");
  };

  overlay.append(close, img);
  document.body.append(overlay);
}
