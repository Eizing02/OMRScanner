import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import * as XLSX from "xlsx";
import { readFile } from "node:fs/promises";
import { rosterBrowserFixture } from "./roster-fixtures";
import { owner, teacherA } from "../score-integration-fixture";
import { seedReviewProgressClass } from "../student-roster-fixture";
import type { ReviewPage } from "@/types/roster";
test.use({ actionTimeout: 15000 });

test("opens the missing student at 26/27 and opens a pending paper beyond the loaded review page", async ({
  page,
}) => {
  const f = await rosterBrowserFixture(page, teacherA, false, true);
  try {
    const exam = await seedReviewProgressClass(f);
    const rosterLink = page.getByRole("link", {
      name: "ดูรายชื่อ ลำดับเลขคณิต สแกนแล้ว 26 จาก 27 คน",
    });
    const panel = page.getByRole("region", { name: "รายชื่อและสถานะการตรวจ" });
    const list = panel.getByRole("list", { name: "รายชื่อนักเรียน" });
    const rosterUrl = `/exams/${exam.examId}?view=roster`;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/dashboard");
    await expect(page.getByText("ไม่มีใบที่รอตรวจ")).toBeVisible();
    await rosterLink.click();
    await expect(page).toHaveURL(rosterUrl);
    await expect(panel.getByText("ยืนยันแล้ว 26 จาก 27 คน")).toBeVisible();
    await expect(panel.getByText("รอตรวจหรือยืนยัน 0 คน")).toBeVisible();
    await expect(list.getByRole("listitem")).toHaveCount(1);
    await expect(list.getByText("รหัส 00124")).toBeInViewport();
    await expect(
      list.getByText("ยังไม่พบผลสแกน", { exact: true }),
    ).toBeVisible();

    for (const [name, width, height] of [
      ["phone", 390, 844],
      ["ipad", 768, 1024],
      ["ipad-landscape", 1024, 768],
      ["desktop", 1440, 1000],
    ] as const) {
      await page.setViewportSize({ width, height });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth + 1,
        ),
      ).toBe(true);
      expect(
        (
          await new AxeBuilder({ page })
            .include("#review-progress")
            .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
            .analyze()
        ).violations,
      ).toEqual([]);
      await page.screenshot({
        path: `.impeccable/review/exam-review-progress-${name}.png`,
        fullPage: true,
      });
    }
    await panel
      .getByRole("button", { name: "ตรวจแล้ว 26", exact: true })
      .click();
    await expect(list.getByRole("listitem")).toHaveCount(26);
    await panel
      .getByRole("searchbox", { name: "ค้นหานักเรียนในชุดสอบ" })
      .fill("00123");
    await expect(list.getByRole("listitem")).toHaveCount(1);
    await expect(list.getByText("รหัส 00123")).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/exams");
    await expect(rosterLink).toBeInViewport();
    await rosterLink.click();
    await expect(page).toHaveURL(rosterUrl);
    await expect(list.getByText("รหัส 00124")).toBeInViewport();

    const pending = await f.exam(1, exam.examId, 1, {
      title: exam.config.title,
    });
    // Simulate a target outside the current queue page. The detail is still available.
    await page.route(
      (url) =>
        url.pathname === "/api/scan-records" &&
        url.searchParams.get("view") === "queue" &&
        url.searchParams.get("examId") === exam.examId,
      async (route) => {
        const query = Object.fromEntries(
          new URL(route.request().url()).searchParams,
        );
        const data = await f.rpc<ReviewPage>(
          teacherA,
          "get_workspace_read_model",
          { ...query, school_id: f.schoolA },
        );
        data.items = data.items.filter((item) => item.id !== pending.scanId);
        await route.fulfill({ json: { data, error: null } });
      },
    );
    await page.reload();
    await expect(
      list.getByText("รอตรวจหรือยืนยัน", { exact: true }),
    ).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 1000 });
    await list.getByRole("link", { name: /เปิดใบตรวจ/ }).click();
    await expect(page).toHaveURL(
      `/exams/${exam.examId}/review?item=${pending.scanId}`,
    );
    await expect(
      page.getByRole("combobox", { name: "เลือกกระดาษคำตอบ" }),
    ).toHaveValue(pending.scanId);
    await expect(page.locator(".answer-review-scroll tbody tr")).toHaveCount(
      20,
    );
  } finally {
    await f.db.close();
  }
});

test("owner can trash and restore a school with explicit name confirmation and scheduler readiness", async ({
  page,
}) => {
  const f = await rosterBrowserFixture(page, owner, true);
  try {
    const school = await f.rpc<{ id: string }>(
      owner,
      "manage_roster_directory",
      { action: "create", name: "โรงเรียนทดสอบกู้คืน", year: 2569, term: 1 },
    );
    await page.goto("/students");
    await page
      .getByRole("button", { name: "ทะเบียนโรงเรียน", exact: true })
      .click();
    await page
      .getByRole("button", { name: "ย้ายโรงเรียนเข้าถังขยะ", exact: true })
      .click();
    const confirm = page.getByRole("dialog", {
      name: "ย้ายโรงเรียนเข้าถังขยะ",
      exact: true,
    });
    const trash = confirm.getByRole("button", {
      name: "ย้ายเข้าถังขยะ",
      exact: true,
    });
    await expect(trash).toBeDisabled();
    await confirm
      .getByLabel("พิมพ์ชื่อโรงเรียนเพื่อยืนยัน")
      .fill("ผิดโรงเรียน");
    await expect(trash).toBeDisabled();
    await expect(
      page.locator('.dialog-overlay[data-layer="stacked"]'),
    ).toHaveCSS("z-index", "110");
    await expect(confirm).toHaveCSS("z-index", "111");
    for (const [name, width, height] of [
      ["desktop", 1440, 1000],
      ["phone", 390, 844],
      ["ipad", 768, 1024],
    ] as const) {
      await page.setViewportSize({ width, height });
      await expect(confirm).toBeVisible();
      expect(
        (
          await new AxeBuilder({ page })
            .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
            .analyze()
        ).violations,
      ).toEqual([]);
      await page.screenshot({
        path: `.impeccable/review/school-trash-confirm-${name}.png`,
        fullPage: true,
        style: "nextjs-portal { display: none; }",
      });
    }
    await confirm
      .getByLabel("พิมพ์ชื่อโรงเรียนเพื่อยืนยัน")
      .fill("โรงเรียนทดสอบกู้คืน");
    await trash.click();
    await expect(confirm).toBeHidden();
    await page.getByRole("button", { name: "ถังขยะ (1)", exact: true }).click();
    const bin = page.getByRole("dialog", {
      name: "ถังขยะทะเบียนโรงเรียน",
      exact: true,
    });
    await expect(bin).toContainText("โรงเรียนทดสอบกู้คืน");
    for (const [name, width, height] of [
      ["desktop", 1440, 1000],
      ["phone", 390, 844],
      ["ipad", 768, 1024],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.screenshot({
        path: `.impeccable/review/school-trash-list-${name}.png`,
        fullPage: true,
        style: "nextjs-portal { display: none; }",
      });
    }
    await bin.getByRole("button", { name: "กู้คืน", exact: true }).click();
    await expect(bin).toContainText("ไม่มีโรงเรียนในถังขยะ");
    await bin.getByRole("button", { name: "ปิดหน้าต่าง", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "ย้ายโรงเรียนเข้าถังขยะ", exact: true }),
    ).toBeVisible();
    expect(
      (
        await f.db.query(
          "select deleted_at from roster_directories where id=$1",
          [school.id],
        )
      ).rows[0],
    ).toEqual({ deleted_at: null });
    await f.db.exec("update cron.job set active=false");
    await page
      .getByRole("button", { name: "ย้ายโรงเรียนเข้าถังขยะ", exact: true })
      .click();
    await expect(confirm).toContainText("ยังไม่เปิดงานลบอัตโนมัติ");
    await confirm
      .getByLabel("พิมพ์ชื่อโรงเรียนเพื่อยืนยัน")
      .fill("โรงเรียนทดสอบกู้คืน");
    await expect(trash).toBeDisabled();
  } finally {
    await f.db.close();
  }
});

async function capture(page: Page, surface: string) {
  for (const [name, width, height] of [
    ["desktop", 1440, 1000],
    ["phone", 390, 844],
    ["ipad", 768, 1024],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(async () => {
      await document.fonts.ready;
      window.scrollTo(0, 0);
      document
        .querySelectorAll<HTMLElement>(".main-content, .table-scroll")
        .forEach((el) => el.scrollTo(0, 0));
      await new Promise<void>((r) =>
        requestAnimationFrame(() => requestAnimationFrame(() => r())),
      );
    });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
    ).toBeLessThanOrEqual(1);
    expect(
      (
        await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
          .analyze()
      ).violations,
    ).toEqual([]);
    await page.screenshot({
      path: `.impeccable/review/student-management-${surface}-${name}.png`,
      fullPage: true,
      style: "nextjs-portal { display: none; }",
    });
  }
}
function workbook(rows: string[][]) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    book,
    XLSX.utils.aoa_to_sheet([
      ["รหัสประจำตัว", "ชื่อ", "นามสกุล", "ระดับชั้น"],
      ...rows,
    ]),
    "รายชื่อนักเรียน",
  );
  return XLSX.write(book, { type: "buffer", bookType: "xlsx" });
}

test("stages edits across students with one write, shows proof marks and removes a scan without typing", async ({
  page,
}) => {
  const runtimeErrors: string[] = [];
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  const f = await rosterBrowserFixture(page, teacherA, false, true);
  try {
    const reviewed = await f.exam(0);
    const blank = await f.exam(1, reviewed.examId);
    const removed = await f.exam(0);
    await f.db.query(
      `update detected_answers
      set detection_status=case question_number when 2 then 'ambiguous' when 3 then 'multiple' else 'valid' end,
        detected_answer=case question_number when 1 then 'B' when 2 then 'A' else null end,
        fills=case question_number when 1 then '[0,90,0,0]' when 2 then '[40,0,0,0]' else '[80,0,70,0]' end::jsonb
      where scan_id=$1 and question_number between 1 and 3`,
      [reviewed.scanId],
    );
    await f.db.query("select private.recalculate_scan($1)", [reviewed.scanId]);
    await page.goto("/review");
    const select = page.getByRole("combobox", { name: "เลือกกระดาษคำตอบ" });
    const table = page.locator(".answer-review-scroll table");
    await select.selectOption(reviewed.scanId);
    await expect(table.locator("tbody tr")).toHaveCount(20);
    const proof = page.locator(".scan-proof svg");
    const keyRing = proof.locator(
      "[data-question='1'][data-option='0'] ellipse[data-mark=key]",
    );
    await expect(keyRing).toHaveCount(1);
    await expect(keyRing).toHaveCSS("fill", "none");
    await expect(
      proof.locator("[data-question='1'][data-option='1'] [data-mark=wrong]"),
    ).toHaveCount(1);
    await expect(
      proof.locator("[data-question='3'] [data-mark=check]"),
    ).toHaveCount(2);
    await expect(
      proof.locator("[data-question='2'] [data-mark=check]"),
    ).toHaveCount(1);
    await expect(
      proof.locator("[data-question='2'][data-option='0'] ellipse"),
    ).toHaveCount(1);
    await page.screenshot({
      path: ".impeccable/review/review-batch-connected.png",
      fullPage: true,
    });
    const originalView = await proof.getAttribute("viewBox");
    const ringCenter = await keyRing.getAttribute("cx");
    await page.getByRole("button", { name: "ดูภาพข้อ 2", exact: true }).click();
    await expect(proof).not.toHaveAttribute("viewBox", originalView!);
    await page.getByRole("button", { name: "ดูทั้งใบ", exact: true }).click();
    await expect(proof).toHaveAttribute("viewBox", originalView!);
    await expect(keyRing).toHaveAttribute("cx", ringCenter!);
    await page.getByRole("button", { name: "ซ่อนวงสี", exact: true }).click();
    await expect(proof.locator("[data-mark]")).toHaveCount(0);
    await page.getByRole("button", { name: "แสดงวงสี", exact: true }).click();
    const onlyReview = page.getByRole("button", {
      name: "เฉพาะที่ควรตรวจ",
      exact: true,
    });
    await onlyReview.click();
    const blankChoice = page.getByRole("button", {
      name: "ไม่ตอบ ข้อ 2",
      exact: true,
    });
    await blankChoice.click();
    await expect(blankChoice).toHaveAttribute("aria-pressed", "true");
    await onlyReview.click();
    for (const question of [1, 2])
      await page
        .getByRole("group", { name: "เลือกคำตอบข้อ " + question, exact: true })
        .getByRole("button", { name: "ก", exact: true })
        .click();
    const confirm = page.getByRole("checkbox", {
      name: "ยืนยันคะแนนเมื่อบันทึก",
    });
    await confirm.click();
    await expect(select).toHaveValue(removed.scanId);
    const queue = page.locator(".review-queue-list");
    await expect(
      queue.getByRole("heading", { name: "รอบันทึก 1 ใบ" }),
    ).toBeVisible();
    await expect(queue.getByRole("button").last()).toHaveAttribute(
      "data-queued",
      "true",
    );
    await expect(queue.getByRole("button").last()).toContainText("รอบันทึก");
    // The second sheet must preserve the first draft even with a different filter.
    await page
      .getByRole("textbox", { name: "ค้นหารายการตรวจสอบ" })
      .fill("00124");
    await select.selectOption(blank.scanId);
    await page.locator(".review-blank-menu > summary").click();
    await page
      .getByRole("button", { name: "ทั้งใบไม่ตอบ", exact: true })
      .click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "ตั้งเป็นไม่ตอบ", exact: true })
      .click();
    await expect(page.locator(".review-save-summary")).toContainText(
      "รอบันทึก 2 ใบ · 22 ข้อ · ยืนยัน 1 ใบ",
    );
    expect(f.requests.filter(({ method }) => method === "PATCH")).toHaveLength(
      0,
    );
    await page
      .getByRole("button", { name: "บันทึกการแก้ไข", exact: true })
      .click();
    await expect(page.locator(".review-save-summary")).toContainText(
      "บันทึกแล้ว 2 ใบ · ยืนยันคะแนน 1 ใบ",
    );
    expect(
      f.requests
        .filter(({ method }) => method === "PATCH")
        .map(({ action }) => action),
    ).toEqual(["save_reviews"]);
    const grades = (
      await f.db.query<{ scan_id: string; status: string; score: number }>(
        "select scan_id,status,score::integer from exam_results where scan_id=any($1::uuid[])",
        [[reviewed.scanId, blank.scanId]],
      )
    ).rows;
    expect(
      grades.find((grade) => grade.scan_id === reviewed.scanId),
    ).toMatchObject({ status: "confirmed", score: 19 });
    expect(
      grades.find((grade) => grade.scan_id === blank.scanId),
    ).toMatchObject({ status: "pending_review", score: 0 });

    await page.getByRole("textbox", { name: "ค้นหารายการตรวจสอบ" }).fill("");
    await select.selectOption(removed.scanId);
    const remove = page.getByRole("button", { name: "ลบรูป", exact: true });
    await remove.click();
    const dialog = page.getByRole("dialog", { name: "ลบรูปออกจากคิวตรวจ" });
    await expect(dialog.getByRole("textbox")).toHaveCount(0);
    await dialog.getByRole("button", { name: "ยกเลิก", exact: true }).click();
    await expect(remove).toBeFocused();
    expect(f.requests.filter(({ action }) => action === "reject")).toHaveLength(
      0,
    );
    await remove.click();
    await dialog
      .getByRole("button", { name: "ยืนยันลบรูป", exact: true })
      .click();
    await expect(dialog).toBeHidden();
    expect(f.requests.filter(({ action }) => action === "reject")).toHaveLength(
      1,
    );
    expect(
      (
        await f.db.query(
          "select reason from audit_logs where action='reject_scan' and resource_id=$1",
          [removed.scanId],
        )
      ).rows[0],
    ).toEqual({ reason: "ครูยืนยันนำภาพออกจากคิวตรวจ" });
    expect(runtimeErrors).toEqual([]);
  } finally {
    await f.db.close();
  }
});

test("previews retained scan images, honors a hold and keeps the confirmed score", async ({
  page,
}) => {
  const f = await rosterBrowserFixture(page, teacherA, false, true);
  try {
    const { scanId } = await f.exam(0);
    await f.confirm(scanId);
    await f.db.query(
      "update scan_records set confirmed_at=now()-interval '31 days' where id=$1",
      [scanId],
    );
    await page.goto("/settings");
    const trigger = page.getByRole("button", { name: "ตรวจรายการล้างภาพ" });
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "ล้างภาพสแกน" });
    const remove = dialog.getByRole("button", { name: "ยืนยันล้างภาพ" });
    await expect(remove).toBeDisabled();
    await expect(
      dialog.getByText(/พ้นระยะเก็บภาพ · 1 ไฟล์ · 150 KB/),
    ).toBeVisible();
    expect(f.requests.filter(({ method }) => method === "DELETE")).toHaveLength(
      0,
    );

    for (const viewport of [
      { width: 390, height: 844 },
      { width: 768, height: 1024 },
    ]) {
      await page.setViewportSize(viewport);
      const box = await dialog.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
      expect(
        (
          await new AxeBuilder({ page })
            .include(".dialog-content")
            .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
            .analyze()
        ).violations,
      ).toEqual([]);
    }
    await dialog.getByRole("button", { name: "เก็บภาพชุดนี้" }).click();
    await expect(dialog.getByText("ไม่มีภาพที่ล้างได้ตอนนี้")).toBeVisible();
    await dialog.getByText("ชุดสอบที่เก็บภาพต่อ (1)").click();
    await dialog.getByRole("button", { name: "ใช้ระยะเก็บปกติ" }).click();
    await dialog.getByRole("checkbox", { name: /พ้นระยะเก็บภาพ/ }).check();
    await expect(dialog.getByText("เลือก 1 ไฟล์ · 150 KB")).toBeVisible();
    await remove.click();
    await expect(dialog.getByText("ไม่มีภาพที่ล้างได้ตอนนี้")).toBeVisible();
    expect(
      f.requests.filter(({ action }) => action === "cleanup_images"),
    ).toHaveLength(1);
    await dialog.getByRole("button", { name: "ปิด", exact: true }).click();
    await expect(trigger).toBeFocused();
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`/review?item=${scanId}`);
    await page
      .getByRole("combobox", { name: "สถานะผลสแกน" })
      .selectOption("verified");
    await expect(
      page.getByText("พ้นระยะเก็บภาพ", { exact: true }),
    ).toBeVisible();
    const result = await f.db.query(
      "select status,score::integer from exam_results where scan_id=$1",
      [scanId],
    );
    expect(result.rows[0]).toMatchObject({ status: "confirmed", score: 20 });
  } finally {
    await f.db.close();
  }
});

test("batch confirmation previews current-page readiness and confirms selected scores through PostgreSQL", async ({
  page,
}) => {
  const f = await rosterBrowserFixture(page);
  try {
    for (const file of [
      "202610280017_print_v5.sql",
      "202610280018_batch_confirmation.sql",
    ])
      await f.db.exec(await readFile(`supabase/migrations/${file}`, "utf8"));
    const ready = await f.exam(0),
      unclear = await f.exam(1);
    await f.db.query(
      "update detected_answers set detection_status='ambiguous' where scan_id=$1 and question_number=1",
      [unclear.scanId],
    );
    await f.db.query("select private.recalculate_scan($1)", [unclear.scanId]);
    await page.goto("/review");
    await page
      .getByRole("button", { name: "ยืนยันหลายรายการ", exact: true })
      .click();
    const dialog = page.getByRole("dialog", { name: "ยืนยันคะแนนที่เลือก" });
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "ยืนยัน 1 รายการ", exact: true }),
    ).toBeEnabled();
    await expect(
      dialog.getByRole("checkbox", { name: /ยืนยัน 00124/ }),
    ).toBeDisabled();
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
      expect(
        (
          await new AxeBuilder({ page })
            .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
            .analyze()
        ).violations,
      ).toEqual([]);
      await page.screenshot({
        path: `.impeccable/review/batch-confirm-${name}.png`,
        fullPage: true,
      });
    }
    await dialog
      .getByRole("button", { name: "ยืนยัน 1 รายการ", exact: true })
      .click();
    await expect(dialog).toBeHidden();
    const states = (
      await f.db.query<{ id: string; scan_status: string }>(
        "select id,scan_status from scan_records where id=any($1::uuid[])",
        [[ready.scanId, unclear.scanId]],
      )
    ).rows;
    expect(states.find((r) => r.id === ready.scanId)?.scan_status).toBe(
      "confirmed",
    );
    expect(states.find((r) => r.id === unclear.scanId)?.scan_status).toBe(
      "pending_review",
    );
  } finally {
    await f.db.close();
  }
});

test("manual edits, exact-code file updates and removal preserve confirmed history and scoped reads", async ({
  page,
}) => {
  const f = await rosterBrowserFixture(page);
  try {
    const old = await f.exam();
    await f.confirm(old.scanId);
    await page.goto("/students");
    await expect(
      page.getByRole("button", { name: "แก้ไข 00123", exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "เพิ่มนักเรียน", exact: true })
      .click();
    const form = page.getByRole("dialog", {
      name: "เพิ่มนักเรียน",
      exact: true,
    });
    await form.getByLabel("รหัสประจำตัว", { exact: true }).fill("02000");
    await form.getByLabel("คำนำหน้า").selectOption("เด็กชาย");
    await form.getByLabel("ชื่อ", { exact: true }).fill("สมชาย");
    await form.getByLabel("นามสกุล", { exact: true }).fill("ใจดี");
    await expect(page.getByRole("dialog")).toHaveAccessibleName(
      "เพิ่มนักเรียน",
    );
    await form
      .getByRole("combobox", { name: "ชั้น / ห้อง", exact: true })
      .selectOption("ม.1/1");
    await form
      .getByRole("button", { name: "บันทึกข้อมูล", exact: true })
      .click();
    await expect(form).toBeHidden();
    await expect(
      page.getByRole("button", { name: "แก้ไข 02000", exact: true }),
    ).toBeVisible();
    const id = (
      await f.db.query<{ id: string }>(
        "select id from public.students where school_id=$1 and student_code='02000'",
        [f.schoolA],
      )
    ).rows[0].id;
    await page
      .getByRole("button", { name: "แก้ไข 02000", exact: true })
      .click();
    await page
      .getByRole("dialog")
      .getByLabel("นามสกุล", { exact: true })
      .fill("ใจดีใหม่");
    await page
      .getByRole("button", { name: "บันทึกข้อมูล", exact: true })
      .click();
    await expect(page.getByText("ใจดีใหม่", { exact: true })).toBeVisible();
    await page.goto("/students/import");
    await page
      .getByLabel("เลือกไฟล์รายชื่อนักเรียน", { exact: true })
      .setInputFiles({
        name: "เลื่อนชั้นสังเคราะห์.xlsx",
        mimeType:
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        buffer: workbook([
          ["02000", "นายสมชาย", "ใจดีใหม่", "ม.4"],
          ["00123", "นายนักเรียน", "จำลอง", "ม.4"],
          ["03000", "นางสาวนักเรียนใหม่", "ตัวอย่าง", "ม.4"],
        ]),
      });
    await page
      .getByRole("button", { name: "ตรวจ 3 รายชื่อ", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "ยืนยันบันทึก 3 รายชื่อ", exact: true }),
    ).toBeEnabled();
    await page.locator(".roster-diff").first().locator("summary").click();
    await capture(page, "import-diff");
    await page
      .getByRole("button", { name: "ยืนยันบันทึก 3 รายชื่อ", exact: true })
      .click();
    await expect(page).toHaveURL(/\/students$/);
    await expect(page.getByText("นายสมชาย", { exact: true })).toBeVisible();
    expect(
      (
        await f.db.query<{ id: string }>(
          "select id from public.students where school_id=$1 and student_code='02000'",
          [f.schoolA],
        )
      ).rows[0].id,
    ).toBe(id);
    await page.goto(`/exams/${old.examId}/results`);
    await expect(
      page.locator("tbody").getByText("เด็กชายนักเรียน จำลอง", { exact: true }),
    ).toBeVisible();
    await expect(
      page.locator("tbody").getByText("ม.1/1", { exact: true }),
    ).toBeVisible();
    await page.goto("/students");
    await page
      .getByRole("button", { name: "นำออก 02000", exact: true })
      .click();
    await page
      .getByRole("button", { name: "ยืนยันนำออก", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "แก้ไข 02000", exact: true }),
    ).toBeHidden();
    await page
      .getByRole("combobox", { name: "รายชื่อ", exact: true })
      .selectOption("inactive");
    await page
      .getByRole("button", { name: "คืนรายชื่อ 02000", exact: true })
      .click();
    await page
      .getByRole("button", { name: "ยืนยันคืนรายชื่อ", exact: true })
      .click();
    expect(
      (
        await f.db.query<{ score: string; status: string }>(
          "select score,status from public.exam_results where scan_id=$1",
          [old.scanId],
        )
      ).rows[0],
    ).toEqual({ score: "20", status: "confirmed" });
    expect(
      f.requests.filter(
        (r) =>
          r.method === "GET" &&
          ["/api/students", "/api/scan-records", "/api/omr-layouts"].includes(
            r.path,
          ) &&
          !r.view &&
          r.path !== "/api/omr-layouts",
      ),
    ).toEqual([]);
  } finally {
    await f.db.close();
  }
});

test("school grants, class subscriptions, automatic promotion and local exclusions are explicit", async ({
  page,
}) => {
  const f = await rosterBrowserFixture(page, owner);
  try {
    const ownerSchool = (
      await f.rpc<{ schoolId: string }>(owner, "get_access_context")
    ).schoolId;
    await f.rpc(owner, "import_students", {
      school_id: ownerSchool,
      filename: "ทะเบียนสังเคราะห์.csv",
      students: [
        {
          student_code: "02000",
          prefix: "เด็กชาย",
          first_name: "สมชาย",
          last_name: "ตัวอย่าง",
          classroom_name: "ม.3/1",
          number: null,
        },
      ],
    });
    await page.goto("/students");
    await page
      .getByRole("button", { name: "ทะเบียนโรงเรียน", exact: true })
      .click();
    await page
      .getByRole("button", { name: "สร้างทะเบียนโรงเรียน", exact: true })
      .click();
    await page
      .getByLabel("ชื่อโรงเรียน", { exact: true })
      .fill("โรงเรียนทะเบียนสังเคราะห์");
    await page
      .getByRole("button", { name: "สร้างทะเบียน", exact: true })
      .click();
    await page
      .getByRole("button", { name: "จัดการทะเบียน", exact: true })
      .click();
    await page
      .getByRole("button", { name: "ใช้รายชื่อในพื้นที่ของฉัน", exact: true })
      .click();
    await page
      .getByRole("button", { name: "ยืนยันนำเข้าทะเบียนกลาง", exact: true })
      .click();
    await page.getByRole("button", { name: "สิทธิ์ครู", exact: true }).click();
    await page
      .getByRole("combobox", { name: "ครูที่ได้รับอนุมัติ", exact: true })
      .selectOption(teacherA);
    await page
      .getByRole("button", { name: "ให้สิทธิ์ทะเบียนโรงเรียนนี้", exact: true })
      .click();
    await expect(
      page.getByText("teacher-a@example.test", { exact: false }).last(),
    ).toBeVisible();
    f.setActor(teacherA);
    await page.reload();
    await page
      .getByRole("button", { name: "ทะเบียนโรงเรียน", exact: true })
      .click();
    await page.getByLabel("ม.3/1", { exact: false }).check();
    await capture(page, "directory");
    await page
      .getByRole("button", { name: "ตรวจรายชื่อที่จะดึง", exact: true })
      .click();
    await page
      .getByRole("button", { name: "ยืนยันติดตามห้อง", exact: true })
      .click();
    await page
      .getByRole("dialog", { name: "ทะเบียนโรงเรียน", exact: true })
      .getByRole("button", { name: "ปิด", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "แก้ไข 02000", exact: true }),
    ).toBeVisible();
    const directory = (
      await f.db.query<{ id: string }>(
        "select id from public.roster_directories",
      )
    ).rows[0].id;
    const plan = await f.rpc<{ planId: string }>(
      owner,
      "preview_directory_import",
      {
        school_id: ownerSchool,
        directoryId: directory,
        filename: "รุ่นใหม่.csv",
        students: [
          {
            student_code: "02000",
            prefix: "นาย",
            first_name: "สมชาย",
            last_name: "ตัวอย่าง",
            classroom_name: "ม.4/1",
            number: null,
          },
          {
            student_code: "02002",
            prefix: "เด็กชาย",
            first_name: "รุ่นใหม่",
            last_name: "ตัวอย่าง",
            classroom_name: "ม.3/1",
            number: null,
          },
        ],
      },
    );
    await f.rpc(owner, "apply_directory_import", {
      school_id: ownerSchool,
      planId: plan.planId,
      consent: true,
    });
    await page.reload();
    await expect(
      page.getByRole("button", { name: "แก้ไข 02000", exact: true }),
    ).toBeHidden();
    await expect(
      page.getByRole("button", { name: "แก้ไข 02002", exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "นำออก 02002", exact: true })
      .click();
    await page
      .getByRole("button", { name: "ยืนยันนำออก", exact: true })
      .click();
    await page.reload();
    await expect(
      page.getByRole("button", { name: "แก้ไข 02002", exact: true }),
    ).toBeHidden();
    await expect(
      page.getByRole("button", { name: "แก้ไข 00123", exact: true }),
    ).toBeVisible();
  } finally {
    await f.db.close();
  }
});

test("server pagination, all-matching selection and Excel downloads cover more than the visible page", async ({
  page,
}) => {
  const f = await rosterBrowserFixture(page);
  try {
    await f.rpc(teacherA, "import_students", {
      school_id: f.schoolA,
      filename: "หลายหน้า.csv",
      students: Array.from({ length: 70 }, (_, i) => ({
        student_code: String(4000 + i).padStart(5, "0"),
        prefix: "เด็กหญิง",
        first_name: `นักเรียน${i}`,
        last_name: "นามสกุลตัวอย่างสำหรับตรวจความกว้าง",
        classroom_name: "ม.1/1",
        number: null,
      })),
    });
    await page.goto("/students");
    await expect(
      page.getByRole("button", { name: "แก้ไข 04000", exact: true }),
    ).toBeVisible();
    await capture(page, "list");
    await page.getByText("ดาวน์โหลด", { exact: true }).click();
    const download = page.waitForEvent("download");
    await page
      .getByRole("button", { name: "รายชื่อตามตัวกรอง · Excel", exact: true })
      .click();
    const stream = await (await download).createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
    const book = XLSX.read(Buffer.concat(chunks), { type: "buffer" });
    expect(
      XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]]),
    ).toHaveLength(72);
    await page.getByLabel("เลือกทั้งหน้านี้", { exact: true }).check();
    await page
      .getByRole("button", {
        name: "เลือกทั้งหมด 72 คนตามตัวกรอง",
        exact: true,
      })
      .click();
    await page.getByLabel("เลือก 04000", { exact: true }).uncheck();
    await page
      .getByRole("button", { name: "นำออกที่เลือก", exact: true })
      .click();
    await expect(
      page
        .getByRole("dialog", { name: "นำออกจากรายชื่อ", exact: true })
        .getByText("นำออก 71 คน", { exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "ยืนยันนำออก", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "แก้ไข 04000", exact: true }),
    ).toBeVisible();
    expect(
      await f.rpc(teacherA, "get_student_roster", { school_id: f.schoolA }),
    ).toMatchObject({ total: 1, activeCount: 1 });
    await page
      .getByRole("button", { name: "เพิ่มนักเรียน", exact: true })
      .click();
    await capture(page, "form");
  } finally {
    await f.db.close();
  }
});
