import { useState } from "react";
import type { DataFile, RulesDraft } from "../App";
import type { ScreeningEngine } from "../engine/engine";
import { columnLetter } from "../cells";
import { errorText, fileProblem, fileStem } from "../files";
import { countRules, formToRules, rulesToForm } from "../rulesForm";
import type { Rules, WorkbookInfo } from "../types";

const ANALYSIS_SHEET = "Analysis_Data";

interface Props {
  engine: ScreeningEngine;
  ready: boolean;
  dataFile: DataFile | null;
  onDataFile: (file: DataFile | null) => void;
  // 앱에서 받은 파일의 Rules 시트를 검사 규칙으로 불러온다
  draft: RulesDraft;
  onDraft: (draft: RulesDraft) => void;
}

// 머리글이 빈 열은 pandas가 'Unnamed: 3'이라는 이름을 붙인다. 값도 없는 열은 서식만 남은 것이라 넘어간다
function headerWarning(info: WorkbookInfo) {
  const unnamed = info.columns.flatMap((c, i) =>
    /^Unnamed: \d+$/.test(c.column) && c.filled ? [columnLetter(i)] : [],
  );
  if (!unnamed.length) return "";
  return unnamed.length >= info.columns.length / 2
    ? "첫 번째 줄에서 변수 이름을 찾지 못했습니다. 표 위에 제목이나 빈 줄이 있으면 엑셀에서 그 줄을 지우고, 변수 이름이 1행에 오도록 저장한 뒤 다시 올려 주세요."
    : `변수 이름(1행)이 비어 있는 열이 있습니다: ${unnamed.join(", ")}열. 엑셀에서 이름을 적은 뒤 다시 올려 주세요.`;
}

// 엑셀 파일 선택 + 시트 선택. 선택하면 컬럼 분석 결과(info)를 함께 보관한다.
export default function DataFilePicker({
  engine,
  ready,
  dataFile,
  onDataFile,
  draft,
  onDraft,
}: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // 앱에서 받은 분석용 엑셀이면 Analysis_Data를 열고 Codebook 시트의 코드·라벨을 되살린다
  // (원본 시트를 직접 고르면 코드북 없이 연다)
  async function load(name: string, source: ArrayBuffer, sheet?: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const found = await engine.readCodebook(source);
      // 새로 연 파일의 머리글이 라벨이면 원래 이름으로 되돌린다 (시트만 바꿀 때는 이미 되돌린 파일이다)
      const bytes =
        !sheet && Object.keys(found.variable_labels).length
          ? await engine.restoreHeaders(source)
          : source;
      const ruleNotice = loadRules(name, found.rules);
      const columns = Object.keys(found.codebook);
      // 같은 파일에서 시트만 바꿨으면 입력하던 변수 라벨을 그대로 쓴다
      const variableLabels = sheet
        ? dataFile?.variableLabels
        : found.variable_labels;
      const filled = Object.keys(found.missing_fill);
      if (
        columns.length + filled.length &&
        (sheet ?? ANALYSIS_SHEET) === ANALYSIS_SHEET
      ) {
        onDataFile({
          name,
          bytes,
          info: await engine.inspect(bytes, ANALYSIS_SHEET),
          codebook: columns.length ? found.codebook : undefined,
          rawSheet: found.raw_sheet ?? undefined,
          variableLabels,
          missingFill: found.missing_fill,
          variableTypes: Object.fromEntries(
            columns.map((column) => [column, "categorical" as const]),
          ),
        });
        setNotice(
          [
            columns.length &&
              `이 파일의 코드표(Codebook)를 불러왔습니다 (${columns.length}개 변수).`,
            filled.length && `빈 칸을 채운 변수: ${filled.join(", ")}.`,
            ruleNotice,
          ]
            .filter(Boolean)
            .join(" "),
        );
      } else {
        onDataFile({
          name,
          bytes,
          info: await engine.inspect(bytes, sheet),
          variableLabels,
          missingFill: sheet ? dataFile?.missingFill : undefined,
        });
        setNotice(ruleNotice);
      }
    } catch (e) {
      setError(`엑셀 파일을 읽지 못했습니다. (${errorText(e)})`);
      onDataFile(null);
    } finally {
      setBusy(false);
    }
  }

  // 파일에 저장된 규칙이 지금 규칙과 다르면 불러온다 (지금 규칙이 있으면 먼저 물어본다)
  function loadRules(name: string, rules: Rules) {
    if (!Object.keys(rules).length) return "";
    const count = countRules(rules);
    const incoming = formToRules(rulesToForm(rules));
    const current = formToRules(draft.form);
    if (JSON.stringify(incoming) === JSON.stringify(current)) return "";
    if (
      countRules(current) &&
      !confirm(
        `이 파일에 저장된 검사 규칙(${count}개)으로 바꿀까요? 지금 규칙은 사라집니다. (취소하면 지금 규칙을 그대로 씁니다)`,
      )
    )
      return "";
    onDraft({
      name: draft.name || fileStem(name),
      form: rulesToForm(rules),
    });
    return `이 파일의 검사 규칙(${count}개)을 불러왔습니다.`;
  }

  async function onFile(file: File | undefined) {
    if (!file) return;
    const bytes = await file.arrayBuffer();
    // 잘못 고른 파일이면 지금 작업은 그대로 두고 이유만 알려 준다
    const problem = fileProblem(bytes);
    if (problem) {
      setNotice("");
      setError(`${file.name}: ${problem}`);
      return;
    }
    await load(file.name, bytes);
  }

  const warning = dataFile && !busy ? headerWarning(dataFile.info) : "";

  return (
    <div className="picker">
      <label className={`button ${!ready || busy ? "disabled" : ""}`}>
        {dataFile ? "다른 파일 선택" : "엑셀 파일 선택"}
        <input
          type="file"
          accept=".xlsx"
          hidden
          disabled={!ready || busy}
          onChange={(e) => {
            onFile(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
      </label>

      {busy && (
        <span className="muted">
          파일 분석 중… 행이 많으면 시간이 조금 걸립니다.
        </span>
      )}

      {dataFile && !busy && (
        <>
          <span className="file-name">{dataFile.name}</span>
          <label className="inline">
            시트
            <select
              value={dataFile.info.sheet}
              onChange={(e) =>
                load(dataFile.name, dataFile.bytes, e.target.value)
              }
            >
              {dataFile.info.sheets.map((sheet) => (
                <option key={sheet}>{sheet}</option>
              ))}
            </select>
          </label>
          <span className="muted">
            {dataFile.info.rows}행 · {dataFile.info.column_count}개 컬럼
          </span>
        </>
      )}

      {error && <p className="message message-error">{error}</p>}
      {notice && <p className="message message-ok">{notice}</p>}
      {warning && <p className="message message-warning">{warning}</p>}
    </div>
  );
}
