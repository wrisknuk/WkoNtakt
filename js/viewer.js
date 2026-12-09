// viewer.js — просмотр картинки на весь экран
import { h } from "./utils.js";

const style = document.createElement("style");
style.textContent = [
  ".viewer-overlay{position:fixed;inset:0;background:rgba(10,12,24,.9);display:flex;align-items:center;justify-content:center;z-index:1000;padding:24px}",
  ".viewer-overlay img{max-width:100%;max-height:100%;border-radius:10px;object-fit:contain}",
  ".viewer-close{position:fixed;top:10px;right:16px;background:none;border:none;color:#fff;font-size:36px;line-height:1;cursor:pointer}"
].join("\n");
document.head.append(style);

export function openViewer(src) {
  if (!src) return;
  // защита: если сюда попал голый base64 — дописываем префикс, иначе будет 414
  const url = (src.startsWith("data:") || src.startsWith("http") || src.startsWith("/"))
    ? src
    : "data:image/jpeg;base64," + src;
  const overlay = h("div", { class: "viewer-overlay" });
  const img = h("img", { src: url, alt: "" });
  overlay.append(
    h("button", { class: "viewer-close", type: "button", text: "×", onclick: () => overlay.remove() }),
    img
  );
  const close = (e) => {
    if (e.target === overlay || e.target === img) overlay.remove();
    document.removeEventListener("keydown", esc);
  };
  const esc = (e) => { if (e.key === "Escape") close(e); };
  overlay.addEventListener("click", close);
  document.addEventListener("keydown", esc);
  document.body.append(overlay);
}
