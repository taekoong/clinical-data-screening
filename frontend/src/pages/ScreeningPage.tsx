import { useEffect, useMemo, useRef, useState } from "react";
import type { DataFile, RulesDraft } from "../App";
import { parseCell, type CellPos } from "../cells";
import DataGrid from "../components/DataGrid";
import ValueText from "../components/ValueText";
import RulesFileButton from "../components/RulesFileButton";
import RecodePanel from "../components/RecodePanel";
import type { ScreeningEngine } from "../engine/engine";
import { errorText } from "../files";
import {
  isNumericIssue,
  issueDescriber,
  issueLabel,
  REASON_PRESETS,
  SEVERITY_LABELS,
} from "../issueTypes";
import {
  columnsWithoutRange,
  countRules,
  formErrors,
  formToRules,
} from "../rulesForm";
import { codeLabel, shownNames } from "../variablesPlan";
import { saveWorkspace, savedWorkspace, screeningKey } from "../workspace";
import {
  SEVERITIES,
  type CellEdit,
  type Codebook,
  type Issue,
  type ScreeningResult,
  type Severity,
  type VariableLabels,
} from "../types";

interface Props {
  engine: ScreeningEngine;
  ready: boolean;
  dataFile: DataFile | null;
  onDataFile: (file: DataFile | null) => void;
  draft: RulesDraft;
  onDraft: (draft: RulesDraft) => void;
  onEditRules: () => void;
  onGoToExport: () => void;
  // Change_Log에 남길 작업자 이름
  worker: string;
  // 단계 표시줄에 보여 줄 진행 상태
  onStatus: (status: ScreeningStatus) => void;
  // 스크리닝 단계가 화면에 열려 있는지 (열릴 때 규칙이 바뀌었으면 다시 검사한다)
  active: boolean;
}

export interface ScreeningStatus {
  ran: boolean;
  issues: number;
  pending: number;
  // 코드 바꾸기·수정 반영 중에는 파일을 바꾸지 못하게 한다
  busy: boolean;
}

interface Run {
  file: DataFile;
  result: ScreeningResult;
  // 이 검사에 쓴 규칙 (지금 규칙과 다르면 다시 검사한다)
  rulesKey: string;
}

// 셀 주소 → 고친 값
type Edits = Record<string, string>;

export default function ScreeningPage({
  engine,
  ready,
  dataFile,
  onDataFile,
  draft,
  onDraft,
  onEditRules,
  onGoToExport,
  worker,
  onStatus,
  active,
}: Props) {
  // 새로고침 전에 고치던 값 (같은 파일일 때만 이어서 쓴다)
  const [restored] = useState(() => {
    const saved = savedWorkspace().screening;
    return saved && dataFile && saved.fileKey === screeningKey(dataFile)
      ? saved
      : undefined;
  });
  const [useRules, setUseRules] = useState(restored?.useRules ?? true);
  const [running, setRunning] = useState(false);
  const [run, setRun] = useState<Run | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [edits, setEdits] = useState<Edits>(restored?.edits ?? {});
  // 셀 주소 → 수정 사유
  const [reasons, setReasons] = useState<Edits>(restored?.reasons ?? {});
  const [applying, setApplying] = useState(false);
  const [editError, setEditError] = useState("");
  const [recoding, setRecoding] = useState(false);
  const rules = useMemo(() => formToRules(draft.form), [draft.form]);
  const ruleCount = countRules(rules);
  const pendingCount = Object.keys(edits).length;
  // 범위가 없으면 '문제 없음'이 나와도 벗어난 값이 남아 있을 수 있으므로 검사 전에 알린다
  const columns = dataFile?.info.columns ?? [];
  const names = shownNames(
    columns.map((c) => c.column),
    dataFile?.variableLabels,
  );
  const noRange = useRules
    ? columnsWithoutRange(draft.form, columns, dataFile?.variableTypes).map(
        (column) => names[column] ?? column,
      )
    : [];

  // 고치던 값과 검사 여부를 보관해 두었다가, 새로고침하면 검사를 다시 돌려 이어서 고칠 수 있게 한다
  useEffect(() => {
    const file = run?.file ?? dataFile;
    saveWorkspace({
      screening: file
        ? {
            fileKey: screeningKey(file),
            edits,
            reasons,
            ran: Boolean(run),
            useRules,
          }
        : undefined,
    });
  }, [run, dataFile, edits, reasons, useRules]);

  const issueCount = run?.result.summary.issue_count ?? 0;
  const busy = recoding || applying;
  useEffect(() => {
    onStatus({
      ran: Boolean(run),
      issues: issueCount,
      pending: pendingCount,
      busy,
    });
  }, [onStatus, run, issueCount, pendingCount, busy]);

  const resumeRun = useRef(Boolean(restored?.ran));
  useEffect(() => {
    if (!ready || !dataFile || !resumeRun.current) return;
    const timer = setTimeout(() => {
      resumeRun.current = false;
      screen(dataFile);
    }, 0);
    return () => clearTimeout(timer);
    // 엔진이 준비되면 한 번만 다시 검사한다 (screen은 매 렌더마다 새로 만들어지므로 넣지 않는다)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, dataFile]);

  // 규칙을 고치거나 데이터가 바뀐 뒤 스크리닝 단계로 오면 자동으로 다시 검사한다.
  // 반영하지 않은 수정이 있으면 사라지지 않도록 자동으로 돌리지 않고 안내만 한다.
  const rulesKey = JSON.stringify(useRules && ruleCount ? rules : null);
  const stale =
    !!dataFile &&
    (!run ||
      run.file.bytes !== dataFile.bytes ||
      run.file.info.sheet !== dataFile.info.sheet ||
      run.rulesKey !== rulesKey);
  // 같은 데이터·규칙으로 이미 시도했으면 (규칙 입력 오류 등) 다시 돌리지 않는다
  const autoTried = useRef<{
    bytes: ArrayBuffer;
    sheet: string;
    rulesKey: string;
  } | null>(null);
  const blocked = running || recoding || applying || pendingCount > 0;
  useEffect(() => {
    if (!active || !ready || !dataFile || !stale || blocked) return;
    if (resumeRun.current) return;
    const tried = autoTried.current;
    if (
      tried &&
      tried.bytes === dataFile.bytes &&
      tried.sheet === dataFile.info.sheet &&
      tried.rulesKey === rulesKey
    )
      return;
    const timer = setTimeout(() => {
      autoTried.current = {
        bytes: dataFile.bytes,
        sheet: dataFile.info.sheet,
        rulesKey,
      };
      setEditError("");
      screen(dataFile);
    }, 0);
    return () => clearTimeout(timer);
    // screen은 매 렌더마다 새로 만들어지므로 넣지 않는다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, ready, dataFile, stale, blocked, rulesKey]);

  async function screen(file: DataFile) {
    const usedRules = rulesKey;
    setRunning(true);
    setErrors([]);
    try {
      const inputErrors = useRules ? formErrors(draft.form) : [];
      if (inputErrors.length) {
        setErrors(inputErrors);
        return;
      }
      const outcome = await engine.screen(
        file.bytes,
        useRules && ruleCount ? rules : null,
        file.info.sheet,
      );
      if (outcome.ok)
        setRun({ file, result: outcome.result, rulesKey: usedRules });
      else setErrors(outcome.ruleErrors);
    } catch (e) {
      setErrors([`검사 중 오류가 발생했습니다: ${errorText(e)}`]);
    } finally {
      setRunning(false);
    }
  }

  function start() {
    if (!dataFile) return;
    if (
      pendingCount &&
      !confirm(`반영하지 않은 수정 ${pendingCount}건이 사라집니다. 계속할까요?`)
    )
      return;
    setEdits({});
    setEditError("");
    screen(dataFile);
  }

  function editCell(cell: string, value: string, original: string) {
    setEdits((current) => {
      const next = { ...current };
      if (value === original) delete next[cell];
      else next[cell] = value;
      return next;
    });
    // 원래 값으로 되돌리면 그 셀의 사유도 지운다
    if (value === original) setReason(cell, "");
  }

  function setReason(cell: string, reason: string) {
    setReasons((current) => {
      const next = { ...current };
      if (reason) next[cell] = reason;
      else delete next[cell];
      return next;
    });
  }

  function clearEdits() {
    setEdits({});
    setReasons({});
  }

  async function applyEdits(): Promise<DataFile | null> {
    if (!run) return null;
    if (!pendingCount) return run.file;
    if (!worker.trim()) {
      setEditError(
        "화면 오른쪽 위의 [작업자]에 이름을 입력해야 수정을 반영할 수 있습니다.",
      );
      return null;
    }

    setApplying(true);
    setEditError("");
    try {
      const issuesByCell = new Map<string, Set<string>>();
      for (const issue of run.result.issues) {
        if (!issuesByCell.has(issue.Cell))
          issuesByCell.set(issue.Cell, new Set());
        issuesByCell.get(issue.Cell)!.add(issue.Issue_Type);
      }
      const list: CellEdit[] = Object.entries(edits).map(([cell, value]) => ({
        cell,
        value,
        issue: [...(issuesByCell.get(cell) ?? [])].join(", "),
        reason: reasons[cell] ?? "",
      }));

      const { sheet } = run.result;
      const bytes = await engine.applyEdits(run.file.bytes, sheet, list, {
        changedBy: worker.trim(),
        fileName: run.file.name,
      });
      const file: DataFile = {
        ...run.file,
        bytes,
        info: await engine.inspect(bytes, sheet),
        variableTypes:
          dataFile?.bytes === run.file.bytes && dataFile?.info.sheet === sheet
            ? dataFile.variableTypes
            : run.file.variableTypes,
        // 검사한 뒤에 변수 설정에서 붙인 라벨도 남긴다
        variableLabels: dataFile?.variableLabels ?? run.file.variableLabels,
        editedCells: (run.file.editedCells ?? 0) + list.length,
      };

      onDataFile(file);
      setRun({ file, result: run.result, rulesKey: run.rulesKey });

      await screen(file);
      clearEdits();
      return file;
    } catch (e) {
      setEditError(`수정 내용을 반영하지 못했습니다: ${errorText(e)}`);
      return null;
    } finally {
      setApplying(false);
    }
  }

  return (
    <div className="stack">
      <section className="card">
        <h2>검사 규칙</h2>
        <div className="picker">
          <label className="inline">
            <input
              type="checkbox"
              checked={useRules}
              onChange={(e) => setUseRules(e.target.checked)}
            />
            연구별 규칙 적용
          </label>
          {useRules && (
            <>
              <span className="file-name">
                {ruleCount ? draft.name || "이름 없는 규칙" : "규칙 없음"}
              </span>
              <RulesFileButton onLoad={onDraft} />
              <button className="button button-ghost" onClick={onEditRules}>
                규칙 편집
              </button>
            </>
          )}
        </div>
        <p className="muted">
          {useRules && ruleCount
            ? `규칙 ${ruleCount}개로 검사합니다. 규칙이 없는 변수도 공통 검사(결측, 공백, 숫자 오타 등)는 받습니다.`
            : "공통 검사(결측, 공백, 숫자 오타, 표기 차이)만 실행합니다."}
        </p>
        {noRange.length > 0 && (
          <p className="message message-warning">
            <strong>
              허용 범위가 없는 연속형 변수가 {noRange.length}개 있습니다.
            </strong>{" "}
            나이 150처럼 지나치게 크거나 작은 값을 찾지 못합니다:{" "}
            {noRange.slice(0, 5).join(", ")}
            {noRange.length > 5 && ` 외 ${noRange.length - 5}개`}.{" "}
            <button className="link-button" onClick={onEditRules}>
              범위 정하기
            </button>
          </p>
        )}
      </section>

      <div>
        <button
          className="button button-primary"
          disabled={!ready || !dataFile || running || recoding}
          onClick={start}
        >
          {running ? "검사 중…" : "스크리닝 실행"}
        </button>
      </div>

      {errors.length > 0 && (
        <div className="message message-error">
          <strong>검사를 실행하지 못했습니다.</strong>
          <ul>
            {errors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        </div>
      )}

      {/* 코드를 적용하거나 파일을 바꾸면 예전 결과로 수정하지 않도록 숨긴다 */}
      {run && dataFile && dataFile.bytes !== run.file.bytes && (
        <p className="message message-warning">
          데이터가 바뀌었습니다. [스크리닝 실행]을 다시 눌러 주세요.
        </p>
      )}
      {run &&
        dataFile?.bytes === run.file.bytes &&
        run.rulesKey !== rulesKey &&
        pendingCount > 0 && (
          <p className="message message-warning">
            검사한 뒤에 규칙이 바뀌었습니다. 고친 셀을 [반영하기]하면 바뀐
            규칙으로 다시 검사합니다.
          </p>
        )}
      {run && (!dataFile || dataFile.bytes === run.file.bytes) && (
        <Results
          run={run}
          variableLabels={dataFile?.variableLabels ?? run.file.variableLabels}
          currentFile={
            dataFile?.bytes === run.file.bytes &&
            dataFile.info.sheet === run.result.sheet
              ? dataFile
              : null
          }
          engine={engine}
          onRecodeBusy={setRecoding}
          recodeDisabled={!ready}
          onRecodeApplied={async (file) => {
            onDataFile(file);
            setRun(null);
            clearEdits();
            setEditError("");
            await screen(file);
          }}
          edits={edits}
          reasons={reasons}
          onReason={setReason}
          worker={worker}
          busy={applying || running || recoding}
          editError={editError}
          onEdit={editCell}
          onDiscard={clearEdits}
          onApply={applyEdits}
          onGoToExport={onGoToExport}
        />
      )}
    </div>
  );
}

const PAGE_SIZE = 200;

interface ResultsProps {
  run: Run;
  variableLabels?: VariableLabels;
  currentFile: DataFile | null;
  engine: ScreeningEngine;
  onRecodeBusy: (busy: boolean) => void;
  recodeDisabled: boolean;
  onRecodeApplied: (file: DataFile) => Promise<void>;
  edits: Edits;
  reasons: Edits;
  onReason: (cell: string, reason: string) => void;
  worker: string;
  busy: boolean;
  editError: string;
  onEdit: (cell: string, value: string, original: string) => void;
  onDiscard: () => void;
  onApply: () => void;
  onGoToExport: () => void;
}

function Results({
  run,
  variableLabels,
  currentFile,
  engine,
  onRecodeBusy,
  recodeDisabled,
  onRecodeApplied,
  edits,
  reasons,
  onReason,
  worker,
  busy,
  editError,
  onEdit,
  onDiscard,
  onApply,
  onGoToExport,
}: ResultsProps) {
  const { result } = run;
  const pendingCount = Object.keys(edits).length;
  const editedCells = run.file.editedCells ?? 0;
  const [severities, setSeverities] = useState<Set<Severity>>(
    new Set(["ERROR", "REVIEW"]),
  );
  const [issueType, setIssueType] = useState("");
  const [column, setColumn] = useState("");
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(PAGE_SIZE);
  const [view, setView] = useState<"grid" | "list">("grid");
  const [selected, setSelected] = useState<CellPos | null>(null);
  const [bulk, setBulk] = useState<{
    column: string;
    source: string;
    bytes: ArrayBuffer;
    sheet: string;
  } | null>(null);

  const issueTypes = useMemo(
    () => [...new Set(result.issues.map((i) => i.Issue_Type))],
    [result],
  );
  const columns = useMemo(
    () => [...new Set(result.issues.map((i) => i.Column))],
    [result],
  );

  // 변수 설정에서 붙인 라벨로 보여 준다. 검사와 수정은 원래 이름으로 한다
  const names = useMemo(
    () => shownNames(result.table.columns, variableLabels),
    [result, variableLabels],
  );
  const describe = useMemo(() => issueDescriber(names), [names]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const order = { ERROR: 0, REVIEW: 1 };
    return result.issues
      .filter((i) => severities.has(i.Severity))
      .filter((i) => !issueType || i.Issue_Type === issueType)
      .filter((i) => !column || i.Column === column)
      .filter(
        (i) =>
          !q ||
          [i.Cell, i.Original_Value, describe(i)].some((t) =>
            t.toLowerCase().includes(q),
          ),
      )
      .sort(
        (a, b) =>
          order[a.Severity] - order[b.Severity] || a.Excel_Row - b.Excel_Row,
      );
  }, [result, severities, issueType, column, query, describe]);

  function toggle(severity: Severity) {
    const next = new Set(severities);
    if (next.has(severity)) next.delete(severity);
    else next.add(severity);
    setSeverities(next);
    setShown(PAGE_SIZE);
  }

  // 문제 목록에서 셀을 누르면 데이터 표로 가서 그 셀을 선택
  function showInGrid(issue: Issue) {
    setSelected(parseCell(issue.Cell));
    setView("grid");
  }

  return (
    <section className="card">
      <div className="results-header">
        <h2>
          검사 결과{" "}
          <span className="muted">
            · {run.file.name} / {result.sheet}
          </span>
        </h2>
        {editedCells > 0 && !pendingCount && (
          <div className="toolbar">
            <button className="button button-primary" onClick={onGoToExport}>
              다음: 내보내기 →
            </button>
          </div>
        )}
      </div>

      {(pendingCount > 0 || editedCells > 0) && (
        <div
          className={`edit-bar ${pendingCount > 0 ? "edit-bar-pending" : ""}`}
        >
          {pendingCount > 0 && (
            <span className="pending-count">반영 전 {pendingCount}건</span>
          )}
          <span className="grow">
            {pendingCount > 0
              ? "고친 셀이 아직 파일에 들어가지 않았습니다."
              : `이 파일에 수정 ${editedCells}건이 반영되어 있습니다.`}{" "}
            <span className="muted">
              {pendingCount > 0
                ? "[반영하기]를 누르면 파일에 넣고 다시 검사합니다."
                : "④ 내보내기에서 받는 파일의 Change_Log 시트에 수정 전·후 값이 기록됩니다."}
            </span>
          </span>
          {pendingCount > 0 && (
            <>
              <button
                className="button button-ghost"
                onClick={onDiscard}
                disabled={busy}
              >
                수정 취소
              </button>
              <button
                className="button button-primary"
                onClick={onApply}
                disabled={busy}
              >
                {busy ? "반영하는 중…" : "반영하기"}
              </button>
            </>
          )}
        </div>
      )}

      {pendingCount > 0 && !worker.trim() && (
        <p className="message message-warning">
          수정을 반영하려면 우측 상단 작업자란에 이름을 입력하세요. 수정 기록에
          누가 고쳤는지 남습니다.
        </p>
      )}
      {editError && <p className="message message-error">{editError}</p>}

      <div className="stats">
        <Stat label="검사한 행" value={result.summary.total_rows} />
        <Stat label="발견한 문제" value={result.summary.issue_count} />
        {SEVERITIES.map((s) => (
          <Stat
            key={s}
            label={SEVERITY_LABELS[s]}
            value={result.summary.by_severity[s]}
            tone={s}
          />
        ))}
      </div>

      {result.warnings.length > 0 && (
        <div className="message message-warning">
          <strong>건너뛴 검사가 있습니다.</strong>
          <ul>
            {result.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      {run.file.codebook && (
        <CodeLegend codebook={run.file.codebook} names={names} />
      )}

      <div className="segmented" role="tablist">
        <button
          role="tab"
          aria-selected={view === "grid"}
          onClick={() => setView("grid")}
        >
          데이터 표
        </button>
        <button
          role="tab"
          aria-selected={view === "list"}
          onClick={() => setView("list")}
        >
          문제 목록 {result.issues.length}
        </button>
      </div>

      {view === "grid" ? (
        <>
          {bulk &&
            currentFile &&
            bulk.bytes === currentFile.bytes &&
            bulk.sheet === currentFile.info.sheet && (
              <RecodePanel
                key={`${bulk.sheet}:${bulk.column}:${bulk.source}`}
                file={currentFile}
                engine={engine}
                column={bulk.column}
                columnName={names[bulk.column] ?? bulk.column}
                initialSource={bulk.source}
                onClose={() => setBulk(null)}
                disabled={busy || recodeDisabled || pendingCount > 0}
                pendingEdits={pendingCount > 0}
                onBusy={onRecodeBusy}
                onApplied={onRecodeApplied}
                changedBy={worker}
              />
            )}
          <DataGrid
            table={result.table}
            issues={result.issues}
            edits={edits}
            selected={selected}
            disabled={busy}
            onSelect={setSelected}
            onEdit={onEdit}
            reasons={reasons}
            onReason={onReason}
            codebook={run.file.codebook}
            names={names}
            describe={describe}
            onBulkChange={
              currentFile && !currentFile.codebook
                ? (column, source) =>
                    setBulk({
                      column,
                      source,
                      bytes: currentFile.bytes,
                      sheet: currentFile.info.sheet,
                    })
                : undefined
            }
          />
        </>
      ) : result.issues.length === 0 ? (
        <p className="message message-ok">발견된 문제가 없습니다.</p>
      ) : (
        <>
          <div className="filters">
            {SEVERITIES.map((s) => (
              <button
                key={s}
                className={`chip chip-${s} ${severities.has(s) ? "on" : ""}`}
                aria-pressed={severities.has(s)}
                onClick={() => toggle(s)}
              >
                {SEVERITY_LABELS[s]} {result.summary.by_severity[s]}
              </button>
            ))}
            <select
              value={issueType}
              onChange={(e) => setIssueType(e.target.value)}
            >
              <option value="">모든 문제 유형</option>
              {issueTypes.map((t) => (
                <option key={t} value={t}>
                  {issueLabel(t)}
                </option>
              ))}
            </select>
            <select value={column} onChange={(e) => setColumn(e.target.value)}>
              <option value="">모든 컬럼</option>
              {columns.map((c) => (
                <option key={c} value={c}>
                  {names[c] ?? c}
                </option>
              ))}
            </select>
            <input
              type="search"
              placeholder="셀, 값, 설명 검색"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          <p className="muted">
            {filtered.length}건 표시 · 셀 주소를 누르면 데이터 표에서 주변 값과
            함께 볼 수 있습니다.
          </p>
          <IssueTable
            issues={filtered.slice(0, shown)}
            edits={edits}
            disabled={busy}
            onEdit={onEdit}
            onShow={showInGrid}
            reasons={reasons}
            onReason={onReason}
            codebook={run.file.codebook}
            names={names}
            describe={describe}
          />
          {filtered.length > shown && (
            <button
              className="button button-ghost"
              onClick={() => setShown(shown + PAGE_SIZE)}
            >
              {Math.min(PAGE_SIZE, filtered.length - shown)}건 더 보기 (남은{" "}
              {filtered.length - shown}건)
            </button>
          )}
        </>
      )}
    </section>
  );
}

function Stat({
  label,
  value,
  tone,
}: {
  label: string;
  value: number;
  tone?: Severity;
}) {
  return (
    <div className={`stat ${tone ? `stat-${tone}` : ""}`}>
      <span className="stat-value">{value.toLocaleString()}</span>
      <span className="stat-label">{label}</span>
    </div>
  );
}

interface IssueTableProps {
  issues: Issue[];
  edits: Edits;
  disabled: boolean;
  onEdit: (cell: string, value: string, original: string) => void;
  onShow: (issue: Issue) => void;
  reasons: Edits;
  onReason: (cell: string, reason: string) => void;
  codebook?: Codebook;
  names: VariableLabels;
  describe: (issue: Issue) => string;
}

// 코드, 라벨, 코드로 바꾸기 전 원래 값 (앞뒤 공백이 있는 값은 따옴표로 구분)
function CodeLegend({
  codebook,
  names,
}: {
  codebook: Codebook;
  names: VariableLabels;
}) {
  return (
    <details className="code-legend">
      <summary>코드표</summary>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>변수</th>
              <th>코드</th>
              <th>라벨</th>
              <th>원래 값</th>
            </tr>
          </thead>
          <tbody>
            {Object.entries(codebook).flatMap(([column, levels]) =>
              levels.map((level, i) => (
                <tr key={`${column}:${level.code}`}>
                  <td>{i === 0 ? (names[column] ?? column) : ""}</td>
                  <td className="mono">{level.code}</td>
                  <td>{level.label}</td>
                  <td className="mono value">
                    {level.sources
                      .map((source) =>
                        source === source.trim() ? source : `"${source}"`,
                      )
                      .join(", ")}
                  </td>
                </tr>
              )),
            )}
          </tbody>
        </table>
      </div>
    </details>
  );
}

const REASON_LIST_ID = "reason-presets";

function IssueTable({
  issues,
  edits,
  disabled,
  onEdit,
  onShow,
  reasons,
  onReason,
  codebook,
  names,
  describe,
}: IssueTableProps) {
  return (
    <div className="table-wrap">
      <datalist id={REASON_LIST_ID}>
        {REASON_PRESETS.map((reason) => (
          <option key={reason} value={reason} />
        ))}
      </datalist>
      <table>
        <thead>
          <tr>
            <th>등급</th>
            <th>셀</th>
            <th>컬럼</th>
            <th>값</th>
            <th>수정값</th>
            <th>메모</th>
            <th>문제 유형</th>
            <th>설명</th>
          </tr>
        </thead>
        <tbody>
          {issues.map((issue, i) => (
            <tr key={`${issue.Cell}-${issue.Issue_Type}-${i}`}>
              <td>
                <span className={`severity severity-${issue.Severity}`}>
                  {SEVERITY_LABELS[issue.Severity]}
                </span>
              </td>
              <td className="mono">
                {issue.Excel_Row > 1 ? (
                  <button
                    className="link-button"
                    onClick={() => onShow(issue)}
                    title="데이터 표에서 보기"
                    aria-label={`${issue.Cell} 데이터 표에서 보기`}
                  >
                    {issue.Cell}
                  </button>
                ) : (
                  issue.Cell
                )}
              </td>
              <td title={issue.Column}>{names[issue.Column] ?? issue.Column}</td>
              <td className="mono value">
                <ValueText
                  value={issue.Original_Value}
                  numeric={isNumericIssue(issue.Issue_Type)}
                />
                {codeLabel(codebook, issue.Column, issue.Original_Value) && (
                  <span className="cell-label">
                    {" "}
                    ({codeLabel(codebook, issue.Column, issue.Original_Value)})
                  </span>
                )}
              </td>
              <td>
                {/* 1행은 머리글이라 고칠 수 없다 (빈 컬럼 문제) */}
                {issue.Excel_Row > 1 ? (
                  <EditCell
                    issue={issue}
                    value={edits[issue.Cell]}
                    disabled={disabled}
                    onEdit={onEdit}
                  />
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
              <td>
                {edits[issue.Cell] !== undefined ? (
                  <input
                    className="reason-input"
                    list={REASON_LIST_ID}
                    placeholder="고친 이유, 메모 등"
                    aria-label={`${issue.Cell} 메모`}
                    disabled={disabled}
                    value={reasons[issue.Cell] ?? ""}
                    onChange={(e) => onReason(issue.Cell, e.target.value)}
                  />
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
              <td>{issueLabel(issue.Issue_Type)}</td>
              <td>{describe(issue)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// 같은 셀에 문제가 여러 개면 입력칸도 여러 줄에 나오지만 값은 하나로 묶여 함께 바뀐다
function EditCell({
  issue,
  value,
  disabled,
  onEdit,
}: {
  issue: Issue;
  value: string | undefined;
  disabled: boolean;
  onEdit: (cell: string, value: string, original: string) => void;
}) {
  const edited = value !== undefined;
  const original = issue.Original_Value;

  return (
    <div className="edit-cell">
      <input
        className={`mono ${edited ? "edited" : ""}`}
        value={value ?? original}
        placeholder="(빈 값)"
        aria-label={`${issue.Cell} 수정값`}
        disabled={disabled}
        onChange={(e) => onEdit(issue.Cell, e.target.value, original)}
        onKeyDown={(e) =>
          e.key === "Escape" && onEdit(issue.Cell, original, original)
        }
      />
      {edited && (
        <button
          className="icon-button"
          aria-label={`${issue.Cell} 원래 값으로`}
          title="원래 값으로"
          disabled={disabled}
          onClick={() => onEdit(issue.Cell, original, original)}
        >
          ↺
        </button>
      )}
    </div>
  );
}
