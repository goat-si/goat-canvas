import { BASELINE_CSS, ROOT_STYLES } from "./baseline.ts";

const root = Object.entries(ROOT_STYLES).map(([name, value]) => name + ":" + value).join(";");

export const PLAYER_CSS = `${BASELINE_CSS}
body{display:grid;grid-template-rows:auto minmax(0,1fr);height:100dvh;background:#e9eaec;color:#22252a;font:13px/1.5 system-ui,sans-serif}
.bar{display:flex;align-items:center;gap:6px;padding:6px 12px;background:#fafafb;border-bottom:1px solid #ced0d4}
#name{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#count{margin-right:6px;color:#585e68;font-variant-numeric:tabular-nums;font-size:12px}
.bar button{min-width:36px;height:32px;padding:0 10px;box-shadow:inset 0 0 0 1px #d4d6d9;border-radius:6px;cursor:pointer}
.bar button:hover,.bar button[aria-pressed=true]{background:#e4e6e9}
.bar button:disabled{opacity:.45;cursor:default}
.bar:lang(ko){font-weight:600;word-break:keep-all}
.bar button:focus-visible,.hotspot:focus-visible{outline:2px solid #2465ce;outline-offset:1px}
#stage{position:relative;overflow:clip;outline:none}
.board{position:absolute;top:50%;left:50%;translate:-50% -50%;overflow:clip;background:white;box-shadow:0 3px 18px #12141820}
.art{position:absolute;inset:0;pointer-events:none;isolation:isolate}
.art > :first-child{display:block;position:relative;width:100%;height:100%;overflow:hidden;${root}}
.hotspot{position:absolute;background:transparent;cursor:pointer;border-radius:3px}
.hotspot:hover,.hotspot:focus-visible,.show-hints .hotspot{box-shadow:inset 0 0 0 2px #2465ce;background:#2465ce26;outline-offset:-2px}
@media(max-width:520px),(pointer:coarse){.bar button{min-width:44px;height:44px}}
@media(prefers-color-scheme:dark){
  body{background:#0b0b0d;color:#f1f2f5}
  .bar{background:#101013;border-color:#363940}
  #count{color:#bcc2cf}
  .bar button{box-shadow:inset 0 0 0 1px #434750}
  .bar button:hover,.bar button[aria-pressed=true]{background:#23262d}
}
@media(prefers-reduced-motion:no-preference){
  .board[data-transition=fade]{animation:fade 220ms ease-out}
  .board[data-transition=slide]{animation:slide 260ms cubic-bezier(.2,0,0,1)}
}
@keyframes fade{from{opacity:0}}
@keyframes slide{from{opacity:0;transform:translateX(32px)}}
`;

// Fixed source. Author data is read only from the inert JSON block, never interpolated in this script.
export const PLAYER = `
"use strict";
const byId = id => document.getElementById(id);
const slides = JSON.parse(byId("slides").textContent);
const stage = byId("stage");
const hints = byId("hints");
let current = 0;
let observer;

function place(link, area, scale) {
  const { element, button } = link;
  if (!element.checkVisibility({ visibilityProperty: true })) return false;
  // The board may itself be fading in. Inspect opacity only inside the artwork.
  for (let at = element; at && !at.inert; at = at.parentElement) {
    if (getComputedStyle(at).opacity === "0") return false;
  }
  const rect = element.getBoundingClientRect();
  const x = Math.max(area.left, rect.left);
  const y = Math.max(area.top, rect.top);
  const w = Math.min(area.right, rect.right) - x;
  const h = Math.min(area.bottom, rect.bottom) - y;
  if (w <= 0 || h <= 0) return false;
  button.style.left = (x - area.left) / scale + "px";
  button.style.top = (y - area.top) / scale + "px";
  button.style.width = w / scale + "px";
  button.style.height = h / scale + "px";
  return true;
}

function show(index, transition = "instant") {
  const { name, width, height, layers } = slides[index];
  current = index;
  observer?.disconnect();
  if (stage.contains(document.activeElement)) stage.focus({ preventScroll: true });
  byId("name").textContent = name;
  byId("count").textContent = (index + 1) + " / " + slides.length;
  const board = document.createElement("div");
  board.className = "board";
  board.dataset.transition = transition;
  board.style.width = width + "px";
  board.style.height = height + "px";
  const art = document.createElement("div");
  art.className = "art";
  art.inert = true;
  board.append(art);
  const elements = [];
  const links = [];
  for (const layer of layers) {
    const element = layer.svg ? document.createElementNS("http://www.w3.org/2000/svg", layer.tag) : document.createElement(layer.tag);
    for (const [key, value] of Object.entries(layer.attrs)) element.setAttribute(key, value);
    for (const [key, value] of Object.entries(layer.styles)) element.style.setProperty(key, value);
    if (layer.text) element.textContent = layer.text;
    (layer.parent < 0 ? art : elements[layer.parent]).append(element);
    elements.push(element);
    const to = layer.destination;
    if (!Number.isInteger(to) || !slides[to] || to === current) continue;
    const button = document.createElement("button");
    button.className = "hotspot";
    button.setAttribute("aria-label", document.documentElement.lang === "ko" ? slides[to].name + " 열기" : "Go to " + slides[to].name);
    button.addEventListener("click", () => show(to, layer.transition));
    links.push({ element, button });
  }
  const fit = () => {
    const scale = Math.min(1, (stage.clientWidth - 32) / width, (stage.clientHeight - 32) / height);
    if (scale <= 0) return;
    board.style.scale = scale;
    const area = board.getBoundingClientRect();
    for (const link of links) {
      if (!place(link, area, scale)) link.button.remove();
      else if (!link.button.isConnected) board.append(link.button);
    }
  };
  art.addEventListener("load", fit, true);
  stage.replaceChildren(board);
  observer = new ResizeObserver(fit);
  observer.observe(stage);
  for (const link of links) observer.observe(link.element);
  fit();
}

function step(delta) {
  if (slides.length > 1) show((current + delta + slides.length) % slides.length);
}
byId("prev").disabled = byId("next").disabled = slides.length < 2;
byId("prev").addEventListener("click", () => step(-1));
byId("next").addEventListener("click", () => step(1));
hints.addEventListener("click", () => hints.setAttribute("aria-pressed", stage.classList.toggle("show-hints")));
document.addEventListener("keydown", event => {
  if (event.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    event.preventDefault();
    step(event.key === "ArrowLeft" ? -1 : 1);
  } else if (event.key.toLowerCase() === "h" && !event.repeat) hints.click();
});
show(0);
`;
