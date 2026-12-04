import type {
  CellEdit,
  CodingPlan,
  VariableStats,
  Rules,
  ScreeningOutcome,
  WorkbookInfo,
  VariableType,
  RecodePreview,
  Codebook,
  VariableLabels,
  MissingFill,
} from "../types";
import type { WorkerRequest, WorkerResponse } from "./protocol";

export interface EditAuthor {
  changedBy: string;
  fileName: string;
}

// 받는 파일의 Rules·Codebook 시트에 남길 정한 사람 (시각은 엔진이 지금 시각으로 채운다)
export interface ExportAuthor {
  by: string;
  // 코드로 바꾼 파일의 원본 시트 이름 (받는 파일에서 Original_Data로 바뀐다)
  rawSheet?: string;
}

// 화면은 이 인터페이스만 사용한다. 나중에 NAS 서버(API) 방식으로 바꾸면 구현만 교체하면 된다.
export interface ScreeningEngine {
  previewRecode(
    data: ArrayBuffer,
    sheet: string,
    column: string,
    source: string,
    target: string,
  ): Promise<RecodePreview>;
  inspect(data: ArrayBuffer, sheet?: string): Promise<WorkbookInfo>;
  // 선택한 변수의 기술통계 (연속형: 평균·중앙값·왜도 등, 범주형: 빈도·비율)
  // rules의 숫자 범위·날짜 기간 밖 값을 세고, excludeOutOfRange면 연속형 계산에서 뺀다
  describe(
    data: ArrayBuffer,
    sheet: string,
    variables: Record<string, VariableType>,
    rules: Rules,
    excludeOutOfRange: boolean,
  ): Promise<VariableStats[]>;
  // includeData: 분석용 파일 (Analysis_Data + 원본·코드표·규칙·수정 기록) / false: 요약 시트만
  exportVariables(
    data: ArrayBuffer,
    sheet: string,
    variables: Record<string, VariableType>,
    plan: CodingPlan,
    includeData: boolean,
    rules: Rules,
    excludeOutOfRange: boolean,
    variableLabels: VariableLabels,
    author?: ExportAuthor,
  ): Promise<ArrayBuffer>;
  validateRules(rules: Rules): Promise<string[]>;
  screen(
    data: ArrayBuffer,
    rules: Rules | null,
    sheet?: string,
  ): Promise<ScreeningOutcome>;
  // 셀 값을 고친 새 엑셀 파일을 돌려준다 (원본 data는 바뀌지 않음)
  applyEdits(
    data: ArrayBuffer,
    sheet: string,
    edits: CellEdit[],
    // Change_Log에 남길 작업자 이름과 수정할 때 열려 있던 파일 이름
    author: EditAuthor,
  ): Promise<ArrayBuffer>;
  // 원본 시트를 복사해 코드로 바꾸고 빈 칸을 채운 Analysis_Data와 Codebook 시트를 만든다
  // (by: 코드와 채울 값을 정한 사람)
  exportAnalysis(
    data: ArrayBuffer,
    sheet: string,
    codebook: Codebook,
    missingFill: MissingFill,
    by: string,
    fileName: string,
  ): Promise<ArrayBuffer>;
  // sheet: R이 읽을 시트 (없으면 Analysis_Data)
  rScript(
    fileName: string,
    codebook: Codebook,
    variableLabels: VariableLabels,
    // 받는 파일의 모든 열 (원래 이름)
    columns: string[],
    sheet?: string,
  ): Promise<string>;
  // 라벨로 바꿔 저장한 Analysis_Data의 머리글을 원래 변수 이름으로 되돌린 파일
  restoreHeaders(data: ArrayBuffer): Promise<ArrayBuffer>;
  // 분석용 엑셀의 Codebook·Variable_Labels·Rules 시트와 원본 데이터 시트 이름 (없으면 빈 객체)
  readCodebook(data: ArrayBuffer): Promise<{
    codebook: Codebook;
    raw_sheet: string | null;
    rules: Rules;
    variable_labels: VariableLabels;
    missing_fill: MissingFill;
  }>;
}

export type EngineStatus =
  | { state: "loading"; message: string }
  | { state: "ready" }
  | { state: "failed"; message: string };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

export function createPyodideEngine(
  onStatus: (status: EngineStatus) => void,
): ScreeningEngine {
  const worker = new Worker(new URL("./pyodide.worker.ts", import.meta.url), {
    type: "module",
  });
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  let nextId = 1;

  let markReady: () => void;
  let markFailed: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    markReady = resolve;
    markFailed = reject;
  });
  ready.catch(() => {});

  worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
    const message = event.data;
    switch (message.type) {
      case "progress":
        onStatus({ state: "loading", message: message.message });
        break;
      case "ready":
        onStatus({ state: "ready" });
        markReady();
        break;
      case "failed":
        onStatus({ state: "failed", message: message.message });
        markFailed(new Error(message.message));
        break;
      case "result":
        pending.get(message.id)?.resolve(message.value);
        pending.delete(message.id);
        break;
      case "error":
        pending.get(message.id)?.reject(new Error(message.message));
        pending.delete(message.id);
        break;
    }
  };

  const indexURL = new URL("pyodide/", document.baseURI).href;
  onStatus({ state: "loading", message: "검사 엔진을 준비하는 중…" });
  worker.postMessage({ type: "init", indexURL } satisfies WorkerRequest);

  async function request<T>(
    message: DistributiveOmit<Exclude<WorkerRequest, { type: "init" }>, "id">,
  ): Promise<T> {
    await ready;
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      worker.postMessage({ ...message, id });
    });
  }

  // 원본 파일은 화면에서 계속 쓰므로 복사본을 보낸다
  const copy = (data: ArrayBuffer) => new Uint8Array(data.slice(0));

  return {
    previewRecode: (data, sheet, column, source, target) =>
      request({
        type: "previewRecode",
        data: copy(data),
        sheet,
        column,
        source,
        target,
      }),
    inspect: (data, sheet) =>
      request({ type: "inspect", data: copy(data), sheet }),
    describe: (data, sheet, variables, rules, excludeOutOfRange) =>
      request({
        type: "describe",
        data: copy(data),
        sheet,
        variables,
        rules,
        excludeOutOfRange,
      }),
    exportVariables: async (
      data,
      sheet,
      variables,
      plan,
      includeData,
      rules,
      excludeOutOfRange,
      variableLabels,
      author,
    ) =>
      toArrayBuffer(
        await request<Uint8Array>({
          type: "exportVariables",
          data: copy(data),
          sheet,
          variables,
          plan,
          includeData,
          rules,
          excludeOutOfRange,
          author: { by: author?.by ?? "", at: localTimestamp(new Date()) },
          rawSheet: author?.rawSheet ?? "",
          variableLabels,
        }),
      ),
    validateRules: (rules) => request({ type: "validateRules", rules }),
    screen: (data, rules, sheet) =>
      request({ type: "screen", data: copy(data), rules, sheet }),
    applyEdits: async (data, sheet, edits, author) => {
      const edited = await request<Uint8Array>({
        type: "applyEdits",
        data: copy(data),
        sheet,
        edits,
        changedAt: localTimestamp(new Date()),
        changedBy: author.changedBy,
        fileName: author.fileName,
      });
      return toArrayBuffer(edited);
    },
    exportAnalysis: async (
      data,
      sheet,
      codebook,
      missingFill,
      by,
      fileName,
    ) =>
      toArrayBuffer(
        await request<Uint8Array>({
          type: "exportAnalysis",
          data: copy(data),
          sheet,
          codebook,
          author: { by, at: localTimestamp(new Date()) },
          missingFill,
          fileName,
        }),
      ),
    rScript: (fileName, codebook, variableLabels, columns, sheet) =>
      request({
        type: "rScript",
        fileName,
        codebook,
        variableLabels,
        columns,
        sheet,
      }),
    restoreHeaders: async (data) =>
      toArrayBuffer(
        await request<Uint8Array>({ type: "restoreHeaders", data: copy(data) }),
      ),
    readCodebook: (data) => request({ type: "readCodebook", data: copy(data) }),
  };
}

function toArrayBuffer(bytes: Uint8Array) {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

// Change_Log에 남길 수정 시각 (Python 쪽은 시간대를 모르므로 PC 시각을 넘긴다)
function localTimestamp(date: Date) {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}
