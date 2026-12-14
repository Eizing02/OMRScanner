import accounts from "./playwright.accounts.config";
const baseURL = "http://localhost:3254";
const config = {
  ...accounts,
  testMatch: "continuous-live.spec.ts",
  timeout: 130000,
  use: {
    ...accounts.use,
    baseURL,
    channel: "chrome",
    viewport: { width: 390, height: 844 },
  },
  webServer: {
    ...accounts.webServer,
    command: "npm run dev -- --webpack --hostname 127.0.0.1 --port 3254",
    url: baseURL + "/login",
    env: {
      NEXT_PUBLIC_DEMO_MODE: "false",
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test_fixture_only",
      NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:3256",
    },
  },
};

export default config;
