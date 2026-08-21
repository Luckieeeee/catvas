import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.goto("/canvas/");
  await page.getByRole("button", { name: "Create canvas" }).click();
});

async function createPrompt(page) {
  const canvasId = decodeURIComponent(new URL(page.url()).pathname.split("/").filter(Boolean).at(-1));
  const sessionRequest = page.waitForRequest((request) =>
    request.method() === "POST" && request.url().endsWith("/api/v1/agent-sessions"));
  await page.getByRole("button", { name: "Connect agent" }).click();
  expect((await sessionRequest).postDataJSON()).toEqual({ canvasId });
  const sheet = page.getByRole("dialog", { name: "Connect an agent" });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText("Waiting for an agent to claim the prompt")).toBeVisible();
  const prompt = await page.locator("#agent-bootstrap-prompt").inputValue();
  const sessionUrl = /^Session URL: (.+)$/m.exec(prompt)?.[1];
  expect(sessionUrl).toBeTruthy();
  expect(prompt).not.toMatch(/Authorization:|claim token/iu);
  return { sheet, sessionUrl };
}

async function connectFakeAgent(page, request, suffix) {
  const { sheet, sessionUrl } = await createPrompt(page);
  const claimResponse = request.post(`${sessionUrl}/claim-requests`, {
    data: { identity: { id: `fake-${suffix}`, name: `Fake ${suffix} agent` } },
  });
  await expect(sheet.getByText("Review connection request", { exact: true })).toBeVisible();
  await sheet.getByRole("button", { name: "Approve" }).click();
  const claim = await claimResponse;
  const { agentToken } = await claim.json();
  await expect(sheet.getByText("Agent connected", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Close agent connection" }).click();
  return { sessionUrl, agentToken };
}

async function drawPath(page, box, points) {
  const first = points[0];
  await page.mouse.move(box.x + first.x, box.y + first.y);
  await page.mouse.down();
  for (const point of points.slice(1)) {
    await page.mouse.move(box.x + point.x, box.y + point.y, { steps: 2 });
  }
  await page.mouse.up();
}

async function drawAgentLassoAndQuestion(page, box, center) {
  await drawPath(page, box, [
    { x: center.x - 120, y: center.y - 90 },
    { x: center.x + 120, y: center.y - 90 },
    { x: center.x + 120, y: center.y + 90 },
    { x: center.x - 120, y: center.y + 90 },
    { x: center.x - 120, y: center.y - 90 },
  ]);
  const qx = center.x + 75;
  const qy = center.y - 35;
  await drawPath(page, box, [
    { x: qx - 18, y: qy + 8 }, { x: qx - 10, y: qy }, { x: qx + 2, y: qy - 2 },
    { x: qx + 14, y: qy + 5 }, { x: qx + 16, y: qy + 14 },
    { x: qx + 7, y: qy + 23 }, { x: qx, y: qy + 28 }, { x: qx, y: qy + 36 },
  ]);
  await drawPath(page, box, [{ x: qx, y: qy + 50 }]);
}

test("a fake terminal agent claims, exchanges ordered events, and disconnects", async ({ page, request }) => {
  const agentTool = page.getByRole("button", { name: "Agent", exact: true });
  await expect(agentTool).toBeDisabled();
  const { sheet, sessionUrl } = await createPrompt(page);

  const claimResponse = request.post(`${sessionUrl}/claim-requests`, {
    data: { identity: { id: "fake-terminal", name: "Fake terminal agent" } },
  });
  await expect(sheet.getByText("Review connection request", { exact: true })).toBeVisible();
  await expect(sheet.getByText("Fake terminal agent", { exact: true })).toBeVisible();

  const duplicate = await request.post(`${sessionUrl}/claim-requests`, {
    data: { identity: { id: "second", name: "Second agent" } },
  });
  expect(duplicate.status()).toBe(409);
  expect((await duplicate.json()).code).toBe("claim_request_exists");

  await sheet.getByRole("button", { name: "Approve" }).click();
  const claim = await claimResponse;
  expect(claim.ok()).toBeTruthy();
  const { agentToken } = await claim.json();

  const forbiddenRecognition = await request.post(`${sessionUrl}/recognitions`, {
    headers: { Authorization: `Bearer ${agentToken}` },
    data: { strokes: [{ id: "stroke-1", points: [{ x: 1, y: 1 }] }] },
  });
  expect(forbiddenRecognition.status()).toBe(401);

  await expect(sheet.getByText("Agent connected", { exact: true })).toBeVisible();
  await expect(sheet.getByText("Fake terminal agent", { exact: true })).toBeVisible();
  await expect(agentTool).toBeEnabled();

  for (const [type, sequence] of [["fake.ready", 1], ["fake.result", 2]]) {
    const published = await request.post(`${sessionUrl}/events`, {
      headers: { Authorization: `Bearer ${agentToken}` },
      data: { type, payload: { sequence } },
    });
    expect(published.status()).toBe(201);
  }
  const eventsResponse = await request.get(`${sessionUrl}/events?cursor=0&wait=0`, {
    headers: { Authorization: `Bearer ${agentToken}` },
  });
  const batch = await eventsResponse.json();
  expect(batch.events.map((event) => event.cursor)).toEqual([1, 2, 3]);
  expect(batch.events.map((event) => event.type)).toEqual(["agent.connected", "fake.ready", "fake.result"]);

  const disconnected = await request.post(`${sessionUrl}/disconnect`, {
    headers: { Authorization: `Bearer ${agentToken}` },
  });
  expect(disconnected.ok()).toBeTruthy();
  await expect(agentTool).toBeDisabled({ timeout: 5_000 });
  await expect(page.getByRole("button", { name: "Connect agent" })).toBeVisible();
});

test("leaving the canvas revokes an unclaimed session", async ({ page, request }) => {
  const { sessionUrl } = await createPrompt(page);
  await page.getByRole("button", { name: "Close agent connection" }).click();
  await page.getByRole("button", { name: "Back to your canvases" }).click();
  await expect(page.getByRole("heading", { name: "Your canvases" })).toBeVisible();

  await expect.poll(async () => {
    const response = await request.post(`${sessionUrl}/claim-requests`, {
      data: { identity: { id: "late", name: "Late agent" } },
    });
    return response.status();
  }).toBe(410);
});

test("opening another canvas through the library revokes the current agent session", async ({ page, request }) => {
  const firstTitle = `First agent canvas ${Date.now()}`;
  const secondTitle = `Second agent canvas ${Date.now()}`;
  const titleInput = page.getByRole("textbox", { name: "Canvas title" });
  const saveButton = page.getByRole("button", { name: "Save", exact: true });

  await titleInput.fill(firstTitle);
  await saveButton.click();
  await expect(page.locator("#save-status")).toContainText("Version 1 · Saved");
  await page.getByRole("button", { name: "Back to your canvases" }).click();
  await page.getByRole("button", { name: "Create canvas" }).click();
  await titleInput.fill(secondTitle);
  await saveButton.click();
  await expect(page.locator("#save-status")).toContainText("Version 1 · Saved");

  const { sessionUrl } = await createPrompt(page);
  await page.getByRole("button", { name: "Close agent connection" }).click();
  await page.getByRole("button", { name: "Back to your canvases" }).click();
  await page.getByRole("button", { name: `Open ${firstTitle}` }).click();
  await expect(titleInput).toHaveValue(firstTitle);

  await expect.poll(async () => {
    const response = await request.post(`${sessionUrl}/claim-requests`, {
      data: { identity: { id: "late", name: "Late agent" } },
    });
    return response.status();
  }).toBe(410);
});

test("connected agent receives authoritative typed semantics and streams an accepted response", async ({ page, request }) => {
  const title = `Agent answer ${Date.now()}`;
  await page.getByRole("textbox", { name: "Canvas title" }).fill(title);
  const canvas = page.getByTestId("canvas");
  const box = await canvas.boundingBox();
  const center = { x: box.width / 2, y: box.height / 2 };
  await canvas.click({ position: center });
  const input = page.getByRole("textbox", { name: "New canvas label" });
  await input.fill("What color is a clear daytime sky?");
  await input.press("Enter");

  const { sheet, sessionUrl } = await createPrompt(page);
  const claimResponse = request.post(`${sessionUrl}/claim-requests`, {
    data: { identity: { id: "answering-fake", name: "Answering fake agent" } },
  });
  await expect(sheet.getByText("Review connection request", { exact: true })).toBeVisible();
  await sheet.getByRole("button", { name: "Approve" }).click();
  const claim = await claimResponse;
  const { agentToken } = await claim.json();
  await expect(sheet.getByText("Agent connected", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Close agent connection" }).click();
  await page.getByRole("button", { name: "Agent", exact: true }).click();

  const absolute = (point) => ({ x: box.x + point.x, y: box.y + point.y });
  const draw = async (points) => {
    const first = absolute(points[0]);
    await page.mouse.move(first.x, first.y);
    await page.mouse.down();
    for (const point of points.slice(1)) {
      const next = absolute(point);
      await page.mouse.move(next.x, next.y, { steps: 2 });
    }
    await page.mouse.up();
  };
  await draw([
    { x: center.x - 180, y: center.y - 70 },
    { x: center.x + 180, y: center.y - 70 },
    { x: center.x + 180, y: center.y + 70 },
    { x: center.x - 180, y: center.y + 70 },
    { x: center.x - 180, y: center.y - 70 },
  ]);
  const qx = center.x + 105;
  const qy = center.y - 35;
  await draw([
    { x: qx - 18, y: qy + 8 }, { x: qx - 10, y: qy }, { x: qx + 2, y: qy - 2 },
    { x: qx + 14, y: qy + 5 }, { x: qx + 16, y: qy + 14 },
    { x: qx + 7, y: qy + 23 }, { x: qx, y: qy + 28 }, { x: qx, y: qy + 36 },
  ]);
  await draw([{ x: qx, y: qy + 50 }]);

  const eventsResponse = await request.get(`${sessionUrl}/events?cursor=1&wait=7000`, {
    headers: { Authorization: `Bearer ${agentToken}` },
  });
  expect(eventsResponse.ok()).toBeTruthy();
  const events = await eventsResponse.json();
  const captureEvent = events.events.find((event) => event.type === "capture.request");
  expect(captureEvent).toBeTruthy();
  expect(captureEvent.payload.semanticContent.text).toBe("What color is a clear daytime sky?");
  expect(captureEvent.payload.semanticContent.typedText).toBe("What color is a clear daytime sky?");
  expect(captureEvent.payload.recognizedCommand).toBe("question");
  expect(captureEvent.payload.instructions).toContain("Never reply that no question was detected.");
  expect(captureEvent.payload.image).toBeNull();
  expect(captureEvent.payload.imageUrl).toBeUndefined();

  const publish = (type, payload) => request.post(`${sessionUrl}/events`, {
    headers: { Authorization: `Bearer ${agentToken}` },
    data: { type, payload: { requestId: captureEvent.payload.requestId, ...payload } },
  });
  await publish("capture.response.delta", { textDelta: "The sky " });
  await publish("capture.response.delta", { textDelta: "appears blue." });
  await publish("capture.response.completed", {});
  await expect(page.getByRole("button", { name: "Text", exact: true })).toBeEnabled();

  const side = Math.min(box.width, box.height);
  const scale = side / 4096;
  const offsetX = (box.width - side) / 2;
  const offsetY = (box.height - side) / 2;
  const responseScreen = {
    x: offsetX + captureEvent.payload.responseAnchor.x * scale,
    y: offsetY + captureEvent.payload.responseAnchor.y * scale,
  };
  await canvas.click({ position: { x: responseScreen.x + 28, y: responseScreen.y + 44 } });
  await expect(page.getByRole("button", { name: "Text", exact: true })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Undo" })).toBeEnabled();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByRole("button", { name: "Redo" })).toBeEnabled();
  await page.getByRole("button", { name: "Redo" }).click();

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator("#save-status")).toContainText("Version 1 · Saved");
  await page.getByRole("button", { name: "Back to your canvases" }).click();
  const card = page.getByRole("button", { name: `Open ${title}` });
  await expect(card).toContainText("2 items");
  await card.click();
  await expect(page.locator("#save-status")).toContainText("Version 1 · Saved");
});

test("accepted handwriting recognition publishes text and omits the capture image", async ({ page, request }) => {
  let recognitionRequest;
  await page.route("**/recognitions", async (route) => {
    recognitionRequest = route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        status: "accepted",
        provider: "myscript-iink-rest",
        format: "markdown-latex",
        text: "Recognized $x^2$",
        blocks: [{
          type: "text",
          label: "Recognized $x^2$",
          bounds: { x: 1900, y: 1900, width: 200, height: 100 },
          strokeRanges: [{ from: 0, to: 0 }],
        }],
      }),
    });
  });

  const canvas = page.getByTestId("canvas");
  const box = await canvas.boundingBox();
  const center = { x: box.width / 2, y: box.height / 2 };
  await page.getByRole("button", { name: "Stroke", exact: true }).click();
  await drawPath(page, box, [
    { x: center.x - 55, y: center.y },
    { x: center.x - 20, y: center.y - 25 },
    { x: center.x + 15, y: center.y + 25 },
    { x: center.x + 55, y: center.y },
  ]);

  const { sessionUrl, agentToken } = await connectFakeAgent(page, request, "recognition");
  await page.getByRole("button", { name: "Agent", exact: true }).click();
  await drawAgentLassoAndQuestion(page, box, center);

  const eventsResponse = await request.get(`${sessionUrl}/events?cursor=1&wait=7000`, {
    headers: { Authorization: `Bearer ${agentToken}` },
  });
  const events = await eventsResponse.json();
  const captureEvent = events.events.find((event) => event.type === "capture.request");
  expect(captureEvent).toBeTruthy();
  expect(recognitionRequest.strokes).toHaveLength(1);
  expect(recognitionRequest.strokes[0].points.length).toBeGreaterThan(1);
  expect(captureEvent.payload.semanticContent.text).toBe("Recognized $x^2$");
  expect(captureEvent.payload.semanticContent.typedText).toBe("");
  expect(captureEvent.payload.semanticContent.recognizedInk).toMatchObject({
    provider: "myscript-iink-rest",
    format: "markdown-latex",
    text: "Recognized $x^2$",
  });
  expect(captureEvent.payload.image).toBeNull();
  expect(captureEvent.payload.imageUrl).toBeUndefined();
});

test("recognition failure silently preserves the authenticated PNG fallback", async ({ page, request }) => {
  let captureUploads = 0;
  page.on("request", (browserRequest) => {
    if (browserRequest.method() === "POST" && /\/captures$/u.test(browserRequest.url())) {
      captureUploads += 1;
    }
  });
  await page.route("**/recognitions", (route) => route.fulfill({
    status: 503,
    contentType: "application/json",
    body: JSON.stringify({ error: "Handwriting recognition is unavailable" }),
  }));

  const canvas = page.getByTestId("canvas");
  const box = await canvas.boundingBox();
  const center = { x: box.width / 2, y: box.height / 2 };
  await page.getByRole("button", { name: "Stroke", exact: true }).click();
  await drawPath(page, box, [
    { x: center.x - 55, y: center.y },
    { x: center.x - 20, y: center.y - 25 },
    { x: center.x + 15, y: center.y + 25 },
    { x: center.x + 55, y: center.y },
  ]);

  const { sessionUrl, agentToken } = await connectFakeAgent(page, request, "fallback");
  await page.getByRole("button", { name: "Agent", exact: true }).click();
  await drawAgentLassoAndQuestion(page, box, center);

  const eventsResponse = await request.get(`${sessionUrl}/events?cursor=1&wait=7000`, {
    headers: { Authorization: `Bearer ${agentToken}` },
  });
  const events = await eventsResponse.json();
  const captureEvent = events.events.find((event) => event.type === "capture.request");
  expect(captureEvent).toBeTruthy();
  expect(captureUploads).toBe(1);
  expect(captureEvent.payload.semanticContent.recognizedInk).toBeUndefined();
  expect(captureEvent.payload.image).toMatchObject({
    authentication: "One GET with the bearer session token",
  });
  expect(captureEvent.payload.instructions).toContain(
    "When image is present, fetch image.url exactly once using the bearer session token.",
  );
  expect(captureEvent.payload.imageUrl).toBeUndefined();

  const unauthenticated = await request.get(captureEvent.payload.image.url);
  expect(unauthenticated.status()).toBe(401);
  const authenticated = await request.get(captureEvent.payload.image.url, {
    headers: { Authorization: `Bearer ${agentToken}` },
  });
  expect(authenticated.ok()).toBeTruthy();
  expect(authenticated.headers()["content-type"]).toBe("image/png");
});

test("unrecognized command ink triggers MyScript and retains the PNG on failure", async ({ page, request }) => {
  let recognitionCalls = 0;
  await page.route("**/recognitions", (route) => {
    recognitionCalls += 1;
    return route.fulfill({ status: 500, body: "unexpected recognition request" });
  });

  const canvas = page.getByTestId("canvas");
  const box = await canvas.boundingBox();
  const center = { x: box.width / 2, y: box.height / 2 };
  await page.getByRole("button", { name: "Stroke", exact: true }).click();
  await drawPath(page, box, [
    { x: center.x - 45, y: center.y - 15 },
    { x: center.x, y: center.y + 15 },
    { x: center.x + 45, y: center.y - 15 },
  ]);

  const { sessionUrl, agentToken } = await connectFakeAgent(page, request, "unknown-command");
  await page.getByRole("button", { name: "Agent", exact: true }).click();
  await drawPath(page, box, [
    { x: center.x - 120, y: center.y - 90 },
    { x: center.x + 120, y: center.y - 90 },
    { x: center.x + 120, y: center.y + 90 },
    { x: center.x - 120, y: center.y + 90 },
    { x: center.x - 120, y: center.y - 90 },
  ]);
  await drawPath(page, box, [
    { x: center.x - 30, y: center.y + 55 },
    { x: center.x + 30, y: center.y + 55 },
  ]);

  const eventsResponse = await request.get(`${sessionUrl}/events?cursor=1&wait=7000`, {
    headers: { Authorization: `Bearer ${agentToken}` },
  });
  const events = await eventsResponse.json();
  const captureEvent = events.events.find((event) => event.type === "capture.request");
  expect(captureEvent).toBeTruthy();
  expect(recognitionCalls).toBe(1);
  expect(captureEvent.payload.recognizedCommand).toBeNull();
  expect(captureEvent.payload.semanticContent.recognizedInk).toBeUndefined();
  expect(captureEvent.payload.image).toMatchObject({
    authentication: "One GET with the bearer session token",
  });
  expect(captureEvent.payload.imageUrl).toBeUndefined();
});
