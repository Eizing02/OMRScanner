export const scoreExportFormats = ["xlsx", "pdf", "csv", "docx"] as const;

export type ScoreExportFormat = (typeof scoreExportFormats)[number];
export type ScoreExportRow = Record<string, string | number>;

export type ScoreAnswerDetail = {
  question: number;
  studentChoice: string | null;
  correctChoice: string;
  state: "valid" | "blank" | "multiple" | "ambiguous" | "unreadable";
  awarded: number;
  maxPoints: number;
};

export type ScoreReportDetails = {
  school: string;
  title: string;
  subject: string;
  classroom: string;
  term: number;
  year: number;
  passingPercent?: number;
  logo?: string | null;
};
