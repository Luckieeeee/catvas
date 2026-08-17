import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./test/browser",
  fullyParallel: false,
  reporter: "line",
  use: {
    baseURL: "http://127.0.0.1:4173",
    channel: "chrome",
    headless: true,
  },
  webServer: {
    command: "CANVAS_DB_PATH=:memory: npm run app",
    url: "http://127.0.0.1:4173/demo/",
    reuseExistingServer: false,
  },
});
