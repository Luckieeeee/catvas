export class CanvasApi {
  listCanvases() {
    return requestJson("/api/canvases");
  }

  getCanvas(id, version) {
    const query = version === undefined ? "" : `?version=${version}`;
    return requestJson(`/api/canvases/${encodeURIComponent(id)}${query}`);
  }

  listVersions(id) {
    return requestJson(`/api/canvases/${encodeURIComponent(id)}/versions`);
  }

  saveCanvas(canvas) {
    return requestJson("/api/canvases/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(canvas),
    });
  }
}

async function requestJson(url, options) {
  const response = await fetch(url, options);
  const result = await response.json().catch(() => ({
    error: "The server returned an invalid response",
  }));
  if (!response.ok) {
    throw new Error(result.error ?? `Request failed (${response.status})`);
  }
  return result;
}