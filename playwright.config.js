import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./test/browser",
  fullyParallel: false,
  reporter: "line",
  use: {
    baseURL: "http://127.0.0.1:4174",
    channel: "chrome",
    headless: true,
  },
  webServer: {
    command: "PORT=4174 CANVAS_DB_PATH=:memory: npm run app",
    url: "http://127.0.0.1:4174/canvas/",
    reuseExistingServer: false,
  },
});
