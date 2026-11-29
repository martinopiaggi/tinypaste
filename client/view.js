// Renders the Markdown on a paste page (or the readme on /about), then brings
// task lists and diagrams to life.
import { renderMarkdown } from "./render.js";

// A variable, so the bundler leaves this import to the browser.
const PELE_URL = "https://cdn.jsdelivr.net/npm/pele@1.12.0/dist/pele.js";

function showSource() {
  document.documentElement.classList.remove("js");
}

function restoreTasks() {
  const checkboxes = Array.from(
    document.querySelectorAll(".task-list-item-checkbox"),
  );
  if (!checkboxes.length) return;

  const storageKey = "tinypaste:tasks:" + location.pathname;
  let saved = [];
  try {
    saved = JSON.parse(localStorage.getItem(storageKey) || "[]");
  } catch {
    saved = [];
  }

  checkboxes.forEach((checkbox, index) => {
    checkbox.disabled = false;
    if (index < saved.length) checkbox.checked = saved[index];

    checkbox.addEventListener("change", () => {
      const states = checkboxes.map((c) => c.checked);
      try {
        localStorage.setItem(storageKey, JSON.stringify(states));
      } catch {}
    });
  });
}

async function drawDiagrams() {
  const diagrams = Array.from(document.querySelectorAll("[data-diagram]"));
  if (!diagrams.length) return;

  const sources = diagrams.map((diagram) =>
    diagram.querySelector(".diagram-source")?.textContent || ""
  );
  let pele = null;
  let overlay = null;
  let overlayMounted = null;

  try {
    pele = await import(PELE_URL);
  } catch {}

  if (!pele || typeof pele.mount !== "function") {
    for (const diagram of diagrams) diagram.classList.add("diagram-error");
    return;
  }

  function destroy(instance) {
    if (!instance) return;
    try {
      instance.destroy();
    } catch {}
  }

  function closeFullscreen() {
    if (!overlay) return;
    destroy(overlayMounted);
    overlayMounted = null;
    overlay.hidden = true;
    overlay.querySelector(".diagram-fullscreen-frame").replaceChildren();
  }

  function ensureOverlay() {
    if (overlay) return overlay;

    overlay = document.createElement("div");
    overlay.className = "diagram-fullscreen";
    overlay.hidden = true;
    overlay.innerHTML =
      '<div class="diagram-fullscreen-bar"><button class="diagram-close" type="button">close</button></div><div class="diagram-fullscreen-frame"></div>';
    document.body.append(overlay);

    overlay.querySelector(".diagram-close").addEventListener(
      "click",
      closeFullscreen,
    );
    document.addEventListener("keydown", (event) => {
      if (!overlay.hidden && event.key === "Escape") closeFullscreen();
    });

    return overlay;
  }

  function openFullscreen(source) {
    const currentOverlay = ensureOverlay();
    const frame = currentOverlay.querySelector(".diagram-fullscreen-frame");
    const content = document.createElement("div");

    destroy(overlayMounted);
    content.className = "diagram-content";
    frame.replaceChildren(content);
    currentOverlay.hidden = false;

    overlayMounted = pele.mount(content, source, {
      images: false,
      zoom: { always: true, maxScale: 4 },
    });
  }

  function renderDiagram(diagram, source) {
    const frame = document.createElement("div");
    const open = document.createElement("button");

    frame.className = "diagram-frame";
    open.className = "diagram-open";
    open.type = "button";
    open.textContent = "open";
    open.setAttribute("aria-label", "Open diagram fullscreen");

    diagram.replaceChildren(open, frame);

    pele.mount(frame, source, {
      images: false,
      onError: () => diagram.classList.add("diagram-error"),
      onRender: () => diagram.classList.remove("diagram-error"),
    });

    open.addEventListener("click", () => openFullscreen(source));
  }

  diagrams.forEach((diagram, index) => renderDiagram(diagram, sources[index]));
}

async function main() {
  const article = document.querySelector("[data-markdown]");
  const source = article?.querySelector(".markdown-source");
  if (!source) return;

  try {
    article.innerHTML = await renderMarkdown(source.textContent);
  } catch (error) {
    // Leave the Markdown readable as it is.
    showSource();
    console.error(error);
    return;
  }

  restoreTasks();
  await drawDiagrams();
}

main();
