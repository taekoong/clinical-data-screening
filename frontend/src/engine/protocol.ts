import type {
  CellEdit,
  CodingPlan,
  Rules,
  VariableType,
  Codebook,
  VariableLabels,
  MissingFill,
} from "../types";

export type WorkerRequest =
  | { type: "init"; indexURL: string }
  | { type: "inspect"; id: number; data: Uint8Array; sheet?: string }
  | {
      type: "describe";
      id: number;
      data: Uint8Array;
      sheet: string;
      variables: Record<string, VariableType>;
      rules: Rules;
      excludeOutOfRange: boolean;
    }
  | {
      type: "exportVariables";
      id: number;
      data: Uint8Array;
      sheet: string;
      variables: Record<string, VariableType>;
      plan: CodingPlan;
      includeData: boolean;
      rules: Rules;
      excludeOutOfRange: boolean;
      author: { by: string; at: string };
      rawSheet: string;
      variableLabels: VariableLabels;
    }
  | { type: "validateRules"; id: number; rules: Rules }
  | {
      type: "previewRecode";
      id: number;
      data: Uint8Array;
      sheet: string;
      column: string;
      source: string;
      target: string;
    }
  | {
      type: "screen";
      id: number;
      data: Uint8Array;
      rules: Rules | null;
      sheet?: string;
    }
  | {
      type: "applyEdits";
      id: number;
      data: Uint8Array;
      sheet: string;
      edits: CellEdit[];
      changedAt: string;
      changedBy: string;
      fileName: string;
    }
  | {
      type: "exportAnalysis";
      id: number;
      data: Uint8Array;
      sheet: string;
      codebook: Codebook;
      author: { by: string; at: string };
      missingFill: MissingFill;
      fileName: string;
    }
  | {
      type: "rScript";
      id: number;
      fileName: string;
      codebook: Codebook;
      variableLabels: VariableLabels;
      columns: string[];
      sheet?: string;
    }
  | { type: "restoreHeaders"; id: number; data: Uint8Array }
  | { type: "readCodebook"; id: number; data: Uint8Array };

export type WorkerResponse =
  | { type: "progress"; message: string }
  | { type: "ready" }
  | { type: "failed"; message: string }
  | { type: "result"; id: number; value: unknown }
  | { type: "error"; id: number; message: string };
