import { state } from "./state.js";
import { \$, h } from "./utils.js";

const SUPPORT = "wrisknuk@gmail.com";
const REPO = "https://github.com/wrisknuk/WkoNtakt";
const VERSION = "2.0";
let modal = null;

function row(label, value) {
  const r = h("div", {},
    h("div", { text: label }),
    h("small", { text: value }));
  r.style.cssText = "padding:8px 0;border-bottom:1px solid rgba(0,0,0,.12)";
  r.firstChild.style.fontWeight = "800";
  r.lastChild.style.color = "var(--muted)";
  r.lastChild.style.wordBreak = "break-all";
  return r;
}

function supportLink() {
  const subject = encodeURIComponent("WkoNtakt: обращение в поддержку");
  const text = encodeURIComponent(`Юзернейм: @\${state.me?.username || ""}\n\n`);
  const a = h("a", { class: "btn", href: `mailto:${SUPPORT}?subject=${subject}&body=\${text}`, text: "Написать в поддержку" });
  a.style.display = "inline-block";
  a.style.textDecoration = "none";
  const wrap = h("div", {}, a, h("small", { text: " " + SUPPORT }));
  wrap.style.padding = "8px 0";
  return wrap;
}

function repoLink() {
  const a = h("a", { class: "btn light", href: REPO, target: "_blank", rel: "noopener", text: "Исходный код на GitHub" });
  a.style.display = "inline-block";
  a.style.textDecoration = "none";
  const wrap = h("div", {}, a);
  wrap.style.padding = "8px 0";
  return wrap;
}

function open() {
  if (!modal) {
    modal = h("div", { id: "aboutModal", class: "modal hidden" },
      h("div", { class: "pop" },
        h("div", { class: "pop-head", text: "О нас" }),
        h("div", { class: "pop-body" },
          // Блок под логотип (оставляем место, но без картинки, как ты просил)
          h("div", { style: "width:120px;height:120px;margin:0 auto 16px;background:#3b5998;display:flex;align-items:center;justify-content:center;color:#fff;font-size:32px;font-weight:bold;" }, "WN"),
          
          h("p", { style: "text-align:center;line-height:1.4;", text: "WkoNtakt. Wrisknuk Corporations 2026г." }),
          h("p", { style: "text-align:center;line-height:1.4;", text: "Соцсеть была основана на исходном коде мессенджера «PIK»" }),
          
          h("hr", { style: "border:0;border-top:1px solid rgba(0,0,0,.1);margin:16px 0;" }),
          
          row("Разработчик мессенджера «PIK» и исходного кода", "Mikhan"),
          row("Разработчик соцсети", "Wrisknuk"),
          row("Тестеры", "Wrisknuk, Гусеница Фёдор"),
          row("Версия", VERSION),
          
          h("hr", { style: "border:0;border-top:1px solid rgba(0,0,0,.1);margin:16px 0;" }),
          
          repoLink(),
          supportLink()),
        h("div", { class: "pop-foot" }, h("button", { class: "btn light", type: "button", onclick: close }, "Закрыть"))));
    modal.addEventListener("mousedown", (e) => { if (e.target === modal) close(); });
    document.body.append(modal);
  }
  modal.classList.remove("hidden");
}

function close() { modal?.classList.add("hidden"); }

export function initNotices() {
  document.head.append(h("style", {}, "#navAbout::before { background-image: url(icons/vista.mail.webp); }"));
  \$("#navLogout").before(h("button", { id: "navAbout", type: "button", text: "О нас", onclick: open }));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
}
