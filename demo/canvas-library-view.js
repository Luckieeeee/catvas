import { formatDate } from "./ui-utils.js";

export class CanvasLibraryView {
  constructor({ root, api, onCreate, onOpen }) {
    this.api = api;
    this.onOpen = onOpen;
    this.grid = root.querySelector("#canvas-grid");
    this.status = root.querySelector("#library-status");
    this.createButton = root.querySelector("#create-canvas-card");

    this.createButton.addEventListener("click", onCreate);
  }

  async refresh() {
    try {
      const { canvases } = await this.api.listCanvases();
      await this.render(canvases);
      return canvases;
    } catch (error) {
      this.showError(error.message);
      return undefined;
    }
  }

  async render(canvases) {
    this.grid.querySelectorAll(".saved-card").forEach((card) => card.remove());
    this.status.classList.remove("error");

    if (canvases.length === 0) {
      this.status.textContent = "No saved canvases yet. Create one to get started.";
      return;
    }

    this.status.textContent = `${canvases.length} saved ${canvases.length === 1 ? "canvas" : "canvases"}`;
    const cards = canvases.map((canvas) => this.createCard(canvas));
    this.grid.append(...cards);

    await Promise.allSettled(cards.map((card, index) => (
      this.loadPreview(card, canvases[index])
    )));
  }

  createCard(canvas) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "canvas-card saved-card";
    card.dataset.canvasId = canvas.id;
    card.setAttribute("aria-label", `Open ${canvas.title}`);

    const preview = document.createElement("span");
    preview.className = "canvas-preview";
    const previewCanvas = document.createElement("canvas");
    previewCanvas.setAttribute("aria-hidden", "true");
    preview.append(previewCanvas);

    const copy = document.createElement("span");
    copy.className = "card-copy";
    const title = document.createElement("strong");
    title.textContent = canvas.title;
    const detail = document.createElement("span");
    detail.className = "card-detail";
    detail.textContent = `Version ${canvas.currentVersion}`;
    const date = document.createElement("span");
    date.className = "card-date";
    date.textContent = `Edited ${formatDate(canvas.updatedAt)}`;
    copy.append(title, detail, date);
    card.append(preview, copy);
    card.addEventListener("click", () => this.open(canvas.id));
    return card;
  }

  async loadPreview(card, canvas) {
    const { savedVersion } = await this.api.getCanvas(canvas.id);
    renderDocumentPreview(card.querySelector("canvas"), savedVersion.document);
    const count = savedVersion.document.nodes.length;
    card.querySelector(".card-detail").textContent = `${count} ${count === 1 ? "item" : "items"} · Version ${canvas.currentVersion}`;
    card.classList.add("preview-ready");
  }

  async open(id) {
    this.setBusy(true, "Opening canvas…");
    try {
      const result = await this.api.getCanvas(id);
      await this.onOpen(result);
    } catch (error) {
      this.showError(error.message);
    } finally {
      this.setBusy(false);
    }
  }

  setBusy(busy, message) {
    this.createButton.disabled = busy;
    this.grid.querySelectorAll(".saved-card").forEach((card) => {
      card.disabled = busy;
    });
    if (busy) {
      this.status.classList.remove("error");
      this.status.textContent = message;
    }
  }

  showLoading() {
    this.status.classList.remove("error");
    this.status.textContent = "Loading canvases…";
  }

  showError(message) {
    this.status.classList.add("error");
    this.status.textContent = message;
  }
}

function renderDocumentPreview(canvas, documentSnapshot) {
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(1, Math.round(rect.width));
  const height = Math.max(1, Math.round(rect.height));
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const context = canvas.getContext("2d");
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.fillStyle = "#dedbd3";
  context.fillRect(0, 0, width, height);

  const padding = 12;
  const pageSize = Math.min(width - padding * 2, height - padding * 2);
  const pageX = (width - pageSize) / 2;
  const pageY = (height - pageSize) / 2;
  const scale = pageSize / documentSnapshot.page.width;
  context.shadowColor = "rgba(30, 29, 25, 0.12)";
  context.shadowBlur = 8;
  context.shadowOffsetY = 2;
  context.fillStyle = "#fffefa";
  context.fillRect(pageX, pageY, pageSize, pageSize);
  context.shadowColor = "transparent";
  context.save();
  context.beginPath();
  context.rect(pageX, pageY, pageSize, pageSize);
  context.clip();
  context.fillStyle = "#22211e";
  context.textBaseline = "top";
  for (const node of documentSnapshot.nodes) {
    const objectScale = node.scale ?? 1;
    if (node.type === "text") {
      context.fillStyle = "#22211e";
      context.font = `${Math.max(6, 64 * scale * objectScale)}px sans-serif`;
      context.fillText(node.text, pageX + node.x * scale, pageY + node.y * scale);
      continue;
    }
    const first = node.points[0];
    if (first === undefined) continue;
    context.save();
    context.translate(pageX + node.x * scale, pageY + node.y * scale);
    context.scale(scale * objectScale, scale * objectScale);
    context.strokeStyle = node.color;
    context.fillStyle = node.color;
    context.lineWidth = node.width;
    context.lineCap = "round";
    context.lineJoin = "round";
    if (node.points.length === 1) {
      context.beginPath();
      context.arc(first.x, first.y, node.width / 2, 0, Math.PI * 2);
      context.fill();
    } else {
      context.beginPath();
      context.moveTo(first.x, first.y);
      node.points.slice(1).forEach((point) => context.lineTo(point.x, point.y));
      context.stroke();
    }
    context.restore();
  }
  context.restore();
}
