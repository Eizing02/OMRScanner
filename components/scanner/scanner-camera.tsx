"use client";
/* eslint-disable @next/next/no-img-element -- Locally captured images. */
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import Link from "next/link";
import {
  Camera,
  ImagePlus,
  ScanLine,
  X,
  RotateCcw,
  Check,
  ArrowRight,
  ScanQrCode,
} from "lucide-react";
import { useWorkspace } from "@/components/layout/workspace-provider";
import { createDocumentDetector } from "@/lib/omr/document-edge-detector";
import {
  defaultQuad,
  validQuad,
  QuadTracker,
  type Point,
  type Quad,
} from "@/lib/omr/camera-geometry";
import { detectBrowserSetQr } from "@/lib/omr/scan-qr";
import {
  detectLiveFiducialsFast,
  initCvEngine,
  orientAndReadCanvasQrFast,
  readPageQrsFast,
  releaseCvBuffers,
  warpAndOrientCanvasFromFiducialsFast,
  warpCanvasFromFiducialsFast,
} from "@/lib/omr/cv-engine";
import { isPortraitA4Template } from "@/lib/omr/school-grid";
import { warpCanvas } from "@/lib/omr/perspective-canvas";
import { compressScanBlob, retainCaptureBlob } from "@/lib/omr/compress-image";
import { startCameraLoop } from "@/lib/omr/camera-loop";
import {
  captureCameraFrame,
  captureCameraStill,
} from "@/lib/omr/camera-capture";
import { scannerPhase } from "@/lib/omr/scanner-state";
import { templateOverlay } from "@/lib/omr/template-overlay";
import {
  PaperRearm,
  SCAN_QUEUE_LIMIT,
  scanUploadForm,
  type QueuedScan,
} from "@/lib/omr/scan-batch";
import {
  captureGeometry,
  assessCanvasPaperQuality,
  advanceCaptureStability,
  alignCanvasMarkers,
  fiducialTargetZones,
  extrapolateSheetQuadFromFiducials,
  fiducialSourceResolutionError,
} from "@/lib/omr/capture-quality";
import { Notice, Badge, PageHeading, Modal } from "@/components/ui/primitives";
import type { LockedScanTemplate, ScanReceipt } from "@/types/scan";
type Detector = Awaited<ReturnType<typeof createDocumentDetector>>;
function useCanvasUrl(canvas: HTMLCanvasElement | null) {
  const [preview, setPreview] = useState<{
    canvas: HTMLCanvasElement;
    url: string;
  }>();
  useEffect(() => {
    let active = true,
      owned: string | undefined;
    if (canvas)
      canvas.toBlob(
        (blob) => {
          if (!active || !blob) return;
          owned = URL.createObjectURL(blob);
          setPreview({ canvas, url: owned });
        },
        "image/jpeg",
        0.85,
      );
    return () => {
      active = false;
      if (owned) URL.revokeObjectURL(owned);
    };
  }, [canvas]);
  return preview?.canvas === canvas ? preview.url : undefined;
}
function ProcessingTime() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const started = performance.now();
    const timer = setInterval(
      () => setSeconds((performance.now() - started) / 1000),
      500,
    );
    return () => clearInterval(timer);
  }, []);
  // Isolated from the camera render loop; timer's implicit live region is off.
  return (
    <span role="timer" aria-label="เวลาประมวลผล">
      {seconds.toFixed(1)} วิ
    </span>
  );
}
export function Scanner({ examId }: { examId?: string }) {
  const {
    mode,
    notify,
    request,
    readOnly,
    refreshReviews,
    isCurrentWorkspace,
  } = useWorkspace();
  const [live, setLive] = useState(false),
    [busy, setBusy] = useState(false),
    [source, setSource] = useState<HTMLCanvasElement | null>(null);
  const [crop, setCrop] = useState<HTMLCanvasElement | null>(null),
    [error, setError] = useState("");
  const [template, setTemplate] = useState<LockedScanTemplate | null>(null),
    [qrBusy, setQrBusy] = useState(false);
  const [quad, setQuad] = useState<Quad>(defaultQuad),
    [single, setSingle] = useState(true),
    [auto, setAuto] = useState(true);
  const [captureHint, setCaptureHint] = useState(
      "วางจุดดำทั้ง 4 มุมให้อยู่ในกรอบมุมจอ",
    ),
    [progress, setProgress] = useState(0),
    [fromCamera, setFromCamera] = useState(false);
  const [status, setStatus] = useState<"searching" | "unstable" | "ready">(
    "searching",
  );
  const [liveLocks, setLiveLocks] = useState<
    [boolean, boolean, boolean, boolean]
  >([false, false, false, false]);
  const [liveCorners, setLiveCorners] = useState<
    [Point | null, Point | null, Point | null, Point | null]
  >([null, null, null, null]);
  const [dimensions, setDimensions] = useState({ width: 640, height: 900 }),
    [plane, setPlane] = useState({ width: 280, height: 394 });
  const [receipt, setReceipt] = useState<ScanReceipt[]>([]),
    [duplicate, setDuplicate] = useState(false),
    [reason, setReason] = useState("");
  const [continuous, setContinuous] = useState(true);
  const continuousRef = useRef(true);
  const queue = useRef<QueuedScan<LockedScanTemplate>[]>([]);
  const [queueView, setQueueView] = useState<
    Pick<QueuedScan<LockedScanTemplate>, "id" | "state" | "message">[]
  >([]);
  const [savedReceipts, setSavedReceipts] = useState<ScanReceipt[]>([]);
  const [savedCount, setSavedCount] = useState(0);
  const [waitingForNextPaper, setWaitingForNextPaper] = useState(false);
  const queueSending = useRef(false);
  const queueController = useRef<AbortController | null>(null);
  const paperRearm = useRef(new PaperRearm());
  const video = useRef<HTMLVideoElement>(null),
    viewport = useRef<HTMLDivElement>(null),
    stream = useRef<MediaStream | null>(null);
  const detector = useRef<Detector | null>(null),
    loadingDetector = useRef<Promise<Detector> | null>(null),
    cancelLoop = useRef<(() => void) | null>(null),
    stable = useRef(0);
  const detectorGeneration = useRef(0);
  const quadRef = useRef(quad),
    autoRef = useRef(auto),
    templateRef = useRef(template),
    reading = useRef<number | null>(null),
    qrTicket = useRef(0),
    epoch = useRef(0),
    mounted = useRef(true);
  const fired = useRef(false),
    qualityAttempts = useRef(0),
    triedStillForPaper = useRef(false),
    nextQualityCheck = useRef(0);
  const [capturing, setCapturing] = useState(false);
  const [engineName, setEngineName] = useState<Detector["engine"] | "loading">(
    "loading",
  );
  const manualCorners = useRef(false);
  const manualPaper = useRef(false);
  const uploadedFiducials = useRef<Quad | null>(null);
  const quadTracker = useRef(new QuadTracker());
  const submitController = useRef<AbortController | null>(null);
  const qrFrame = useRef<HTMLCanvasElement | null>(null);
  const fiducialFrame = useRef<HTMLCanvasElement | null>(null);
  const templateCache = useRef(new Map<string, LockedScanTemplate>());
  const audioRef = useRef<AudioContext | null>(null);
  const singleRef = useRef(single);
  const scanRequest = useRef<{
    id: string;
    processed: Blob;
  } | null>(null);
  function paintQueue() {
    if (mounted.current)
      setQueueView(
        queue.current.map(({ id, state, message }) => ({ id, state, message })),
      );
  }
  async function drainQueue() {
    if (queueSending.current || !mounted.current || !isCurrentWorkspace())
      return;
    queueSending.current = true;
    try {
      while (queue.current.length && mounted.current && isCurrentWorkspace()) {
        const job = queue.current[0];
        if (job.state !== "waiting" || !job.files) break;
        job.state = "sending";
        paintQueue();
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), 45000);
        queueController.current = controller;
        try {
          const response = await request(
            "/api/scan-records",
            {
              method: "POST",
              signal: controller.signal,
              body: scanUploadForm({
                id: job.id,
                processed: job.files.processed,
                paper: job.paper,
                examId: job.template.exam_id,
              }),
            },
            true,
          );
          const body = await response.json();
          if (!mounted.current || !isCurrentWorkspace()) return;
          if (!response.ok)
            throw new Error(
              body.error?.messageTh ?? "ส่งภาพไม่สำเร็จ กดลองใหม่",
            );
          const receipts = body.data as ScanReceipt[];
          queue.current.shift();
          setSavedCount((v) => v + receipts.length);
          setReceipt(receipts);
          setSavedReceipts((old) => [...receipts, ...old]);
          paintQueue();
        } catch (error) {
          if (!mounted.current || !isCurrentWorkspace()) return;
          job.state = "failed";
          job.message = controller.signal.aborted
            ? "ส่งภาพนานเกินไป ภาพยังอยู่ในคิว"
            : error instanceof TypeError
              ? "ส่งภาพไม่ได้ ตรวจอินเทอร์เน็ตแล้วลองอีกครั้ง"
              : error instanceof Error
                ? error.message
                : "ส่งภาพไม่สำเร็จ";
          paintQueue();
          break;
        } finally {
          clearTimeout(timeout);
          queueController.current = null;
        }
      }
      if (mounted.current && isCurrentWorkspace() && !queue.current.length)
        void refreshReviews().catch(() => undefined);
    } finally {
      queueSending.current = false;
    }
  }
  function schedulePreparation(job: QueuedScan<LockedScanTemplate>) {
    job.state = "preparing";
    job.message = undefined;
    paintQueue();
    // Let the live camera resume sampling before either JPEG encode.
    window.setTimeout(async () => {
      const frames = job.frames;
      if (!frames || !mounted.current || !isCurrentWorkspace()) return;
      const [processed, original] = await Promise.allSettled([
        compressScanBlob(frames.processed, 1800),
        frames.original instanceof Blob
          ? frames.original
          : retainCaptureBlob(frames.original),
      ]);
      if (
        !mounted.current ||
        !isCurrentWorkspace() ||
        !queue.current.includes(job)
      )
        return;
      if (processed.status === "fulfilled" && original.status === "fulfilled") {
        job.files = { processed: processed.value, original: original.value };
        frames.processed.width = frames.processed.height = 0;
        if (frames.original instanceof HTMLCanvasElement)
          frames.original.width = frames.original.height = 0;
        job.frames = undefined;
        job.state = "waiting";
        paintQueue();
        void drainQueue();
      } else {
        job.state = "failed";
        job.message = "เตรียมไฟล์ภาพไม่สำเร็จ ลองอีกครั้งหรือเปิดตรวจภาพ";
        paintQueue();
      }
    }, 0);
  }
  function enqueueCapture(
    original: HTMLCanvasElement,
    processed: HTMLCanvasElement,
    locked: LockedScanTemplate,
    singlePaper: boolean,
    originalBlob?: Blob,
  ) {
    if (
      !mounted.current ||
      !isCurrentWorkspace() ||
      queue.current.length >= SCAN_QUEUE_LIMIT ||
      queue.current.some((job) => job.state === "failed")
    )
      return false;
    const job: QueuedScan<LockedScanTemplate> = {
      id: crypto.randomUUID(),
      frames: { original: originalBlob ?? original, processed },
      template: locked,
      paper: singlePaper ? "single" : "a4",
      state: "preparing",
    };
    queue.current.push(job);
    if (originalBlob) original.width = original.height = 0;
    paperRearm.current.captured();
    // Commit the acceptance message before JPEG work and optional audio start.
    flushSync(() => {
      setCapturing(false);
      setWaitingForNextPaper(true);
      quadTracker.current.reset();
      setLiveLocks([false, false, false, false]);
      setLiveCorners([null, null, null, null]);
      stable.current = 0;
      setProgress(0);
      setStatus("ready");
      setCaptureHint("รับภาพแล้ว เปลี่ยนใบได้");
      schedulePreparation(job);
    });
    // Initializing audio can block the first status paint on a cold camera.
    const capturedEpoch = epoch.current;
    requestAnimationFrame(() =>
      window.setTimeout(() => {
        if (
          mounted.current &&
          epoch.current === capturedEpoch &&
          !document.hidden
        )
          playCaptureFeedback();
      }, 0),
    );
    return true;
  }
  function readyForNextPaper() {
    if (
      !paperRearm.current.blocked ||
      fired.current ||
      queue.current.length >= SCAN_QUEUE_LIMIT ||
      queue.current.some((job) => job.state === "failed")
    )
      return;
    paperRearm.current.reset();
    qualityAttempts.current = 0;
    triedStillForPaper.current = false;
    nextQualityCheck.current = 0;
    setWaitingForNextPaper(false);
    setStatus("searching");
    setCaptureHint("วางใบถัดไปให้จุดดำเข้ากรอบ");
  }
  async function inspectQueued() {
    const job = queue.current[0];
    if (!job || job.state !== "failed") return;
    stop();
    const current = epoch.current;
    const decode = async (blob: Blob) => {
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
      bitmap.close();
      return canvas;
    };
    try {
      const files = job.files;
      const retained = files?.original ?? job.frames?.original;
      const original =
        retained instanceof Blob ? await decode(retained) : retained;
      const processed = files
        ? await decode(files.processed)
        : job.frames?.processed;
      if (!original || !processed) throw new Error("SCAN_FRAMES_MISSING");
      if (
        !mounted.current ||
        current !== epoch.current ||
        !isCurrentWorkspace() ||
        queue.current[0] !== job ||
        job.state !== "failed"
      )
        return;
      setContinuous(false);
      continuousRef.current = false;
      setSource(original);
      setCrop(processed);
      setTemplate(job.template);
      templateRef.current = job.template;
      setSingle(job.paper === "single");
      singleRef.current = job.paper === "single";
      setDimensions({ width: processed.width, height: processed.height });
      scanRequest.current = files
        ? { id: job.id, processed: files.processed }
        : null;
      setReceipt([]);
      setError(job.message ?? "");
      setFromCamera(true);
      queue.current.shift();
      paintQueue();
    } catch {
      setError("เปิดภาพไม่สำเร็จ ภาพยังอยู่ในคิว กดลองใหม่");
    }
  }
  function releaseDetector() {
    detectorGeneration.current++;
    detector.current?.dispose();
    detector.current = null;
    loadingDetector.current = null;
    releaseCvBuffers();
    if (qrFrame.current) qrFrame.current.width = qrFrame.current.height = 0;
    if (fiducialFrame.current)
      fiducialFrame.current.width = fiducialFrame.current.height = 0;
  }
  function playCaptureFeedback() {
    try {
      navigator.vibrate?.(35);
    } catch {
      /* Optional haptic confirmation. */
    }
    try {
      const AudioCtor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtor) return;
      const ctx = (audioRef.current ??= new AudioCtor());
      if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(880, now);
      osc.frequency.setValueAtTime(1320, now + 0.045);
      gain.gain.setValueAtTime(0.06, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.11);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.115);
    } catch {
      /* Optional audio chime. */
    }
  }
  useEffect(() => {
    if (!live) quadRef.current = quad;
    autoRef.current = auto;
    templateRef.current = template;
    singleRef.current = single;
  }, [quad, auto, template, single, live]);
  function stop() {
    epoch.current++;
    fired.current = false;
    setCapturing(false);
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
    cancelLoop.current?.();
    cancelLoop.current = null;
    setLive(false);
  }
  useEffect(() => {
    mounted.current = true;
    const hide = () => {
      if (document.hidden) {
        epoch.current++;
        fired.current = false;
        setCapturing(false);
        stream.current?.getTracks().forEach((t) => t.stop());
        stream.current = null;
        cancelLoop.current?.();
        cancelLoop.current = null;
        setLive(false);
        releaseDetector();
      }
    };
    document.addEventListener("visibilitychange", hide);
    const guard = (event: BeforeUnloadEvent) => {
      if (queue.current.length || scanRequest.current) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", guard);
    const guardLink = (event: MouseEvent) => {
      const anchor =
        event.target instanceof Element
          ? event.target.closest("a[href]")
          : null;
      if (
        (queue.current.length || scanRequest.current) &&
        anchor instanceof HTMLAnchorElement &&
        anchor.origin === location.origin &&
        anchor.pathname !== location.pathname
      ) {
        event.preventDefault();
        event.stopPropagation();
        notify("ยังมีภาพรอส่ง กรุณารอหรือจัดการรายการในคิวก่อนเปลี่ยนหน้า");
      }
    };
    document.addEventListener("click", guardLink, true);
    return () => {
      mounted.current = false;
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("beforeunload", guard);
      document.removeEventListener("click", guardLink, true);
      stream.current?.getTracks().forEach((t) => t.stop());
      // Session token is intentionally read at cleanup; it is not a DOM ref.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      epoch.current++;
      cancelLoop.current?.();
      releaseDetector();
      submitController.current?.abort();
      queueController.current?.abort();
      for (const job of queue.current) {
        if (!job.frames) continue;
        if (job.frames.original instanceof HTMLCanvasElement)
          job.frames.original.width = job.frames.original.height = 0;
        job.frames.processed.width = job.frames.processed.height = 0;
      }
      queue.current = [];
      // eslint-disable-next-line react-hooks/exhaustive-deps
      templateCache.current.clear();
      void audioRef.current?.close().catch(() => undefined);
      audioRef.current = null;
    };
  }, [notify]);
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      const scale = Math.min(
        width / dimensions.width,
        height / dimensions.height,
      );
      setPlane({
        width: dimensions.width * scale,
        height: dimensions.height * scale,
      });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [dimensions]);
  function ensureDetector() {
    if (loadingDetector.current) return loadingDetector.current;
    const generation = detectorGeneration.current;
    const pending = createDocumentDetector()
      .then((d) => {
        if (
          !mounted.current ||
          generation !== detectorGeneration.current ||
          document.hidden
        ) {
          d.dispose();
          throw new Error("SCANNER_CLOSED");
        }
        detector.current = d;
        setEngineName(d.engine);
        return d;
      })
      .catch((error) => {
        if (loadingDetector.current === pending) loadingDetector.current = null;
        throw error;
      });
    loadingDetector.current = pending;
    return pending;
  }
  async function lookupTemplate(
    token: string,
    currentEpoch: number,
  ): Promise<LockedScanTemplate> {
    const cached = templateCache.current.get(token);
    if (cached) {
      if (examId && cached.exam_id !== examId)
        throw new Error("QR ไม่ตรงกับชุดสอบที่เปิด กรุณาเปลี่ยนกระดาษ");
      if (mounted.current && currentEpoch === epoch.current) {
        setTemplate(cached);
        templateRef.current = cached;
        setError("");
      }
      return cached;
    }
    if (mode !== "connected")
      throw new Error("การตรวจจริงต้องเข้าสู่พื้นที่ที่เชื่อมต่อฐานข้อมูลก่อน");
    const response = await request(
        `/api/scan-records?token=${encodeURIComponent(token)}`,
      ),
      body = await response.json();
    if (!response.ok)
      throw new Error(body.error?.messageTh ?? "อ่านทะเบียน QR ไม่สำเร็จ");
    const locked = body.data as LockedScanTemplate;
    if (examId && locked.exam_id !== examId)
      throw new Error("QR ไม่ตรงกับชุดสอบที่เปิด กรุณาเปลี่ยนกระดาษ");
    templateCache.current.set(token, locked);
    if (mounted.current && currentEpoch === epoch.current) {
      setTemplate(locked);
      templateRef.current = locked;
      setError("");
    }
    return locked;
  }
  async function resolveQr(
    canvas: HTMLCanvasElement,
    force = false,
    candidateQuad?: Quad | null,
  ) {
    if (reading.current !== null && !force) return;
    const ticket = ++qrTicket.current;
    reading.current = ticket;
    const current = epoch.current;
    setQrBusy(true);
    try {
      const frame = (qrFrame.current ??= document.createElement("canvas"));
      const { token, twoUp } = await detectBrowserSetQr(
        canvas,
        candidateQuad,
        singleRef.current,
        frame,
        readPageQrsFast,
      );
      if (!token) {
        if (force)
          setError(
            "ยังอ่าน QR ไม่ได้ เลือกภาพที่เห็น QR ชัดทั้งรูป แล้วอ่านอีกครั้ง",
          );
        return;
      }
      if (templateRef.current?.set_token === token) return;
      const locked = await lookupTemplate(token, current);
      if (
        current !== epoch.current ||
        reading.current !== ticket ||
        !mounted.current
      )
        return;
      if (locked.layout_json.paperMode === "full") {
        const portrait = isPortraitA4Template(locked.layout_json);
        setSingle(portrait);
        singleRef.current = portrait;
        stable.current = 0;
      } else if (twoUp && !manualPaper.current && singleRef.current) {
        setSingle(false);
        singleRef.current = false;
        stable.current = 0;
      }
    } catch (e) {
      if (
        current === epoch.current &&
        reading.current === ticket &&
        mounted.current
      )
        setError(e instanceof Error ? e.message : "อ่าน QR ไม่สำเร็จ");
    } finally {
      if (reading.current === ticket) {
        reading.current = null;
        if (mounted.current) setQrBusy(false);
      }
    }
  }
  function sampleFiducialRaster(canvas: HTMLCanvasElement) {
    const probe = (fiducialFrame.current ??= document.createElement("canvas"));
    const scale = Math.min(1, 1440 / Math.max(canvas.width, canvas.height));
    probe.width = Math.max(1, Math.round(canvas.width * scale));
    probe.height = Math.max(1, Math.round(canvas.height * scale));
    const ctx = probe.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(canvas, 0, 0, probe.width, probe.height);
    return ctx.getImageData(0, 0, probe.width, probe.height);
  }
  async function accept(
    canvas: HTMLCanvasElement,
    automaticCrop?: HTMLCanvasElement,
    locked?: LockedScanTemplate,
  ) {
    stop();
    epoch.current++;
    quadTracker.current.reset();
    setLiveLocks([false, false, false, false]);
    setLiveCorners([null, null, null, null]);
    setTemplate(locked ?? null);
    templateRef.current = locked ?? null;
    setCrop(automaticCrop ?? null);
    setReceipt([]);
    setError("");
    scanRequest.current = null;
    setSource(canvas);
    setDimensions({
      width: (automaticCrop ?? canvas).width,
      height: (automaticCrop ?? canvas).height,
    });
    setQuad(defaultQuad);
    quadRef.current = defaultQuad;
    manualCorners.current = false;
    uploadedFiducials.current = null;
    // QR is read immediately, before any corner-confirmation step.
    if (automaticCrop && locked) return;

    // Check 4-corner fiducials on uploaded photos/screenshots (including full-bleed crops).
    void initCvEngine();
    let detectedOuter: Quad | null = null;
    try {
      const raster = sampleFiducialRaster(canvas);
      if (raster) {
        let fid = detectLiveFiducialsFast(raster, singleRef.current);
        let singleDetected = singleRef.current;
        if (!fid.quad && !manualPaper.current) {
          const alt = detectLiveFiducialsFast(raster, !singleRef.current);
          if (alt.quad) {
            fid = alt;
            singleDetected = !singleRef.current;
            setSingle(singleDetected);
            singleRef.current = singleDetected;
          }
        }
        if (fid.quad) {
          uploadedFiducials.current = fid.quad;
          const sw = singleDetected ? 148.5 : 297;
          detectedOuter = extrapolateSheetQuadFromFiducials(fid.quad, sw, 210);
          if (detectedOuter) {
            setQuad(detectedOuter);
            quadRef.current = detectedOuter;
          }
        }
      }
    } catch {
      /* Fall back to standard QR + edge detector. */
    }

    await resolveQr(canvas, true, detectedOuter);
    const current = epoch.current;
    // Loading the optional edge detector never disables manual controls.
    void ensureDetector()
      .then(async (d) => {
        if (!mounted.current || current !== epoch.current) return;
        setEngineName(d.engine);
        if (uploadedFiducials.current) return;
        const found = await d.detect(canvas);
        if (!mounted.current || current !== epoch.current) return;
        // An optional engine can finish after the teacher starts adjusting.
        // Never replace a manual correction with a late automatic result.
        if (found.quad && !manualCorners.current) {
          setQuad(found.quad);
          quadRef.current = found.quad;
          if (!templateRef.current) void resolveQr(canvas, false, found.quad);
        }
      })
      .catch(() => undefined);
  }
  async function retryFiducialStill(
    template: LockedScanTemplate,
    paper: { width: number; height: number; single: boolean },
    cameraEpoch: number,
  ) {
    const still = await captureCameraStill(stream.current?.getVideoTracks()[0]);
    if (!still) return null;
    let crop: HTMLCanvasElement | undefined;
    let accepted = false;
    try {
      if (!mounted.current || cameraEpoch !== epoch.current) return null;
      const { canvas } = still;
      const raster = sampleFiducialRaster(canvas);
      const markers = raster
        ? detectLiveFiducialsFast(raster, paper.single).quad
        : null;
      // A phone can crop or rotate its still differently from its video.
      if (
        !markers ||
        fiducialSourceResolutionError(
          markers,
          canvas.width,
          canvas.height,
          paper.width,
          paper.height,
        )
      )
        return null;
      ({ canvas: crop } = warpAndOrientCanvasFromFiducialsFast(
        canvas,
        markers,
        paper.width,
        paper.height,
        paper.single,
      ));
      if (assessCanvasPaperQuality(crop, template, paper.single)) return null;
      accepted = true;
      return { ...still, crop };
    } catch {
      // Keep the video quality hint when a still is unavailable or unsuitable.
      return null;
    } finally {
      if (!accepted) {
        still.canvas.width = still.canvas.height = 0;
        if (crop) crop.width = crop.height = 0;
      }
    }
  }
  async function instantFiducialCapture(
    v: HTMLVideoElement,
    markerQuad: Quad | null,
    cameraEpoch: number,
    manual = false,
  ) {
    if (
      fired.current ||
      !mounted.current ||
      cameraEpoch !== epoch.current ||
      (!manual &&
        (Date.now() < nextQualityCheck.current ||
          (continuousRef.current && qualityAttempts.current >= 3)))
    )
      return;
    if (
      continuousRef.current &&
      (paperRearm.current.blocked ||
        queue.current.length >= SCAN_QUEUE_LIMIT ||
        queue.current.some((j) => j.state === "failed"))
    )
      return;
    if (continuousRef.current && !manual) qualityAttempts.current++;
    fired.current = true;
    setCapturing(true);
    let videoCanvas = document.createElement("canvas");
    let nativeBlob: Blob | undefined;
    let processed: HTMLCanvasElement | null = null;
    let still: Awaited<ReturnType<typeof retryFiducialStill>> = null;
    let committed = false;
    try {
      if (manual) {
        const frame = await captureCameraFrame(
          v,
          stream.current?.getVideoTracks()[0],
        );
        videoCanvas = frame.canvas;
        nativeBlob = frame.originalBlob;
        if (!mounted.current || cameraEpoch !== epoch.current) return;
      } else {
        videoCanvas.width = v.videoWidth;
        videoCanvas.height = v.videoHeight;
        const fctx = videoCanvas.getContext("2d");
        if (!fctx) throw new Error("อ่านภาพจากกล้องไม่ได้");
        fctx.drawImage(v, 0, 0);
      }
      // Lock and grade the same frozen frame, including a native photo with a different crop.
      if (continuousRef.current) {
        const raster = sampleFiducialRaster(videoCanvas);
        markerQuad = raster
          ? detectLiveFiducialsFast(raster, singleRef.current).quad
          : null;
      }
      if (!markerQuad) throw new Error("จัดจุดดำให้ครบ 4 มุม แล้วถ่ายใหม่");

      // Step 1 & 2: Flatten from 4 corner fiducials and read/orient QR (auto-rotates 180° if upside down).
      let singleMode = singleRef.current;
      const initW = singleMode
        ? templateRef.current &&
          isPortraitA4Template(templateRef.current.layout_json)
          ? 210
          : 148.5
        : 297;
      const initH = singleMode && initW === 210 ? 297 : 210;
      const firstPass = warpAndOrientCanvasFromFiducialsFast(
        videoCanvas,
        markerQuad,
        initW,
        initH,
        singleMode,
      );
      processed = firstPass.canvas;
      const qrRead = {
        token: firstPass.token,
        rotated180: firstPass.rotated180,
        twoUp: firstPass.twoUp,
      };
      if (!qrRead.token) {
        nextQualityCheck.current = Date.now() + 140;
        setStatus("unstable");
        setCaptureHint("อ่าน QR ไม่ได้ ขยับเลี่ยงแสงสะท้อน");
        return;
      }

      setQrBusy(true);
      let locked: LockedScanTemplate;
      try {
        locked = await lookupTemplate(qrRead.token, cameraEpoch);
      } finally {
        if (mounted.current) setQrBusy(false);
      }
      if (!mounted.current || cameraEpoch !== epoch.current) return;

      if (locked.layout_json.paperMode === "full") {
        const portrait = isPortraitA4Template(locked.layout_json);
        singleMode = portrait;
        if (singleRef.current !== portrait) {
          setSingle(portrait);
          singleRef.current = portrait;
        }
      } else if (qrRead.twoUp && !manualPaper.current && singleMode) {
        singleMode = false;
        setSingle(false);
        singleRef.current = false;
      }

      const targetW = singleMode
        ? isPortraitA4Template(locked.layout_json)
          ? 210
          : 148.5
        : 297;
      const targetH = singleMode && targetW === 210 ? 297 : 210;
      if (targetW !== initW || targetH !== initH) {
        processed.width = processed.height = 0;
        ({ canvas: processed } = warpAndOrientCanvasFromFiducialsFast(
          videoCanvas,
          markerQuad,
          targetW,
          targetH,
          singleMode,
        ));
      }

      // Rectification enlarges pixels. Measure detail in the native image first.
      const quality =
        fiducialSourceResolutionError(
          markerQuad,
          videoCanvas.width,
          videoCanvas.height,
          targetW,
          targetH,
        ) ?? assessCanvasPaperQuality(processed, locked, singleMode);
      if (quality && !manual && !triedStillForPaper.current) {
        triedStillForPaper.current = true;
        still = await retryFiducialStill(
          locked,
          { width: targetW, height: targetH, single: singleMode },
          cameraEpoch,
        );
      }
      if (
        !mounted.current ||
        cameraEpoch !== epoch.current ||
        (!manual && !autoRef.current)
      )
        return;
      if (quality && !still) {
        nextQualityCheck.current = Date.now() + 140;
        setStatus("unstable");
        setCaptureHint(quality);
        return;
      }

      setFromCamera(true);
      const sourceFrame = still?.canvas ?? videoCanvas;
      const rectified = still?.crop ?? processed;
      if (continuousRef.current) {
        committed = enqueueCapture(
          sourceFrame,
          rectified,
          locked,
          singleMode,
          still?.originalBlob ?? nativeBlob,
        );
      } else {
        committed = true;
        playCaptureFeedback();
        await accept(sourceFrame, rectified, locked);
      }
    } catch (e) {
      if (!mounted.current || cameraEpoch !== epoch.current) return;
      nextQualityCheck.current = Date.now() + 450;
      setStatus("unstable");
      const msg =
        e instanceof Error
          ? e.message
          : "ภาพยังไม่ชัด ขยับกล้องเล็กน้อยหรือใช้ปุ่มถ่ายได้";
      setCaptureHint(msg);
      if (msg.includes("ชุดสอบที่เปิด") || msg.includes("ฐานข้อมูล"))
        setError(msg);
    } finally {
      if (
        !committed &&
        cameraEpoch === epoch.current &&
        mounted.current &&
        continuousRef.current &&
        (manual || qualityAttempts.current >= 3)
      ) {
        setStatus("unstable");
        setCaptureHint((previous) =>
          previous.includes("ถ่ายใหม่") ? previous : previous + " · กดถ่ายใหม่",
        );
        nextQualityCheck.current = Date.now() + 1800;
      }
      if (!committed || still) {
        videoCanvas.width = videoCanvas.height = 0;
        if (processed) processed.width = processed.height = 0;
      }
      if (!committed && still) {
        still.canvas.width = still.canvas.height = 0;
        still.crop.width = still.crop.height = 0;
      }
      if (cameraEpoch === epoch.current || committed) {
        fired.current = false;
        if (mounted.current) setCapturing(false);
      }
    }
  }
  async function capture(automatic = false) {
    const v = video.current;
    if (!v?.videoWidth || fired.current) return;
    if (!automatic && continuousRef.current)
      return instantFiducialCapture(v, null, epoch.current, true);
    if (
      automatic &&
      continuousRef.current &&
      (paperRearm.current.blocked ||
        queue.current.length >= SCAN_QUEUE_LIMIT ||
        queue.current.some((j) => j.state === "failed"))
    )
      return;
    if (
      automatic &&
      (!detector.current ||
        !templateRef.current ||
        Date.now() < nextQualityCheck.current)
    )
      return;
    const current = epoch.current;
    fired.current = true;
    setCapturing(true);
    let canvas: HTMLCanvasElement | undefined;
    let processed: HTMLCanvasElement | undefined;
    let committed = false;
    let photo: boolean;
    let originalBlob: Blob | undefined;
    const rectifyAndVerify = async (
      sourceFrame: HTMLCanvasElement,
      corners: Quad,
      locked: LockedScanTemplate,
      singlePaper: boolean,
    ) => {
      const geometry = captureGeometry(
        corners,
        sourceFrame.width,
        sourceFrame.height,
        singlePaper,
        isPortraitA4Template(locked.layout_json),
      );
      if (geometry) throw new Error(geometry);
      const warped = await detector.current!.warp(
        sourceFrame,
        corners,
        singlePaper,
      );
      alignCanvasMarkers(warped, locked, singlePaper);
      const quality = assessCanvasPaperQuality(warped, locked, singlePaper);
      if (quality) {
        warped.width = warped.height = 0;
        throw new Error(quality);
      }
      return warped;
    };
    try {
      ({ canvas, photo, originalBlob } = await captureCameraFrame(
        v,
        stream.current?.getVideoTracks()[0],
      ));
      if (!mounted.current || current !== epoch.current) return;
      if (automatic) {
        const locked = templateRef.current!;
        if (photo) {
          try {
            const detected = await detector.current!.detect(canvas);
            if (!detected.quad)
              throw new Error("ภาพนิ่งจับขอบไม่ได้ ใช้ปุ่มถ่ายภาพหรือถ่ายใหม่");
            // Photo FOV/crop can differ from preview; never scale preview blindly.
            processed = await rectifyAndVerify(
              canvas,
              detected.quad,
              locked,
              singleRef.current,
            );
          } catch (stillError) {
            if (!v.videoWidth || !v.videoHeight || !validQuad(quadRef.current))
              throw stillError;
            const fallback = document.createElement("canvas");
            fallback.width = v.videoWidth;
            fallback.height = v.videoHeight;
            const fctx = fallback.getContext("2d");
            if (!fctx) throw stillError;
            fctx.drawImage(v, 0, 0);
            try {
              processed = await rectifyAndVerify(
                fallback,
                quadRef.current,
                locked,
                singleRef.current,
              );
              canvas.width = canvas.height = 0;
              canvas = fallback;
              originalBlob = undefined;
            } catch {
              fallback.width = fallback.height = 0;
              throw stillError;
            }
          }
        } else {
          processed = await rectifyAndVerify(
            canvas,
            quadRef.current,
            locked,
            singleRef.current,
          );
        }
        if (!mounted.current || current !== epoch.current) return;
        setEngineName(detector.current!.engine);
        setStatus("ready");
        setFromCamera(true);
        if (continuousRef.current)
          committed = enqueueCapture(
            canvas,
            processed,
            locked,
            singleRef.current,
            originalBlob,
          );
        else {
          committed = true;
          playCaptureFeedback();
          await accept(canvas, processed, locked);
        }
      } else {
        setFromCamera(true);
        committed = true;
        await accept(canvas);
      }
    } catch (e) {
      if (!mounted.current || current !== epoch.current) return;
      stable.current = 0;
      setProgress(0);
      setStatus("unstable");
      nextQualityCheck.current = Date.now() + 650;
      setCaptureHint(
        e instanceof Error
          ? e.message
          : "ภาพยังไม่ชัด ใช้ปุ่มถ่ายหรือถ่ายใหม่ได้",
      );
      if (!automatic)
        setError(e instanceof Error ? e.message : "ถ่ายภาพไม่ได้ กรุณาลองใหม่");
    } finally {
      if (!committed) {
        if (canvas) canvas.width = canvas.height = 0;
        if (processed) processed.width = processed.height = 0;
      }
      if (current === epoch.current) {
        fired.current = false;
        if (mounted.current) setCapturing(false);
      }
    }
  }
  async function start() {
    setBusy(true);
    setError("");
    stop();
    epoch.current++;
    const cameraEpoch = epoch.current;
    try {
      const preference = localStorage.getItem("sas-camera-auto");
      if (preference !== null) {
        setAuto(preference !== "false");
        autoRef.current = preference !== "false";
      }
    } catch {
      /* Private browsing may disable storage. */
    }
    setTemplate(null);
    templateRef.current = null;
    setSource(null);
    setCrop(null);
    setReceipt([]);
    scanRequest.current = null;
    fired.current = false;
    qualityAttempts.current = 0;
    triedStillForPaper.current = false;
    nextQualityCheck.current = 0;
    setProgress(0);
    setStatus("searching");
    setLiveLocks([false, false, false, false]);
    setLiveCorners([null, null, null, null]);
    setCaptureHint("วางจุดดำทั้ง 4 มุมให้อยู่ในกรอบมุมจอ");
    setWaitingForNextPaper(continuousRef.current && paperRearm.current.blocked);
    quadTracker.current.reset();
    setFromCamera(true);
    setDuplicate(false);
    setReason("");
    try {
      if (!navigator.mediaDevices?.getUserMedia)
        throw new Error(
          "เปิดกล้องไม่ได้ ใช้ปุ่มเลือกภาพ หรือเปิดเว็บผ่าน HTTPS",
        );
      const media = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      });
      if (
        !mounted.current ||
        cameraEpoch !== epoch.current ||
        document.hidden
      ) {
        media.getTracks().forEach((t) => t.stop());
        return;
      }
      const videoTrack = media.getVideoTracks()[0];
      try {
        const capabilities = videoTrack?.getCapabilities?.() as
          { focusMode?: string[] } | undefined;
        if (capabilities?.focusMode?.includes("continuous")) {
          void videoTrack
            .applyConstraints({
              advanced: [
                { focusMode: "continuous" } as MediaTrackConstraintSet,
              ],
            })
            .catch(() => undefined);
        }
      } catch {
        /* Optional continuous focus hint. */
      }
      stream.current = media;
      videoTrack?.addEventListener(
        "ended",
        () => {
          if (stream.current !== media || cameraEpoch !== epoch.current) return;
          stop();
          setError("กล้องหยุดทำงาน กดเปิดกล้องเพื่อสแกนต่อ");
        },
        { once: true },
      );
      setLive(true);
      if (video.current) {
        video.current.srcObject = media;
        await video.current.play();
      }
      if (cameraEpoch !== epoch.current || stream.current !== media) {
        media.getTracks().forEach((t) => t.stop());
        return;
      }
      void initCvEngine();
      void ensureDetector().catch(() => undefined);
      stable.current = 0;
      let nextQr = 0;
      const cornerNames = ["บนซ้าย", "บนขวา", "ล่างขวา", "ล่างซ้าย"] as const;
      cancelLoop.current = startCameraLoop(
        video.current!,
        async (frame, now) => {
          const v = video.current;
          if (!v?.videoWidth || fired.current || cameraEpoch !== epoch.current)
            return;
          setDimensions((old) =>
            old.width === v.videoWidth && old.height === v.videoHeight
              ? old
              : { width: v.videoWidth, height: v.videoHeight },
          );
          if (detector.current) setEngineName(detector.current.engine);
          try {
            const sample = (fiducialFrame.current ??=
              document.createElement("canvas"));
            const fScale = Math.min(
              1,
              1440 / Math.max(v.videoWidth, v.videoHeight),
            );
            const fw = Math.max(1, Math.round(v.videoWidth * fScale));
            const fh = Math.max(1, Math.round(v.videoHeight * fScale));
            if (sample.width !== fw || sample.height !== fh) {
              sample.width = fw;
              sample.height = fh;
            }
            const sctx = sample.getContext("2d", { willReadFrequently: true });
            if (!sctx) return;
            sctx.drawImage(v, 0, 0, fw, fh);
            const fiducials = detectLiveFiducialsFast(
              {
                width: fw,
                height: fh,
                data: sctx.getImageData(0, 0, fw, fh).data,
              },
              singleRef.current,
            );
            if (
              !mounted.current ||
              cameraEpoch !== epoch.current ||
              fired.current
            )
              return;

            // Paper removal re-arming: requires markers absent across 3 frames.
            const paperPresent = fiducials.count > 0;
            if (!paperPresent) {
              triedStillForPaper.current = false;
              qualityAttempts.current = 0;
            }
            const wasWaiting =
              continuousRef.current && paperRearm.current.blocked;
            if (wasWaiting && !paperRearm.current.observe(paperPresent)) {
              setStatus("ready");
              setCaptureHint("รับภาพแล้ว เปลี่ยนใบได้");
              return;
            }
            if (wasWaiting) {
              setWaitingForNextPaper(false);
              nextQualityCheck.current = 0;
              setCaptureHint("วางใบถัดไปให้เห็นจุดดำครบ 4 มุม");
            }

            setLiveLocks(fiducials.locked);
            setLiveCorners(fiducials.corners);

            if (
              continuousRef.current &&
              (queue.current.length >= SCAN_QUEUE_LIMIT ||
                queue.current.some((j) => j.state === "failed"))
            ) {
              setCaptureHint(
                queue.current.some((j) => j.state === "failed")
                  ? "พักรับภาพ · จัดการรายการส่งไม่สำเร็จ"
                  : "คิวเต็ม · รอส่งภาพก่อน",
              );
              setStatus("unstable");
              setProgress(0);
              return;
            }

            // Primary ZipGrade-style Instant Lock: 4 fiducials -> flatten -> QR -> capture!
            if (fiducials.quad) {
              if (!autoRef.current) {
                setStatus("searching");
                if (Date.now() >= nextQualityCheck.current)
                  setCaptureHint("เห็นครบ 4 มุม กดถ่ายเพื่อตรวจความชัด");
                return;
              }
              await instantFiducialCapture(v, fiducials.quad, cameraEpoch);
              return;
            }

            // Odd last-page 2-up A4 fallback (left half printed, right half blank).
            if (
              !singleRef.current &&
              fiducials.locked[0] &&
              fiducials.locked[3] &&
              detector.current
            ) {
              const found = await detector.current.detect(frame);
              if (
                !mounted.current ||
                cameraEpoch !== epoch.current ||
                fired.current
              )
                return;
              const tracked = quadTracker.current.observe(found.quad, false);
              if (tracked.quad) {
                quadRef.current = tracked.quad;
                if (
                  now >= nextQr &&
                  !templateRef.current &&
                  reading.current === null
                ) {
                  nextQr = now + 420;
                  void resolveQr(sample, false, tracked.quad);
                }
                const geometry = captureGeometry(
                  tracked.quad,
                  v.videoWidth,
                  v.videoHeight,
                  false,
                  false,
                );
                stable.current = advanceCaptureStability(
                  stable.current,
                  tracked.movement,
                  !geometry &&
                    Boolean(templateRef.current) &&
                    Date.now() >= nextQualityCheck.current,
                );
                if (
                  stable.current >= 3 &&
                  autoRef.current &&
                  templateRef.current
                ) {
                  void capture(true);
                  return;
                }
              }
            }

            setProgress(0);
            if (fiducials.count === 0) {
              setStatus("searching");
              setCaptureHint("วางจุดดำทั้ง 4 มุมให้อยู่ในกรอบมุมจอ");
            } else {
              setStatus("unstable");
              const missing = fiducials.locked
                .flatMap((ok, idx) => (ok ? [] : [cornerNames[idx]]))
                .join(" · ");
              setCaptureHint(
                `เจอจุดดำ ${fiducials.count}/4 มุม · จัดมุม${missing}ให้เข้ากรอบ`,
              );
            }
          } catch {
            setStatus("searching");
          }
        },
        () => continuousRef.current && paperRearm.current.blocked,
      );
    } catch (e) {
      stop();
      setError(
        e instanceof Error && e.name === "NotAllowedError"
          ? "กรุณาอนุญาตกล้องในเบราว์เซอร์ หรือเลือกภาพจากเครื่อง"
          : e instanceof Error
            ? e.message
            : "เปิดกล้องไม่ได้",
      );
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  async function upload(file: File | undefined) {
    if (!file) return;
    setFromCamera(false);
    if (
      !["image/jpeg", "image/png"].includes(file.type) ||
      file.size > 10 * 1024 * 1024
    ) {
      setError("เลือก JPG / PNG ไม่เกิน 10 MB");
      return;
    }
    const url = URL.createObjectURL(file);
    setBusy(true);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      if (image.naturalWidth * image.naturalHeight > 25_000_000)
        throw new Error("ภาพใหญ่เกิน 25 ล้านพิกเซล");
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      canvas.getContext("2d")?.drawImage(image, 0, 0);
      await accept(canvas);
    } catch (e) {
      setError(e instanceof Error ? e.message : "เปิดภาพไม่ได้");
    } finally {
      URL.revokeObjectURL(url);
      if (mounted.current) setBusy(false);
    }
  }
  async function warp() {
    if (!source || !template) return;
    if (!validQuad(quad)) {
      setError("มุมไขว้กันหรือใกล้กันเกินไป ปรับให้ตรงขอบกระดาษทั้ง 4 มุม");
      return;
    }
    setBusy(true);
    setError("");
    const current = epoch.current;
    try {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
      let canvas: HTMLCanvasElement;
      if (!manualCorners.current && uploadedFiducials.current) {
        const sheetW = single
          ? isPortraitA4Template(template.layout_json)
            ? 210
            : 148.5
          : 297;
        const sheetH = single && sheetW === 210 ? 297 : 210;
        canvas = warpCanvasFromFiducialsFast(
          source,
          uploadedFiducials.current,
          sheetW,
          sheetH,
          single,
        );
      } else {
        canvas = detector.current
          ? await detector.current.warp(source, quad, single)
          : warpCanvas(source, quad, single);
        alignCanvasMarkers(canvas, template, single);
      }
      orientAndReadCanvasQrFast(canvas, single);
      if (!mounted.current || current !== epoch.current) return;
      if (detector.current) setEngineName(detector.current.engine);
      setCrop(canvas);
      scanRequest.current = null;
      setDimensions({ width: canvas.width, height: canvas.height });
    } catch (e) {
      if (mounted.current && current === epoch.current)
        setError(e instanceof Error ? e.message : "ปรับภาพไม่ได้");
    } finally {
      if (mounted.current && current === epoch.current) setBusy(false);
    }
  }
  async function submit(replacePending = false) {
    if (!source || !crop || !template || readOnly) return;
    setBusy(true);
    setError("");
    const current = epoch.current;
    const controller = new AbortController();
    submitController.current = controller;
    try {
      scanRequest.current ??= {
        id: crypto.randomUUID(),
        processed: await compressScanBlob(crop, 1800),
      };
      if (
        !mounted.current ||
        current !== epoch.current ||
        controller.signal.aborted ||
        !isCurrentWorkspace()
      )
        return;
      const form = scanUploadForm({
        ...scanRequest.current,
        paper: single ? "single" : "a4",
        examId: template.exam_id,
        replacePending,
        reason,
      });
      const response = await request(
        "/api/scan-records",
        {
          method: "POST",
          body: form,
          signal: controller.signal,
        },
        true,
      );
      const body = await response.json();
      if (
        !mounted.current ||
        current !== epoch.current ||
        !isCurrentWorkspace()
      )
        return;
      if (!response.ok) {
        if (body.error?.code === "DUPLICATE_SCAN") {
          setDuplicate(true);
          return;
        }
        throw new Error(body.error?.messageTh ?? "ตรวจคำตอบไม่สำเร็จ");
      }
      setReceipt(body.data);
      setSavedReceipts((old) => [...body.data, ...old]);
      setSavedCount((n) => n + body.data.length);
      // Retain the rectified preview only after the server stored evidence
      // and scores. Failed submissions keep the original locally for recovery.
      setSource(crop);
      scanRequest.current = null;
      setDuplicate(false);
      notify("บันทึกผลสแกนแล้ว รอตรวจและยืนยันคะแนน");
      void drainQueue();
      await refreshReviews().catch(() => {
        if (mounted.current && current === epoch.current)
          setError(
            "บันทึกผลแล้ว แต่โหลดคิวไม่ได้ เปิดศูนย์ตรวจสอบและลองโหลดอีกครั้ง",
          );
      });
    } catch (e) {
      if (mounted.current && current === epoch.current)
        setError(
          e instanceof Error ? e.message : "ส่งตรวจไม่สำเร็จ กรุณาลองใหม่",
        );
    } finally {
      if (submitController.current === controller)
        submitController.current = null;
      if (mounted.current && current === epoch.current) setBusy(false);
    }
  }
  function reset() {
    stop();
    epoch.current++;
    setSource(null);
    setCrop(null);
    setTemplate(null);
    templateRef.current = null;
    setReceipt([]);
    setError("");
    setQuad(defaultQuad);
    setDimensions({ width: 640, height: 900 });
    scanRequest.current = null;
    fired.current = false;
    setDuplicate(false);
    setReason("");
    setProgress(0);
  }
  function move(i: number, x: number, y: number) {
    manualCorners.current = true;
    setQuad(
      (old) =>
        old.map((p, k) =>
          k === i
            ? { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) }
            : p,
        ) as Quad,
    );
  }
  const color = source
    ? "var(--camera-adjust)"
    : status === "ready"
      ? "var(--camera-ready)"
      : status === "unstable"
        ? "var(--camera-aligning)"
        : "var(--camera-searching)";
  const polygon = quad
    .map((p) => `${p.x * dimensions.width},${p.y * dimensions.height}`)
    .join(" ");
  const sourceUrl = useCanvasUrl(source),
    cropUrl = useCanvasUrl(crop);
  const queueFailed = queueView.some((job) => job.state === "failed");
  const queueFull = queueView.length >= SCAN_QUEUE_LIMIT;
  const failures = queueView.filter((job) => job.state === "failed").length;
  const liveHint = capturing
    ? "กำลังจับภาพ…"
    : continuous && queueFailed
      ? "พักรับภาพ · แก้รายการที่ส่งไม่สำเร็จ"
      : continuous && queueFull
        ? waitingForNextPaper
          ? "รับภาพแล้ว คิวเต็ม รอก่อนวางใบใหม่"
          : "คิวเต็ม รอก่อนวางใบใหม่"
        : captureHint;
  const liveViewfinder = fiducialTargetZones(
    dimensions.width,
    dimensions.height,
    single,
  );
  const phase = scannerPhase({
    busy,
    live,
    source: Boolean(source),
    crop: Boolean(crop),
    saved: receipt.length > 0 && !live,
    error: Boolean(error),
    progress,
    detected: status !== "searching",
    capturing,
  });
  return (
    <div
      className="task-workspace scanner-task"
      data-scanner-phase={phase}
      data-scanner-engine={engineName}
    >
      <PageHeading
        title="สแกนกระดาษคำตอบ"
        actions={
          <Link href="/review" className="btn btn-secondary">
            ตรวจผล <ArrowRight size={16} />
          </Link>
        }
      />
      <div className="scan-context-bar">
        <div className="scan-phase" aria-live="polite">
          <ScanQrCode size={18} />
          <span>
            {template
              ? template.layout_json.title
              : qrBusy
                ? "กำลังอ่าน QR…"
                : "อ่าน QR เพื่อเลือกชุดสอบ"}
          </span>
          {template && (
            <Badge tone="blue">รุ่น {template.layout_json.examVersion}</Badge>
          )}
        </div>
        <label>
          กระดาษ
          <select
            aria-label="รูปแบบกระดาษ"
            value={single ? "single" : "a4"}
            disabled={
              busy ||
              capturing ||
              waitingForNextPaper ||
              Boolean(crop) ||
              template?.layout_json.paperMode === "full"
            }
            onChange={(e) => {
              const value = e.target.value === "single";
              manualPaper.current = true;
              setSingle(value);
              singleRef.current = value;
              setLiveLocks([false, false, false, false]);
              setLiveCorners([null, null, null, null]);
              stable.current = 0;
              setProgress(0);
              setStatus("searching");
            }}
          >
            <option value="a4">A4 แนวนอน</option>
            <option value="single">
              {template && isPortraitA4Template(template.layout_json)
                ? "A4 แนวตั้ง"
                : "แนวตั้ง"}
            </option>
          </select>
        </label>
        <label>
          โหมด
          <select
            aria-label="โหมด"
            value={continuous ? "batch" : "one"}
            disabled={Boolean(source) || capturing || queueView.length > 0}
            onChange={(e) => {
              const batch = e.target.value === "batch";
              setContinuous(batch);
              continuousRef.current = batch;
              paperRearm.current.reset();
              qualityAttempts.current = 0;
              triedStillForPaper.current = false;
              setWaitingForNextPaper(false);
              setCaptureHint("วางจุดดำทั้ง 4 มุมให้อยู่ในกรอบมุมจอ");
            }}
          >
            <option value="batch">ต่อเนื่อง</option>
            <option value="one">ทีละใบ</option>
          </select>
        </label>
        <label>
          วิธีถ่าย
          <select
            aria-label="วิธีถ่าย"
            value={auto ? "auto" : "press"}
            disabled={Boolean(source) || capturing}
            onChange={(e) => {
              const enabled = e.target.value === "auto";
              setAuto(enabled);
              autoRef.current = enabled;
              stable.current = 0;
              setProgress(0);
              try {
                localStorage.setItem("sas-camera-auto", String(enabled));
              } catch {
                /* Optional preference. */
              }
            }}
          >
            <option value="auto">อัตโนมัติ</option>
            <option value="press">กดถ่าย</option>
          </select>
        </label>
      </div>
      {error && <Notice tone="error">{error}</Notice>}
      <section className="camera-stage">
        <div className="camera-topbar">
          {live ? (
            <div
              className={`camera-status camera-${queueFailed || queueFull ? "unstable" : status}`}
              role="status"
              aria-atomic="true"
            >
              <span aria-hidden="true" />
              {liveHint}
            </div>
          ) : (
            <span>
              <ScanLine size={18} />
              {receipt.length && !live
                ? "บันทึกผลแล้ว"
                : crop
                  ? "ตรวจความชัดของภาพ"
                  : source
                    ? template
                      ? "ปรับมุมกระดาษ"
                      : "อ่าน QR จากภาพ"
                    : "เล็งจุดดำ 4 มุม → อ่าน QR → ตรวจคำตอบ"}
            </span>
          )}
          {busy && source && <ProcessingTime />}
          <button
            className="icon-button"
            aria-label="ปิดกล้อง"
            disabled={!live}
            onClick={stop}
          >
            <X size={20} />
          </button>
        </div>
        <div
          className="camera-viewport"
          data-qr-locked={Boolean(template)}
          ref={viewport}
        >
          <div
            className="camera-image-plane"
            style={{ width: plane.width, height: plane.height }}
          >
            <video
              ref={video}
              muted
              playsInline
              className={live ? "" : "hidden"}
            />
            {source && (crop ? cropUrl : sourceUrl) && (
              <img
                src={crop ? cropUrl : sourceUrl}
                alt={crop ? "ภาพหลังปรับมุม" : "ภาพต้นฉบับ"}
              />
            )}
            {!source && !live && (
              <div className="camera-empty">
                <ScanQrCode size={48} />
                <p>เปิดกล้องหรือเลือกภาพกระดาษคำตอบ</p>
              </div>
            )}
            {!crop && live && !source && (
              <svg
                className="camera-overlay"
                viewBox={`0 0 ${dimensions.width} ${dimensions.height}`}
                aria-label="กรอบมุมกระดาษ"
              >
                <path
                  d={`M0 0H${dimensions.width}V${dimensions.height}H0Z M${liveViewfinder.guide.x * dimensions.width} ${liveViewfinder.guide.y * dimensions.height}h${liveViewfinder.guide.width * dimensions.width}v${liveViewfinder.guide.height * dimensions.height}h-${liveViewfinder.guide.width * dimensions.width}Z`}
                  fill="var(--camera-shade)"
                  fillRule="evenodd"
                />
                <rect
                  x={liveViewfinder.guide.x * dimensions.width}
                  y={liveViewfinder.guide.y * dimensions.height}
                  width={liveViewfinder.guide.width * dimensions.width}
                  height={liveViewfinder.guide.height * dimensions.height}
                  rx={8}
                  fill="none"
                  stroke="rgba(202, 222, 252, 0.35)"
                  strokeWidth={2}
                  strokeDasharray="8 6"
                />
                <rect
                  x={liveViewfinder.qrGuide.x * dimensions.width}
                  y={liveViewfinder.qrGuide.y * dimensions.height}
                  width={liveViewfinder.qrGuide.width * dimensions.width}
                  height={liveViewfinder.qrGuide.height * dimensions.height}
                  rx={6}
                  fill="rgba(16, 29, 45, 0.25)"
                  stroke="var(--camera-region)"
                  strokeWidth={1.8}
                  strokeDasharray="5 4"
                />
                <text
                  x={
                    (liveViewfinder.qrGuide.x +
                      liveViewfinder.qrGuide.width / 2) *
                    dimensions.width
                  }
                  y={
                    (liveViewfinder.qrGuide.y +
                      liveViewfinder.qrGuide.height / 2) *
                    dimensions.height
                  }
                  textAnchor="middle"
                  dominantBaseline="central"
                  fill="rgba(222, 252, 249, 0.85)"
                  fontSize={Math.max(12, Math.round(dimensions.width * 0.022))}
                  fontWeight={700}
                >
                  QR
                </text>
                {liveViewfinder.displayBoxes.map((box, i) => {
                  const locked = liveLocks[i];
                  const bx = box.x * dimensions.width;
                  const by = box.y * dimensions.height;
                  const bw = box.width * dimensions.width;
                  const bh = box.height * dimensions.height;
                  const arm = Math.min(bw, bh) * 0.36;
                  const isRight = i === 1 || i === 2;
                  const isBottom = i === 2 || i === 3;
                  const cx = isRight ? bx + bw : bx;
                  const cy = isBottom ? by + bh : by;
                  const dx = isRight ? -arm : arm;
                  const dy = isBottom ? -arm : arm;
                  const pt = liveCorners[i];
                  return (
                    <g key={i} data-corner-locked={locked}>
                      <rect
                        x={bx}
                        y={by}
                        width={bw}
                        height={bh}
                        rx={8}
                        fill={
                          locked
                            ? "rgba(53, 213, 155, 0.2)"
                            : "rgba(255, 255, 255, 0.05)"
                        }
                        stroke={
                          locked
                            ? "var(--camera-ready)"
                            : "rgba(202, 222, 252, 0.55)"
                        }
                        strokeWidth={locked ? 2.5 : 1.5}
                      />
                      <path
                        d={`M${cx} ${cy + dy}V${cy}H${cx + dx}`}
                        fill="none"
                        stroke={
                          locked
                            ? "var(--camera-ready)"
                            : "var(--camera-adjust)"
                        }
                        strokeWidth={5}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                      {pt && (
                        <circle
                          cx={pt.x * dimensions.width}
                          cy={pt.y * dimensions.height}
                          r={Math.max(5, Math.round(dimensions.width * 0.008))}
                          fill="var(--camera-ready)"
                          stroke="#ffffff"
                          strokeWidth={2}
                        />
                      )}
                    </g>
                  );
                })}
              </svg>
            )}
            {!crop && source && (
              <svg
                className="camera-overlay"
                viewBox={`0 0 ${dimensions.width} ${dimensions.height}`}
                aria-label="กรอบมุมกระดาษ"
              >
                <path
                  d={`M0 0H${dimensions.width}V${dimensions.height}H0Z M${quad.map((p) => `${p.x * dimensions.width} ${p.y * dimensions.height}`).join("L")}Z`}
                  fill="var(--camera-shade)"
                  fillRule="evenodd"
                />
                <polygon
                  points={polygon}
                  fill="none"
                  stroke={color}
                  strokeWidth={4}
                />
                {template &&
                  templateOverlay(template, quad, single).map((region) => (
                    <polygon
                      key={region.name}
                      data-region={region.name}
                      points={region.points
                        .map(
                          (p) =>
                            `${p.x * dimensions.width},${p.y * dimensions.height}`,
                        )
                        .join(" ")}
                      fill="none"
                      stroke="var(--camera-region)"
                      strokeWidth={1.5}
                      strokeDasharray="5 5"
                    />
                  ))}
              </svg>
            )}
            {source &&
              !crop &&
              quad.map((point, i) => (
                <button
                  key={i}
                  className="corner-handle"
                  style={{
                    left: `${point.x * 100}%`,
                    top: `${point.y * 100}%`,
                  }}
                  aria-label={`ปรับมุม${["บนซ้าย", "บนขวา", "ล่างขวา", "ล่างซ้าย"][i]}`}
                  data-x={point.x}
                  data-y={point.y}
                  aria-describedby="corner-help"
                  onPointerDown={(e) => {
                    manualCorners.current = true;
                    e.currentTarget.focus();
                    e.currentTarget.setPointerCapture(e.pointerId);
                  }}
                  onPointerMove={(e) => {
                    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
                    const bounds =
                      e.currentTarget.parentElement!.getBoundingClientRect();
                    move(
                      i,
                      (e.clientX - bounds.left) / bounds.width,
                      (e.clientY - bounds.top) / bounds.height,
                    );
                  }}
                  onPointerUp={(e) => {
                    if (e.currentTarget.hasPointerCapture(e.pointerId))
                      e.currentTarget.releasePointerCapture(e.pointerId);
                  }}
                  onPointerCancel={(e) => {
                    if (e.currentTarget.hasPointerCapture(e.pointerId))
                      e.currentTarget.releasePointerCapture(e.pointerId);
                  }}
                  onKeyDown={(e) => {
                    const delta: Record<string, [number, number]> = {
                      ArrowLeft: [-1, 0],
                      ArrowRight: [1, 0],
                      ArrowUp: [0, -1],
                      ArrowDown: [0, 1],
                    };
                    const value = delta[e.key];
                    if (!value) return;
                    e.preventDefault();
                    const step = e.shiftKey ? 0.02 : 0.005;
                    move(
                      i,
                      point.x + value[0] * step,
                      point.y + value[1] * step,
                    );
                  }}
                >
                  <span aria-hidden="true" />
                </button>
              ))}
          </div>
        </div>
        {source && !crop && (
          <p className="corner-help" id="corner-help">
            ให้มุมตรงขอบกระดาษ รวมจุดดำทั้ง 4 มุม · ใช้ลูกศรปรับได้
          </p>
        )}
        <div className="camera-controls">
          {receipt.length && !live ? (
            <>
              <button
                className="btn btn-camera-secondary"
                onClick={fromCamera ? () => void start() : reset}
              >
                <Camera size={17} />
                สแกนใบถัดไป
              </button>
              <Link href="/review" className="btn btn-camera-primary">
                ตรวจและยืนยันคะแนน <ArrowRight size={16} />
              </Link>
            </>
          ) : source ? (
            <>
              {fromCamera && (
                <button
                  className="btn btn-camera-secondary"
                  disabled={busy}
                  onClick={() => void start()}
                >
                  <Camera size={17} />
                  ถ่ายใหม่
                </button>
              )}
              <button
                className="btn btn-camera-secondary"
                disabled={busy}
                onClick={
                  crop
                    ? () => {
                        setCrop(null);
                        setDimensions({
                          width: source.width,
                          height: source.height,
                        });
                      }
                    : reset
                }
              >
                <RotateCcw size={17} />
                {crop ? "แก้มุม" : "เลือกใหม่"}
              </button>
              <button
                className="btn btn-camera-primary"
                disabled={busy || qrBusy || readOnly}
                onClick={
                  crop
                    ? () => void submit()
                    : template
                      ? warp
                      : () => void resolveQr(source, true, quad)
                }
              >
                <Check size={18} />
                {busy
                  ? "กำลังดำเนินการ…"
                  : crop
                    ? "อ่านคำตอบและบันทึก"
                    : template
                      ? "ยืนยันมุมกระดาษ"
                      : "อ่าน QR อีกครั้ง"}
              </button>
            </>
          ) : (
            <>
              <label className="camera-upload">
                <ImagePlus size={22} />
                <span>เลือกภาพ</span>
                <input
                  aria-label="เลือกภาพกระดาษคำตอบ"
                  type="file"
                  accept="image/png,image/jpeg"
                  disabled={busy || readOnly || queueView.length > 0}
                  onChange={(e) => {
                    void upload(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
              </label>
              <button
                className="shutter"
                disabled={
                  busy ||
                  capturing ||
                  readOnly ||
                  (live &&
                    continuous &&
                    (queueFull || queueFailed || waitingForNextPaper))
                }
                onClick={live ? () => void capture() : start}
                aria-label={live ? "ถ่ายภาพกระดาษ" : "เปิดกล้อง"}
              >
                {busy ? <span className="spinner" /> : <Camera size={28} />}
              </button>
              {live && continuous && waitingForNextPaper ? (
                <button
                  type="button"
                  className="camera-toggle camera-next-paper"
                  disabled={capturing || queueFull || queueFailed}
                  onClick={readyForNextPaper}
                >
                  <ArrowRight size={22} />
                  เปลี่ยนใบแล้ว
                </button>
              ) : (
                <span className="camera-toggle" aria-hidden="true">
                  <ScanLine size={22} />
                  {!live ? "เปิดกล้อง" : auto ? "เล็ง 4 มุม" : "กดถ่าย"}
                </span>
              )}
            </>
          )}
        </div>
      </section>
      {((live && continuous) || queueView.length > 0 || savedCount > 0) && (
        <div className="scan-batch-status">
          <details>
            <summary>
              <span aria-live="polite" aria-atomic="true">
                บันทึกแล้ว {savedCount} · รอ {queueView.length - failures} ·
                ต้องส่งซ้ำ {failures}
              </span>
            </summary>
            <ol>
              {queueView.map((job, i) => (
                <li key={job.id}>
                  ภาพที่ {i + 1} ในคิว ·{" "}
                  {
                    {
                      preparing: "กำลังเตรียมภาพ",
                      waiting: "รอส่ง",
                      sending: "กำลังส่ง",
                      failed: "ต้องส่งซ้ำ",
                    }[job.state]
                  }
                </li>
              ))}
              {savedReceipts.map((r) => (
                <li key={r.id}>
                  {r.studentCode || "รอตรวจรหัส"} · {r.name || "รอตรวจชื่อ"} ·{" "}
                  {r.score}/{r.maxScore} รอตรวจ
                </li>
              ))}
            </ol>
            {!savedReceipts.length &&
              !queueView.length &&
              "ยังไม่มีภาพในรอบนี้"}
          </details>
          {queueView[0]?.state === "failed" && (
            <div className="scan-batch-recovery">
              <span role="alert">{queueView[0].message}</span>
              <button
                className="btn btn-secondary"
                onClick={() => {
                  const job = queue.current[0];
                  if (job?.state !== "failed") return;
                  if (job.files) {
                    job.state = "waiting";
                    job.message = undefined;
                    paintQueue();
                    void drainQueue();
                  } else schedulePreparation(job);
                }}
              >
                ลองส่งอีกครั้ง
              </button>
              <button
                className="btn btn-secondary"
                onClick={() => void inspectQueued()}
              >
                ตรวจภาพ
              </button>
            </div>
          )}
        </div>
      )}
      {receipt.length > 0 && (
        <div className="scan-receipts" role="status">
          {receipt.map((r) => (
            <span key={r.id}>
              รอตรวจ · {r.studentCode || "รอตรวจรหัส"} ·{" "}
              {r.name || "ยังไม่ระบุนักเรียน"}{" "}
              <strong>
                {r.score} / {r.maxScore}
              </strong>
            </span>
          ))}
        </div>
      )}
      <Modal
        open={duplicate}
        onOpenChange={setDuplicate}
        title="พบผลสแกนซ้ำ"
        description="แทนที่ได้เฉพาะผลที่ยังไม่ยืนยัน ผลเดิมและเหตุผลจะอยู่ในประวัติ"
      >
        <label>
          เหตุผลในการสแกนใหม่
          <textarea
            value={reason}
            maxLength={500}
            onChange={(e) => setReason(e.target.value)}
            rows={3}
          />
        </label>
        <div className="dialog-actions">
          <button
            className="btn btn-secondary"
            onClick={() => setDuplicate(false)}
          >
            ยกเลิก
          </button>
          <button
            className="btn btn-primary"
            disabled={busy || reason.trim().length < 3}
            onClick={() => void submit(true)}
          >
            แทนที่ผลที่ยังไม่ยืนยัน
          </button>
        </div>
      </Modal>
    </div>
  );
}
