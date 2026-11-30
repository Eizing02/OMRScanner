import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import sharp from "sharp";
import { readOpticalMarks } from "@/lib/omr/detect-bubbles";
import { captureFixture, defocusIdColumn } from "../capture-fixture";
const userA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  userB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const schoolA = "11111111-1111-4111-8111-111111111111",
  schoolB = "22222222-2222-4222-8222-222222222222";
const access = (id = userA, status = "approved", role = "teacher") => ({
  userId: id,
  email: id === userA ? "teacher-a@example.test" : "teacher-b@example.test",
  displayName: id === userA ? "ครูบัญชี ก" : "ครูบัญชี ข",
  role,
  status,
  schoolId: status === "approved" ? (id === userA ? schoolA : schoolB) : null,
});
async function fixtures(
  page: Page,
  getAccess: () => ReturnType<typeof access> | null,
) {
  await page.route("https://accounts-test.supabase.co/**", (route) =>
    route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ error: "fixture_no_session" }),
    }),
  );
  await page.route("**/api/auth/status", (route) =>
    route.fulfill({
      json: { data: { configured: true, googleEnabled: true } },
    }),
  );
  await page.route("**/api/me/context", (route) => {
    const current = getAccess();
    return route.fulfill({
      status: current ? 200 : 401,
      json: current
        ? { data: current, error: null }
        : { data: null, error: { messageTh: "กรุณาเข้าสู่ระบบ" } },
    });
  });
  await page.route("**/api/exams", (route) =>
    route.fulfill({ json: { data: [], error: null } }),
  );
  await page.route("**/api/integrations/mathquest", (route) =>
    route.fulfill({
      json: {
        data: {
          enabled: false,
          receiverReady: false,
          readOnly: false,
          connection: null,
          publication: null,
        },
        error: null,
      },
    }),
  );
  await page.route("**/api/omr-layouts", (route) =>
    route.fulfill({ json: { data: [], error: null } }),
  );
  await page.route("**/api/scan-records**", (route) =>
    route.fulfill({
      json: {
        data:
          new URL(route.request().url()).searchParams.get("view") === "summary"
            ? {
                activeCount: 1,
                classrooms: [{ name: "ม.1/2", count: 1 }],
                reviewCount: 0,
                recentReviews: [],
                exams: [],
              }
            : {
                items: [],
                total: 0,
                counts: { needs_review: 0, verified: 0, voided: 0 },
                reviews: [],
                versions: [],
              },
        error: null,
      },
    }),
  );
  await page.route("**/api/settings", (route) =>
    route.fulfill({
      json: {
        data: {
          school:
            route.request().headers()["x-workspace-id"] === schoolB
              ? "โรงเรียนบัญชี ข"
              : "โรงเรียนบัญชี ก",
          image_url: null,
          image_public_id: null,
          revision: "33333333-3333-4333-8333-333333333333",
          settings: { academicYear: 2569, term: 1, subjects: [] },
          canUpload: true,
          cleanupPending: 0,
        },
        error: null,
      },
    }),
  );
  await page.route("**/api/students**", (route) => {
    const student = {
      id: "44444444-4444-4444-8444-444444444444",
      student_code: "02074",
      prefix: "เด็กชาย",
      first_name:
        route.request().headers()["x-workspace-id"] === schoolB
          ? "นักเรียนบัญชีข"
          : "นักเรียนบัญชีก",
      last_name: "ตัวอย่าง",
      classroom_name: "ม.1/2",
      number: null,
      active: true,
      revision: 1,
    };
    const view = new URL(route.request().url()).searchParams.get("view");
    return route.fulfill({
      json: {
        data:
          route.request().method() === "POST"
            ? { added: 0, updated: 0 }
            : view === "directory_options"
              ? { canCreate: false, directories: [], accounts: [] }
              : view
                ? {
                    students: [student],
                    total: 1,
                    activeCount: 1,
                    classrooms: [{ name: "ม.1/2", count: 1 }],
                    page: 0,
                    limit: 50,
                  }
                : [student],
        error: null,
      },
    });
  });
}

test("auto capture recovers a blurred student ID from a still, supports retake and saves processed pixels only", async ({
  page,
}) => {
  await fixtures(page, () => access());
  const legacyDownloads: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/omr-assets/opencv.js"))
      legacyDownloads.push(request.url());
  });
  const { image, template } = await captureFixture();
  const blurredVideo = await defocusIdColumn(image, template, 4);
  let posted: Record<string, unknown> | null = null;
  await page.route("**/api/scan-records**", async (route) => {
    if (route.request().method() === "POST") {
      const form = await new Response(
        new Uint8Array(route.request().postDataBuffer()!),
        {
          headers: {
            "Content-Type": route.request().headers()["content-type"],
          },
        },
      ).formData();
      posted = JSON.parse(String(form.get("metadata")));
      const processed = form.get("processed") as Blob;
      expect(processed).toBeInstanceOf(Blob);
      const { data, info } = await sharp(
        Buffer.from(await processed.arrayBuffer()),
      )
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const read = readOpticalMarks(
        {
          width: info.width,
          height: info.height,
          data: new Uint8ClampedArray(data),
        },
        template,
      );
      expect(read.studentCode).toBe("02074");
      await new Promise((resolve) => setTimeout(resolve, 1100));
      return route.fulfill({
        json: {
          data: [
            {
              id: crypto.randomUUID(),
              studentCode: "02074",
              name: "นักเรียนทดสอบ",
              score: 20,
              maxScore: 20,
            },
          ],
          error: null,
        },
      });
    }
    return route.fulfill({
      json: {
        data: new URL(route.request().url()).searchParams.has("token")
          ? template
          : { reviews: [], versions: [] },
        error: null,
      },
    });
  });
  await page.addInitScript(
    async ({ stillPng, previewPng }) => {
      const canvas = document.createElement("canvas");
      canvas.width = 1200;
      canvas.height = 1600;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#273642";
      ctx.fillRect(0, 0, 1200, 1600);
      const image = new Image();
      image.src = stillPng;
      const preview = new Image();
      preview.src = previewPng;
      await Promise.all([image.decode(), preview.decode()]);
      ctx.drawImage(preview, 150, 160, 900, 1273);
      // Deliberately different still FOV/size: reusing video corners would fail.
      Object.defineProperty(window, "ImageCapture", {
        configurable: true,
        value: class {
          async takePhoto() {
            const still = document.createElement("canvas");
            still.width = 1600;
            still.height = 1800;
            const photo = still.getContext("2d")!;
            photo.fillStyle = "#273642";
            photo.fillRect(0, 0, 1600, 1800);
            photo.drawImage(image, 270, 70, 1125, 1591);
            return new Promise<Blob>((resolve, reject) =>
              still.toBlob(
                (blob) =>
                  blob ? resolve(blob) : reject(new Error("PHOTO_FAILED")),
                "image/png",
              ),
            );
          }
        },
      });
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        value: async () => {
          const media = canvas.captureStream(10);
          const frames = setInterval(() => {
            if (
              media
                .getVideoTracks()
                .every((track) => track.readyState === "ended")
            )
              clearInterval(frames);
            else ctx.drawImage(preview, 150, 160, 900, 1273);
          }, 100);
          return media;
        },
      });
    },
    {
      stillPng: `data:image/png;base64,${image.toString("base64")}`,
      previewPng: `data:image/png;base64,${blurredVideo.toString("base64")}`,
    },
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/scan");
  await page.getByLabel("สแกนต่อเนื่อง", { exact: true }).uncheck();
  await page
    .getByRole("combobox", { name: "รูปแบบกระดาษ" })
    .selectOption("single");
  await expect(
    page.getByRole("button", { name: "อัตโนมัติ", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "เปิดกล้อง", exact: true }).click();
  await expect(page.getByAltText("ภาพหลังปรับมุม")).toBeVisible({
    timeout: 45000,
  });
  await expect(page.locator(".scanner-task")).toHaveAttribute(
    "data-scanner-engine",
    "scanic-worker",
  );
  expect(legacyDownloads).toEqual([]);
  await expect(
    page.getByRole("button", { name: "ยืนยันมุมกระดาษ" }),
  ).toHaveCount(0);
  expect(
    await page
      .locator("video")
      .evaluate((el) =>
        ((el as HTMLVideoElement).srcObject as MediaStream)
          .getTracks()
          .every((t) => t.readyState === "ended"),
      ),
  ).toBe(true);
  await page.getByRole("button", { name: "ถ่ายใหม่", exact: true }).click();
  await expect(page.getByAltText("ภาพหลังปรับมุม")).toBeVisible({
    timeout: 30000,
  });
  await page.screenshot({
    path: ".impeccable/review/auto-capture-mobile.png",
    fullPage: true,
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth + 1,
    ),
  ).toBe(false);
  await page
    .getByRole("button", { name: "อ่านคำตอบและบันทึก", exact: true })
    .click();
  await expect(page.getByRole("timer", { name: "เวลาประมวลผล" })).toBeVisible();
  await expect(page.locator(".scanner-task")).toHaveAttribute(
    "data-scanner-phase",
    "uploading",
  );
  await expect(page.getByRole("button", { name: "สแกนใบถัดไป" })).toBeVisible();
  await expect(page.getByRole("timer")).toHaveCount(0);
  await expect(page.locator(".scanner-task")).toHaveAttribute(
    "data-scanner-phase",
    "needs_review",
  );
  expect(posted).not.toHaveProperty("original");
  expect(posted).toMatchObject({
    paper: "single",
    expectedExamId: template.exam_id,
  });
  await page.getByRole("button", { name: "สแกนใบถัดไป" }).click();
  await expect(page.locator("video")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "อัตโนมัติ", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
});
test("pending, rejected and suspended accounts cannot mount the workspace", async ({
  page,
}) => {
  let current = access(userA, "pending");
  await fixtures(page, () => current);
  let workspaceCalls = 0;
  page.on("request", (request) => {
    if (
      /\/api\/(students|exams|settings|omr-layouts)$/.test(
        new URL(request.url()).pathname,
      )
    )
      workspaceCalls++;
  });
  await page.goto("/dashboard");
  await expect(
    page.getByRole("heading", { name: "บัญชีของคุณกำลังรออนุมัติ" }),
  ).toBeVisible();
  expect(workspaceCalls).toBe(0);
  await expect(page.getByRole("link", { name: "คลังชุดสอบ" })).toHaveCount(0);
  current = access(userA, "suspended");
  await page.getByRole("button", { name: "ตรวจสอบสถานะอีกครั้ง" }).click();
  await expect(
    page.getByRole("heading", { name: "บัญชีนี้ถูกระงับการใช้งาน" }),
  ).toBeVisible();
  expect(workspaceCalls).toBe(0);
  current = access(userA, "rejected");
  await page.getByRole("button", { name: "ตรวจสอบสถานะอีกครั้ง" }).click();
  await expect(
    page.getByRole("heading", { name: "บัญชีนี้ยังไม่ได้รับสิทธิ์ใช้งาน" }),
  ).toBeVisible();
  expect(workspaceCalls).toBe(0);
});
test("a refreshed account remounts caches and scopes all data requests", async ({
  page,
}) => {
  let current = access();
  await fixtures(page, () => current);
  await page.goto("/students");
  await expect(
    page.getByRole("heading", { name: "นักเรียนและห้องเรียน", exact: true }),
  ).toBeVisible({ timeout: 30000 });
  await expect(page.locator("thead th")).toHaveText([
    "",
    "รหัสประจำตัว",
    "ชื่อ",
    "นามสกุล",
    "ระดับชั้น",
    "จัดการนักเรียน",
  ]);
  await expect(page.locator("tbody td")).toHaveText([
    "",
    "02074",
    "เด็กชายนักเรียนบัญชีก",
    "ตัวอย่าง",
    "ม.1/2",
    "",
  ]);
  current = access(userB);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator("tbody td")).toHaveText([
    "",
    "02074",
    "เด็กชายนักเรียนบัญชีข",
    "ตัวอย่าง",
    "ม.1/2",
    "",
  ]);
  await expect(
    page.getByRole("cell", { name: "เด็กชายนักเรียนบัญชีก", exact: true }),
  ).toHaveCount(0);
  await expect(page.locator(".school-context")).toContainText(
    "โรงเรียนบัญชี ข",
  );
  current = access(userB, "suspended");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(
    page.getByRole("heading", { name: "บัญชีนี้ถูกระงับการใช้งาน" }),
  ).toBeVisible();
  await expect(
    page.getByRole("cell", { name: "เด็กชายนักเรียนบัญชีข", exact: true }),
  ).toHaveCount(0);
});
test("continuous scanning keeps the camera live, retains failed images, retries idempotently and waits for paper removal", async ({
  page,
}) => {
  await fixtures(page, () => access());
  const { image, template } = await captureFixture();
  const second = await captureFixture({}, "02075");
  const third = await captureFixture({}, "02076");
  const submissions: { requestId: string; paper: string }[] = [];
  const observedCodes: (string | null)[] = [];
  let releaseResponse!: () => void;
  const holdResponse = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  page.on("close", releaseResponse);
  await page.route("**/api/scan-records**", async (route) => {
    if (route.request().method() !== "POST") {
      if (new URL(route.request().url()).searchParams.has("token"))
        return route.fulfill({ json: { data: template, error: null } });
      return route.fallback();
    }
    const form = await new Response(
      new Uint8Array(route.request().postDataBuffer()!),
      {
        headers: { "Content-Type": route.request().headers()["content-type"] },
      },
    ).formData();
    submissions.push(JSON.parse(String(form.get("metadata"))));
    if (submissions.length === 1)
      return route.fulfill({
        status: 503,
        json: {
          data: null,
          error: { messageTh: "เครือข่ายขัดข้อง กดลองใหม่" },
        },
      });
    const processed = form.get("processed") as File;
    const { data, info } = await sharp(
      Buffer.from(await processed.arrayBuffer()),
    )
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const code = readOpticalMarks(
      {
        data: new Uint8ClampedArray(data),
        width: info.width,
        height: info.height,
      },
      template,
    ).studentCode;
    observedCodes.push(code);
    if (submissions.length === 3) await holdResponse;
    return route.fulfill({
      json: {
        data: [
          {
            id: crypto.randomUUID(),
            studentCode: code,
            name: "นักเรียนจำลอง",
            score: 20,
            maxScore: 20,
          },
        ],
        error: null,
      },
    });
  });
  await page.addInitScript(
    async (pngs) => {
      const canvas = document.createElement("canvas");
      canvas.width = 1200;
      canvas.height = 1600;
      const ctx = canvas.getContext("2d")!;
      const images = await Promise.all(
        pngs.map(async (src) => {
          const image = new Image();
          image.src = src;
          await image.decode();
          return image;
        }),
      );
      let present = true;
      let index = 0;
      let holdEncodes = false;
      const pendingEncodes: (() => void)[] = [];
      const toBlob = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
        const encode = () => toBlob.call(this, callback, type, quality);
        if (holdEncodes) pendingEncodes.push(encode);
        else encode();
      };
      window.addEventListener("test-hold-encodes", (event) => {
        holdEncodes = (event as CustomEvent<boolean>).detail;
        if (!holdEncodes)
          pendingEncodes.splice(0).forEach((encode) => encode());
      });
      window.addEventListener("test-paper-index", (event) => {
        index = (event as CustomEvent<number>).detail;
      });
      window.addEventListener("test-paper-presence", (event) => {
        present = (event as CustomEvent<boolean>).detail;
      });
      const draw = () => {
        ctx.fillStyle = "#273642";
        ctx.fillRect(0, 0, 1200, 1600);
        if (present) ctx.drawImage(images[index], 150, 160, 900, 1273);
      };
      draw();
      Object.defineProperty(window, "ImageCapture", {
        configurable: true,
        value: undefined,
      });
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        value: async () => {
          const media = canvas.captureStream(10);
          const timer = setInterval(() => {
            if (media.getVideoTracks().every((t) => t.readyState === "ended"))
              clearInterval(timer);
            else draw();
          }, 100);
          return media;
        },
      });
    },
    [image, second.image, third.image].map(
      (png) => `data:image/png;base64,${png.toString("base64")}`,
    ),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/scan");
  await expect(page.getByLabel("สแกนต่อเนื่อง", { exact: true })).toBeChecked();
  await expect(
    page.getByRole("combobox", { name: "รูปแบบกระดาษ" }),
  ).toHaveValue("single");
  await page.getByRole("button", { name: "เปิดกล้อง", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "ลองส่งอีกครั้ง" }),
  ).toBeVisible({ timeout: 45000 });
  await page.getByRole("link", { name: "ตรวจผล", exact: true }).click();
  await expect(page).toHaveURL(/\/scan$/);
  await page.getByRole("button", { name: "ลองส่งอีกครั้ง" }).click();
  await expect(page.locator(".scan-batch-status")).toContainText(
    "บันทึกแล้ว 1 ใบ",
  );
  expect(submissions[0].requestId).toBe(submissions[1].requestId);
  await page.waitForTimeout(1800);
  expect(submissions).toHaveLength(2);
  expect(
    await page
      .locator("video")
      .evaluate(
        (v) =>
          ((v as HTMLVideoElement).srcObject as MediaStream).getVideoTracks()[0]
            .readyState,
      ),
  ).toBe("live");
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("test-hold-encodes", { detail: true }),
    );
    window.dispatchEvent(new CustomEvent("test-paper-index", { detail: 1 }));
    window.dispatchEvent(
      new CustomEvent("test-paper-presence", { detail: false }),
    );
  });
  await expect(page.locator(".camera-status")).toContainText(
    "วางจุดดำทั้ง 4 มุมให้อยู่ในกรอบมุมจอ",
    { timeout: 15000 },
  );
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent("test-paper-presence", { detail: true }),
    ),
  );
  await expect(page.locator(".scan-batch-status")).toContainText(
    "บันทึกแล้ว 1 ใบ · รอบันทึก 1 ภาพ",
    { timeout: 30000 },
  );
  await expect(
    page.getByRole("button", { name: "รับใบถัดไป", exact: true }),
  ).toBeEnabled();
  expect(submissions).toHaveLength(2);
  // Replace the page without a frame of empty background.
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent("test-paper-index", { detail: 2 })),
  );
  await page.waitForTimeout(300);
  await page.getByRole("button", { name: "รับใบถัดไป", exact: true }).click();
  await expect(page.locator(".scan-batch-status")).toContainText(
    "บันทึกแล้ว 1 ใบ · รอบันทึก 2 ภาพ",
  );
  expect(submissions).toHaveLength(2);
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent("test-hold-encodes", { detail: false }),
    ),
  );
  await expect.poll(() => submissions.length).toBe(3);
  await expect(page.locator(".scan-batch-status")).toContainText(
    "บันทึกแล้ว 1 ใบ · รอบันทึก 2 ภาพ",
  );
  releaseResponse();
  await expect(page.locator(".scan-batch-status")).toContainText(
    "บันทึกแล้ว 3 ใบ",
  );
  expect(submissions).toHaveLength(4);
  expect(submissions[2].requestId).not.toBe(submissions[1].requestId);
  expect(submissions[3].requestId).not.toBe(submissions[2].requestId);
  expect(observedCodes).toEqual(["02074", "02075", "02076"]);
  for (const [name, width, height] of [
    ["phone", 390, 844],
    ["ipad", 768, 1024],
    ["ipad-landscape", 1024, 768],
    ["desktop", 1440, 1000],
  ] as const) {
    await page.setViewportSize({ width, height });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth + 1,
      ),
    ).toBe(false);
    await page.screenshot({
      path: `.impeccable/review/continuous-scanner-${name}.png`,
      fullPage: true,
    });
    expect(
      (
        await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
          .analyze()
      ).violations,
    ).toEqual([]);
  }
});

test("Google entry and pending state have Thai accessible desktop and mobile layouts", async ({
  page,
}) => {
  let current: ReturnType<typeof access> | null = null;
  await fixtures(page, () => current);
  await page.goto("/login");
  await expect(
    page.getByRole("button", { name: "เข้าสู่ระบบด้วย Google" }),
  ).toBeEnabled();
  for (const [name, width, height] of [
    ["desktop", 1440, 1000],
    ["mobile", 390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({
      path: `.impeccable/review/accounts-login-${name}.png`,
      fullPage: true,
    });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth + 1,
      ),
    ).toBe(false);
    expect(
      (
        await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
          .analyze()
      ).violations,
    ).toEqual([]);
  }
  current = access(userA, "pending");
  await page.goto("/dashboard");
  await expect(
    page.getByRole("heading", { name: "บัญชีของคุณกำลังรออนุมัติ" }),
  ).toBeVisible();
  await page.screenshot({
    path: ".impeccable/review/accounts-pending-mobile.png",
    fullPage: true,
  });
  expect(
    (
      await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
        .analyze()
    ).violations,
  ).toEqual([]);
});
test("owner manages access with reasons and inspects another workspace read-only", async ({
  page,
}) => {
  const current = access(userA, "approved", "owner");
  await fixtures(page, () => current);
  let teacher = access(userB);
  const decisions: unknown[] = [];
  await page.route("**/api/admin/users", async (route) => {
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON();
      decisions.push(body);
      teacher = { ...teacher, status: body.status };
      return route.fulfill({
        json: { data: { userId: userB, status: body.status }, error: null },
      });
    }
    return route.fulfill({
      json: {
        data: [current, teacher].map((user) => ({
          ...user,
          createdAt: "2026-10-09T00:00:00Z",
          reviewedAt: null,
        })),
        error: null,
      },
    });
  });
  await page.goto("/settings");
  await page
    .getByRole("button", { name: "ระงับการใช้งาน", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  const confirm = dialog.getByRole("button", {
    name: "ยืนยันระงับการใช้งาน",
    exact: true,
  });
  await expect(confirm).toBeDisabled();
  await dialog
    .getByRole("textbox", { name: /เหตุผล/ })
    .fill("ระงับบัญชีทดสอบชั่วคราว");
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  expect(decisions).toEqual([
    { userId: userB, status: "suspended", reason: "ระงับบัญชีทดสอบชั่วคราว" },
  ]);
  await page.getByRole("button", { name: "อนุมัติ", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("textbox", { name: /เหตุผล/ })
    .fill("อนุมัติครูทดสอบอีกครั้ง");
  await page
    .getByRole("button", { name: "ยืนยันอนุมัติการใช้งาน", exact: true })
    .click();
  await page.getByRole("button", { name: "เปิดดูงาน", exact: true }).click();
  await expect(page.locator(".inspection-banner")).toContainText(
    "อ่านอย่างเดียว",
  );
  await expect(page.locator(".inspection-banner")).toContainText(
    teacher.displayName,
  );
  await expect(page.locator(".inspection-banner")).toContainText(teacher.email);
  await expect(page.locator(".school-context")).toContainText(
    "โรงเรียนบัญชี ข",
  );
  await page.getByRole("link", { name: "การตั้งค่า", exact: true }).click();
  await expect(page.getByLabel("ชื่อโรงเรียน", { exact: true })).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "บันทึกการตั้งค่า", exact: true }),
  ).toBeDisabled();
  for (const [name, width, height] of [
    ["desktop", 1440, 1000],
    ["mobile", 390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    });
    await page.screenshot({
      path: `.impeccable/review/accounts-inspection-${name}.png`,
      fullPage: true,
    });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth + 1,
      ),
    ).toBe(false);
    expect(
      (
        await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
          .analyze()
      ).violations,
    ).toEqual([]);
  }
  await page
    .getByRole("button", { name: "กลับพื้นที่ของฉัน", exact: true })
    .click();
  await expect(page.locator(".inspection-banner")).toHaveCount(0);
  await expect(page.locator(".school-context")).toContainText(
    "โรงเรียนบัญชี ก",
  );
});
