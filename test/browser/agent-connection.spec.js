import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.goto("/demo/");
  await page.getByRole("button", { name: "Create canvas" }).click();
});

async function createPrompt(page) {
  await page.getByRole("button", { name: "Connect agent" }).click();
  const sheet = page.getByRole("dialog", { name: "Connect an agent" });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText("Waiting for an agent to claim the prompt")).toBeVisible();
  const prompt = await page.locator("#agent-bootstrap-prompt").inputValue();
  const sessionUrl = /^Session URL: (.+)$/m.exec(prompt)?.[1];
  const claimToken = /^One-time 256-bit claim token: (.+)$/m.exec(prompt)?.[1];
  expect(sessionUrl).toBeTruthy();
  expect(claimToken).toBeTruthy();
  return { sheet, sessionUrl, claimToken };
}

test("a fake terminal agent claims, exchanges ordered events, and disconnects", async ({ page, request }) => {
  const agentTool = page.getByRole("button", { name: "Agent", exact: true });
  await expect(agentTool).toBeDisabled();
  const { sheet, sessionUrl, claimToken } = await createPrompt(page);

  const invalidClaim = await request.post(`${sessionUrl}/claim`, {
    headers: { Authorization: "Bearer invalid" },
    data: { identity: { id: "fake-terminal", name: "Fake terminal agent" } },
  });
  expect(invalidClaim.status()).toBe(401);

  const claim = await request.post(`${sessionUrl}/claim`, {
    headers: { Authorization: `Bearer ${claimToken}` },
    data: { identity: { id: "fake-terminal", name: "Fake terminal agent" } },
  });
  expect(claim.ok()).toBeTruthy();
  const { agentToken } = await claim.json();

  const duplicate = await request.post(`${sessionUrl}/claim`, {
    headers: { Authorization: `Bearer ${claimToken}` },
    data: { identity: { id: "second", name: "Second agent" } },
  });
  expect(duplicate.status()).toBe(409);
  expect((await duplicate.json()).code).toBe("duplicate_claim");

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
  const { sessionUrl, claimToken } = await createPrompt(page);
  await page.getByRole("button", { name: "Close agent connection" }).click();
  await page.getByRole("button", { name: "Back to your canvases" }).click();
  await expect(page.getByRole("heading", { name: "Your canvases" })).toBeVisible();

  await expect.poll(async () => {
    const response = await request.post(`${sessionUrl}/claim`, {
      headers: { Authorization: `Bearer ${claimToken}` },
      data: { identity: { id: "late", name: "Late agent" } },
    });
    return response.status();
  }).toBe(410);
});

test("loading another canvas revokes the current agent session", async ({ page, request }) => {
  const firstTitle = `First agent canvas ${Date.now()}`;
  const secondTitle = `Second agent canvas ${Date.now()}`;
  const titleInput = page.getByRole("textbox", { name: "Canvas title" });
  const saveButton = page.getByRole("button", { name: "Save", exact: true });

  await titleInput.fill(firstTitle);
  await saveButton.click();
  await expect(page.locator("#save-status")).toContainText("Version 1 · Saved");
  await page.getByRole("button", { name: "New" }).click();
  await titleInput.fill(secondTitle);
  await saveButton.click();
  await expect(page.locator("#save-status")).toContainText("Version 1 · Saved");

  const { sessionUrl, claimToken } = await createPrompt(page);
  await page.getByRole("button", { name: "Close agent connection" }).click();
  await page.getByRole("combobox", { name: "Saved canvases" }).selectOption({ label: `${firstTitle} · v1` });
  await page.getByRole("button", { name: "Load" }).click();
  await expect(titleInput).toHaveValue(firstTitle);

  await expect.poll(async () => {
    const response = await request.post(`${sessionUrl}/claim`, {
      headers: { Authorization: `Bearer ${claimToken}` },
      data: { identity: { id: "late", name: "Late agent" } },
    });
    return response.status();
  }).toBe(410);
});
