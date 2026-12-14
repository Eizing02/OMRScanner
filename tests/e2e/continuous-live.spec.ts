import { gradeExam } from "../../lib/grading/grade-exam";
import { resolveGeometry } from "../../lib/omr/generate-template";
import { test, expect } from "@playwright/test";
import { captureFixture } from "../capture-fixture";
import { rosterBrowserFixture } from "./roster-fixtures";
import { teacherA } from "../score-integration-fixture";
import { readOpticalMarks } from "../../lib/omr/detect-bubbles";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import sharp from "sharp";
const dir = "reports/scansob-continuous-20261214/";
test("continuous live camera", async ({ page }) => {
  mkdirSync(dir, { recursive: true });
  const run = process.env.SCAN_RUN || "after";
  if (!/^[a-z-]+$/.test(run)) throw Error("Invalid run name");
  await page.route("**/*", (r) =>
    new URL(r.request().url()).hostname === "localhost"
      ? r.continue()
      : r.abort(),
  );
  const f = await rosterBrowserFixture(page, teacherA, false, true);
  const photos: string[] = [];
  const jobs: {
    code: string | null;
    id: string;
    hash: string;
    answers: string[];
  }[] = [];
  const sheet = await captureFixture({ printStyle: "school-grid" }, "02301");
  const template = sheet.template;
  for (const code of ["02301", "02302", "02303", "02304", "02305"]) {
    const { image } = await captureFixture(template.layout_json, code);
    photos.push(
      (await sharp(image).jpeg({ quality: 95 }).toBuffer()).toString("base64"),
    );
  }
  photos.push(
    (await sharp(sheet.image).blur(6).jpeg().toBuffer()).toString("base64"),
  );
  const special = await captureFixture(template.layout_json, "02306");
  const g = resolveGeometry(template.layout_json);
  const dots = template.omr_json.centersMm.answers;
  const circles = dots
    .filter(
      (b) =>
        (b.question === 1 && b.option === 0) ||
        (b.question === 2 && b.option === 1),
    )
    .map((b) =>
      b.question === 1
        ? `<circle cx="${b.x}" cy="${b.y}" r="1.55" fill="white"/><circle cx="${b.x}" cy="${b.y}" r=".88" fill="#888"/>`
        : `<circle cx="${b.x}" cy="${b.y}" r="1.65" fill="black"/>`,
    )
    .join("");
  photos.push(
    (
      await sharp(special.image)
        .composite([
          {
            input: Buffer.from(
              `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1273" viewBox="0 0 ${g.sheetWidth} ${g.sheetHeight}">${circles}</svg>`,
            ),
          },
        ])
        .jpeg({ quality: 95 })
        .toBuffer()
    ).toString("base64"),
  );
  // Keep QR and corner marks sharp. Only the answer field is out of focus.
  const top = Math.floor(
    ((Math.min(...dots.map((b) => b.y)) - 7) * 1273) / g.sheetHeight,
  );
  const patch = { left: 42, top, width: 816, height: 1273 - top - 46 };
  const soft = await sharp(sheet.image).extract(patch).blur(7).png().toBuffer();
  photos.push(
    (
      await sharp(sheet.image)
        .composite([{ input: soft, left: patch.left, top }])
        .jpeg({ quality: 95 })
        .toBuffer()
    ).toString("base64"),
  );
  let fail = false;
  await page.route("**/api/scan-records*", async (r) => {
    const req = r.request();
    if (new URL(req.url()).searchParams.get("token") === template.set_token)
      return r.fulfill({ json: { data: template } });
    if (req.method() !== "POST") return r.fallback();
    const data = await new Response(new Uint8Array(req.postDataBuffer()!), {
      headers: { "content-type": req.headers()["content-type"] },
    }).formData();
    const id = JSON.parse(String(data.get("metadata"))).requestId;
    const bytes = Buffer.from(
      await (data.get("processed") as Blob).arrayBuffer(),
    );
    const { data: pixels, info } = await sharp(bytes)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const read = readOpticalMarks(
      {
        width: info.width,
        height: info.height,
        data: new Uint8ClampedArray(pixels),
      },
      template,
    );
    const code = read.studentCode;
    jobs.push({
      code,
      id,
      hash: createHash("sha256").update(bytes).digest("hex"),
      answers: read.answers.map((a) =>
        a.state === "valid" ? String(a.choice) : a.state,
      ),
    });
    if (fail) {
      fail = false;
      return r.abort("internetdisconnected");
    }
    await new Promise((resolve) =>
      setTimeout(resolve, jobs.length === 1 ? 6000 : 350),
    );
    await r.fulfill({
      json: {
        data: [
          {
            id,
            name: "จำลอง " + code,
            studentCode: code,
            score: gradeExam(
              {
                ...template.layout_json,
                examType: "เก็บคะแนน",
                passingPercent: 50,
                answerKey: Array.from({ length: 20 }, (_, i) => ({
                  question: i + 1,
                  correct: "A" as const,
                  points: 1,
                })),
              },
              read.answers,
            ).score,
            maxScore: 20,
          },
        ],
      },
    });
  });
  await page.addInitScript(() => {
    const w = window as unknown as {
      times: [string, number][];
      mark: (n: string) => void;
      show: (i: number) => void;
      imgs: HTMLImageElement[];
      current: number;
    };
    w.times = [];
    w.mark = (n: string) => w.times.push([n, performance.now()]);
    const original = crypto.randomUUID.bind(crypto);
    crypto.randomUUID = () => {
      const id = original();
      w.mark("uuid:" + id);
      return id as `${string}-${string}-${string}-${string}-${string}`;
    };
    const toBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (cb, type, q) {
      w.mark("encode");
      return toBlob.call(
        this,
        (b) => {
          w.mark("encoded");
          cb(b);
        },
        type,
        q,
      );
    };
    const fetch0 = window.fetch;
    window.fetch = async (...args) => {
      if (
        String(args[0]).includes("scan-records") &&
        args[1]?.method === "POST"
      )
        w.mark("post");
      return fetch0(...args);
    };
    let last = "",
      hint = "";
    new MutationObserver(() => {
      const h = document.querySelector(".camera-status")?.textContent || "";
      if (h !== hint) {
        hint = h;
        w.mark("hint:" + h);
      }
      const t = document.querySelector(".scan-receipts")?.textContent;
      if (t && t !== last) {
        last = t;
        w.mark("receipt:" + t);
      }
    }).observe(document, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    const c = document.createElement("canvas");
    c.width = 900;
    c.height = 1273;
    const ctx = c.getContext("2d")!;
    w.show = (i: number) => {
      w.mark("show:" + i);
      ctx.fillStyle = "#888";
      ctx.fillRect(0, 0, 900, 1273);
      if (i >= 0) ctx.drawImage(w.imgs[i], 0, 0);
      w.current = i;
    };
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      value: async () => {
        w.show(-1);
        setInterval(() => {
          ctx.fillStyle = "#777";
          ctx.fillRect(0, 0, 1, 1);
        }, 32);
        return c.captureStream(30);
      },
    });
  });
  const show = (i: number) =>
    page.evaluate(
      (i) => (window as unknown as { show: (i: number) => void }).show(i),
      i,
    );
  const count = () =>
    page.evaluate(
      () =>
        (window as unknown as { times: [string, number][] }).times.filter(
          ([n]) => n === "encode",
        ).length,
    );
  const wait = async (n: number) =>
    expect.poll(count, { timeout: 5500 }).toBeGreaterThanOrEqual(n * 2);
  const remove = async () => {
    await show(-1);
    await expect(page.locator(".camera-status")).not.toContainText(
      "รับภาพแล้ว",
      { timeout: 3500 },
    );
    await page.waitForTimeout(500);
  };
  const shot = async (width: number) => {
    await page.setViewportSize({ width, height: width < 500 ? 844 : 1000 });
    await page.waitForTimeout(150);
    await page.screenshot({
      path: dir + run + "-" + width + ".png",
      style: "nextjs-portal{display:none}",
    });
    expect(
      await page.evaluate(() => {
        const nav = document
          .querySelector(".mobile-bottom-nav")
          ?.getBoundingClientRect();
        const doc = document.documentElement;
        return (
          doc.scrollWidth <= doc.clientWidth &&
          [
            ...document.querySelectorAll(
              ".scan-context-bar select,.shutter,.camera-status,.scan-batch-status summary,.camera-next-paper",
            ),
          ].every((el) => {
            const b = el.getBoundingClientRect();
            return (
              b.width > 0 &&
              b.left >= 0 &&
              b.right <= doc.clientWidth + 0.5 &&
              b.top >= 0 &&
              b.bottom <= (nav?.height ? nav.top : innerHeight) + 1
            );
          })
        );
      }),
    ).toBe(true);
  };
  try {
    await page.goto("/scan");
    await page.evaluate(async (p) => {
      (window as unknown as { imgs: HTMLImageElement[] }).imgs =
        await Promise.all(
          p.map(async (b) => {
            const img = new Image();
            img.src = "data:image/jpeg;base64," + b;
            await img.decode();
            return img;
          }),
        );
    }, photos);
    await page.getByRole("button", { name: "เปิดกล้อง", exact: true }).click();
    await expect(page.locator("video")).toBeVisible();
    await shot(390);
    await page.screenshot({
      path: dir + run + "-idle.png",
      style: "nextjs-portal{display:none}",
    });
    if (run.includes("busy"))
      await page.evaluate(() =>
        setInterval(() => {
          const end = performance.now() + 14;
          while (performance.now() < end) {
            /* Simulated main-thread contention. */
          }
        }, 75),
      );
    if (!run.startsWith("before")) {
      await page.getByLabel("รูปแบบกระดาษ").selectOption("a4");
      await expect(page.getByLabel("รูปแบบกระดาษ")).toHaveValue("a4");
      await page.getByLabel("รูปแบบกระดาษ").selectOption("single");
    }
    await show(0);
    await wait(1);
    expect(
      await page.evaluate(
        () =>
          !window.dispatchEvent(
            new Event("beforeunload", { cancelable: true }),
          ),
      ),
    ).toBe(true);
    await page.waitForTimeout(620);
    expect(await count()).toBe(2);
    if (run.includes("rapid")) {
      await show(-1);
      await page.waitForTimeout(305);
      await show(1);
      await page.waitForTimeout(1400);
      console.log("rapid accepted", await count());
      if (run.startsWith("before")) return;
      await wait(2);
    } else {
      await remove();
      await show(1);
      await wait(2);
    }
    await expect(page.locator(".scan-receipts")).toHaveCount(0);
    await remove();
    await show(2);
    await wait(3);
    await page.screenshot({
      path: dir + run + "-full.png",
      style: "nextjs-portal{display:none}",
    });
    await remove();
    await show(3);
    await page.waitForTimeout(420);
    expect(await count()).toBe(6);
    await wait(4);
    await expect(page.locator(".scan-receipts")).toContainText("02304", {
      timeout: 9000,
    });
    await remove();
    await show(5);
    await page.waitForTimeout(1300);
    expect(await count()).toBe(8);
    await expect(page.locator(".camera-status")).not.toContainText(
      "รับภาพแล้ว",
    );
    await show(-1);
    await page.waitForTimeout(650);
    fail = true;
    await show(4);
    await wait(5);
    await expect(page.locator(".scan-batch-status")).toContainText(
      "ต้องส่งซ้ำ 1",
    );
    await page.screenshot({
      path: dir + run + "-retry.png",
      style: "nextjs-portal{display:none}",
    });
    await page.getByText("ลองส่งอีกครั้ง", { exact: true }).click();
    await expect(page.locator(".scan-receipts")).toContainText("02305");
    expect(jobs[4]).toEqual(jobs[5]);
    expect(jobs.map((j) => j.code)).toEqual([
      "02301",
      "02302",
      "02303",
      "02304",
      "02305",
      "02305",
    ]);
    expect(
      jobs.every((j) => j.answers.join("") === "A".repeat(20)),
    ).toBeTruthy();
    for (const size of [320, 390, 768, 1440]) await shot(size);
    if (!run.startsWith("before")) {
      const summary = page.locator(".scan-batch-status summary");
      await summary.focus();
      await page.keyboard.press("Enter");
      await expect(page.locator(".scan-batch-status li")).toHaveCount(5);
      await page.keyboard.press("Enter");
      await expect(page.locator(".camera-status")).toHaveAttribute(
        "role",
        "status",
      );
      await remove();
      await page.getByLabel("วิธีถ่าย").selectOption("press");
      await show(6);
      await page.evaluate(() => {
        Object.defineProperty(window, "ImageCapture", {
          configurable: true,
          value: class {
            async takePhoto() {
              const imgs = (window as unknown as { imgs: HTMLImageElement[] })
                .imgs;
              return (await fetch(imgs[7].src)).blob();
            }
          },
        });
      });
      const shutter = page.getByRole("button", { name: "ถ่ายภาพกระดาษ" });
      await shutter.focus();
      await page.keyboard.press("Enter");
      await expect(page.locator(".camera-status")).toContainText(
        "ภาพคำตอบยังไม่ชัด",
        { timeout: 3500 },
      );
      await page.screenshot({
        path: dir + run + "-blur.png",
        style: "nextjs-portal{display:none}",
      });
      await expect(page.locator(".camera-status")).not.toContainText(
        "รับภาพแล้ว",
      );
      expect(jobs.length).toBe(6);
      await page.evaluate(() =>
        Object.defineProperty(window, "ImageCapture", { value: undefined }),
      );
      await shutter.click();
      await expect(page.locator(".scan-receipts")).toContainText("02306", {
        timeout: 6000,
      });
      await expect(page.locator(".scan-receipts")).toContainText("18 / 20");
      expect(jobs[6].answers.slice(0, 2)).toEqual(["ambiguous", "multiple"]);
      expect(jobs[6].answers.slice(2).join("")).toEqual("A".repeat(18));
      expect(
        await page
          .locator("video")
          .evaluate(
            (v) => ((v as HTMLVideoElement).srcObject as MediaStream).active,
          ),
      ).toBe(true);
    }
  } finally {
    const times = await page.evaluate(
      () => (window as unknown as { times: [string, number][] }).times,
    );
    console.log(
      JSON.stringify(times).slice(-950),
      (await page.locator("body").innerText()).slice(-280),
    );
    writeFileSync(
      dir + run + ".json",
      JSON.stringify({ times, jobs }, null, 2),
    );
    await f.db.close();
  }
});
