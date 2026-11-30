import { SheetContent } from "@/components/omr/omr-sheet-preview";
import {
  answerBubbles,
  resolveGeometry,
  type SheetLayout,
} from "@/lib/omr/generate-template";
import { choices, type Exam } from "@/types/exam";
import type { Observation } from "@/types/result";

type Marker = "key" | "wrong" | "check";
function AnswerMarker({ x, y, kind }: { x: number; y: number; kind: Marker }) {
  return (
    <g
      transform={`translate(${x} ${y})`}
      className="proof-marker"
      data-mark={kind}
      aria-hidden="true"
    >
      <circle r="1.66" />
      <path
        d={
          kind === "key"
            ? "M-.85 0l.57.55L.9-.6"
            : kind === "wrong"
              ? "M-.62-.62L.62.62M.62-.62L-.62.62"
              : "M-.62-.5a.63.63 0 0 1 1.24 0c0 .5-.62.5-.62.94M0 .98v.04"
        }
      />
    </g>
  );
}

export function ScannedImageViewer({
  layout,
  centers,
  source,
  rawAnswers,
  answerKey,
  slot,
  twoUp,
  highlight,
  highlightId,
  zoom,
  marks,
  onError,
}: {
  layout: SheetLayout;
  centers?: ReturnType<typeof answerBubbles>;
  source?: string;
  rawAnswers: (Observation & { fills?: number[] })[];
  answerKey: Exam["answerKey"];
  slot: number;
  twoUp: boolean;
  highlight?: number;
  highlightId: boolean;
  zoom: boolean;
  marks: boolean;
  onError?: () => void;
}) {
  const geometry = resolveGeometry(layout);
  const {
    sheetWidth,
    sheetHeight,
    paperWidth,
    idStart,
    idStepX,
    idStepY,
    bubbleRadius,
  } = geometry;
  const offset =
    twoUp && geometry.sheetsPerPage === 2 && slot === 1 ? sheetWidth : 0;
  const imageWidth =
    twoUp && geometry.sheetsPerPage === 2 ? paperWidth : sheetWidth;
  const bubbles = centers ?? answerBubbles(layout, geometry);
  const raw = new Map(rawAnswers.map((answer) => [answer.question, answer]));
  const byQuestion = new Map(
    answerKey.map((key) => [key.question, choices.indexOf(key.correct)]),
  );
  const region = highlight
    ? bubbles.filter((b) => b.question === highlight)
    : bubbles;
  const idBox = {
    x: idStart.x - bubbleRadius - 2,
    y: idStart.y - bubbleRadius - 2,
    width: 4 * idStepX + (bubbleRadius + 2) * 2,
    height: 9 * idStepY + (bubbleRadius + 2) * 2,
  };
  const answerBox = region.length
    ? {
        x: Math.min(...region.map((b) => b.x)) - 12,
        y: Math.min(...region.map((b) => b.y)) - 9,
        right: Math.max(...region.map((b) => b.x)) + 10,
        bottom: Math.max(...region.map((b) => b.y)) + 9,
      }
    : undefined;
  const zoomBox = highlightId
    ? {
        x: idBox.x - 6,
        y: idBox.y - 6,
        right: idBox.x + idBox.width + 6,
        bottom: idBox.y + idBox.height + 6,
      }
    : answerBox;
  const left = zoom && zoomBox ? Math.max(0, zoomBox.x) : 0;
  const top = zoom && zoomBox ? Math.max(0, zoomBox.y) : 0;
  const right =
    zoom && zoomBox ? Math.min(sheetWidth, zoomBox.right) : sheetWidth;
  const bottom =
    zoom && zoomBox ? Math.min(sheetHeight, zoomBox.bottom) : sheetHeight;
  const label = highlightId
    ? "ตำแหน่งรหัสนักเรียน"
    : highlight
      ? `ตำแหน่งคำตอบข้อ ${highlight}`
      : "ภาพที่ใช้ตรวจคำตอบ";
  return (
    <div className="scan-proof">
      <svg
        viewBox={`${offset + left} ${top} ${right - left} ${bottom - top}`}
        role="img"
        aria-label={label}
      >
        {source ? (
          <image
            href={source}
            width={imageWidth}
            height={sheetHeight}
            preserveAspectRatio="none"
            onError={onError}
          />
        ) : (
          <SheetContent layout={layout} qr="" marked={rawAnswers} />
        )}
        <g transform={`translate(${offset} 0)`}>
          {highlightId && (
            <rect className="proof-outline" {...idBox} rx="1.5" />
          )}
          {highlight && answerBox && (
            <rect
              className="proof-outline"
              x={answerBox.x + 4}
              y={answerBox.y + 5}
              rx="1"
              width={answerBox.right - answerBox.x - 9}
              height={answerBox.bottom - answerBox.y - 10}
            />
          )}
          {marks &&
            bubbles.map((bubble) => {
              const answer = raw.get(bubble.question);
              const key = byQuestion.get(bubble.question);
              const readOption = answer?.choice
                ? choices.indexOf(answer.choice)
                : -1;
              const isLast = bubble.option === layout.choiceCount - 1;
              const markWrong =
                answer?.state === "valid" &&
                readOption === bubble.option &&
                readOption !== key;
              const markCandidate =
                answer?.state === "ambiguous" && readOption === bubble.option;
              const markMultiple =
                answer?.state === "multiple" &&
                (answer.fills?.[bubble.option] ?? 0) >= 55;
              const markRow =
                isLast &&
                (answer?.state === "unreadable" ||
                  (answer?.state === "ambiguous" && readOption === -1) ||
                  (answer?.state === "multiple" &&
                    (answer.fills?.filter((fill) => fill >= 55).length ?? 0) <
                      2));
              return (
                <g
                  key={`${bubble.question}-${bubble.option}`}
                  data-question={bubble.question}
                  data-option={bubble.option}
                >
                  {key === bubble.option && (
                    <AnswerMarker
                      x={bubble.x + 1.8}
                      y={bubble.y - 1.6}
                      kind="key"
                    />
                  )}
                  {(markWrong || markCandidate || markMultiple || markRow) && (
                    <AnswerMarker
                      x={bubble.x + (markRow ? 4.35 : 1.8)}
                      y={bubble.y + 1.55}
                      kind={markWrong ? "wrong" : "check"}
                    />
                  )}
                </g>
              );
            })}
        </g>
      </svg>
    </div>
  );
}
