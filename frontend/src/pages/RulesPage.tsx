import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { AutoSave, DataFile, RulesDraft } from "../App";
import Help from "../components/Help";
import RulesFileButton from "../components/RulesFileButton";
import type { ScreeningEngine } from "../engine/engine";
import { downloadBlob, errorText } from "../files";
import {
  draftFromWorkbook,
  emptyForm,
  formErrors,
  formToRules,
  getRange,
  missingColumns,
  OPERATORS,
  patternFromExample,
  rulesToForm,
  setAllowed,
  setDateRule,
  setRange,
  type RulesForm,
} from "../rulesForm";
import type {
  CodeLevel,
  ColumnProfile,
  Rules,
  VariableLabels,
  VariableType,
} from "../types";
import { inferredType, shownNames, TYPE_LABELS } from "../variablesPlan";
import exampleRulesJson from "../../../data/study_rules.json?raw";

interface Props {
  engine: ScreeningEngine;
  ready: boolean;
  dataFile: DataFile | null;
  draft: RulesDraft;
  onDraft: (draft: RulesDraft) => void;
  autoSave: AutoSave;
  onStartScreening: () => void;
}

const COLUMN_LIST_ID = "rule-columns";

// 데이터를 불러오면 변수 유형별 탭으로 규칙을 정한다 (텍스트 변수는 규칙이 없어 탭을 두지 않는다)
type RuleTab = "continuous" | "categorical" | "date" | "identifier" | "common";
const TYPE_TABS: { key: Exclude<RuleTab, "common">; help: string }[] = [
  {
    key: "continuous",
    help: "최소~최대를 벗어나면 '허용 범위 밖'으로 표시합니다. 비워 두면 범위를 검사하지 않습니다.",
  },
  {
    key: "categorical",
    help: "허용값 외의 값은 '허용되지 않는 값'으로 표시합니다. 허용값이 없으면 검사하지 않습니다.",
  },
  {
    key: "date",
    help: "[검사]를 켜면 날짜로 읽을 수 없는 값을 '오류'로, 기간 밖의 날짜를 '확인 필요'로 표시합니다.",
  },
  {
    key: "identifier",
    help: "ID가 형식(정규식)에 맞지 않으면 '오류'로 표시합니다. 예시 ID를 넣으면 형식을 자동으로 만들어 줍니다.",
  },
];

// 규칙 종류와 그 규칙이 맞는 변수 유형 (유형을 바꾸면 남은 규칙을 알려 준다)
const RULE_KINDS = [
  { kind: "numeric", label: "숫자 범위", type: "continuous" },
  { kind: "categorical", label: "범주형 허용값", type: "categorical" },
  { kind: "dates", label: "날짜 규칙", type: "date" },
] as const;

export default function RulesPage({
  engine,
  ready,
  dataFile,
  draft,
  onDraft,
  autoSave,
  onStartScreening,
}: Props) {
  const { form } = draft;
  const rules = useMemo(() => formToRules(form), [form]);
  const [ruleErrors, setRuleErrors] = useState<string[]>([]);

  const profiles = useMemo(
    () => new Map((dataFile?.info.columns ?? []).map((c) => [c.column, c])),
    [dataFile],
  );
  const columns = [...profiles.keys()];
  // 화면에는 변수 설정에서 붙인 라벨로 보여 주고, 규칙에는 원래 이름을 저장한다
  const names = useMemo(
    () => shownNames([...profiles.keys()], dataFile?.variableLabels),
    [profiles, dataFile?.variableLabels],
  );
  const nameOf = (column: string) => names[column] ?? column;
  const [tab, setTab] = useState<RuleTab>("continuous");
  const [query, setQuery] = useState("");

  const typeOf = (p: ColumnProfile): VariableType =>
    dataFile?.variableTypes?.[p.column] ?? inferredType(p);
  const ofType = (type: VariableType) =>
    (dataFile?.info.columns ?? []).filter((p) => typeOf(p) === type);
  // 라벨과 원래 이름 어느 쪽으로도 찾는다
  const matches = (p: ColumnProfile) =>
    [p.column, nameOf(p.column)].some((name) =>
      name.toLowerCase().includes(query.trim().toLowerCase()),
    );
  const hasRule = (kind: "numeric" | "categorical" | "dates", column: string) =>
    form[kind].some((r) => r.column.trim() === column);

  // 입력이 멈추면 Python 규칙 검증을 돌린다 (스크리닝 때와 같은 검증)
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      engine
        .validateRules(rules)
        .then((errors) => !cancelled && setRuleErrors(errors))
        .catch(
          (e) =>
            !cancelled && setRuleErrors([`규칙 검증 실패: ${errorText(e)}`]),
        );
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [engine, ready, rules]);

  const errors = [...formErrors(form), ...ruleErrors].map((e) =>
    labelError(e, names),
  );
  const missing = dataFile ? missingColumns(rules, columns) : [];

  // 데이터에 있는데 지금 유형과 맞지 않는 규칙 (예: 범주형으로 바꾼 Age에 남은 숫자 범위)
  const stray = dataFile
    ? RULE_KINDS.flatMap(({ kind, label, type }) =>
        form[kind]
          .map((row, index) => ({
            kind,
            label,
            index,
            column: row.column.trim(),
            expected: type,
          }))
          .filter(
            (r) =>
              profiles.has(r.column) &&
              typeOf(profiles.get(r.column)!) !== r.expected,
          ),
      )
    : [];

  function setForm(next: RulesForm) {
    onDraft({ ...draft, form: next });
  }

  function update(change: (next: RulesForm) => void) {
    const next = structuredClone(form);
    change(next);
    onDraft({ ...draft, form: next });
  }

  function replace(name: string, next: RulesForm) {
    if (
      Object.keys(rules).length &&
      !confirm("지금 편집 중인 규칙을 바꿉니다. 계속할까요?")
    )
      return;
    onDraft({ name, form: next });
  }

  function exportFile() {
    const json = JSON.stringify(rules, null, 2) + "\n";
    downloadBlob(
      new Blob([json], { type: "application/json" }),
      `${draft.name.trim() || "study_rules"}.json`,
    );
  }

  return (
    <div className="stack">
      <section className="card">
        <div className="toolbar">
          <label className="inline grow">
            규칙 이름
            <input
              value={draft.name}
              placeholder="예: 고혈압_2상_baseline"
              onChange={(e) => onDraft({ ...draft, name: e.target.value })}
            />
          </label>
          <button
            className="button button-ghost"
            onClick={() => replace("", emptyForm())}
          >
            새로 만들기
          </button>
          <RulesFileButton
            onLoad={(loaded) => replace(loaded.name, loaded.form)}
          />
          <button
            className="button button-ghost"
            onClick={() =>
              replace(
                "study_rules",
                rulesToForm(JSON.parse(exampleRulesJson) as Rules),
              )
            }
          >
            예시 규칙
          </button>
          <button
            className="button"
            onClick={exportFile}
            disabled={errors.length > 0}
          >
            ⬇ 규칙 파일로 내보내기
          </button>
          <Help label="규칙 파일이란">
            규칙은 이 브라우저에 자동 저장됩니다. 다른 PC나 다른 연구자와 함께
            쓰려면 [규칙 파일로 내보내기]로 받은 JSON 파일을 공유하고, 받은
            쪽에서 [규칙 파일 불러오기]로 엽니다.
          </Help>
        </div>

        <SaveStatus
          autoSave={autoSave}
          hasErrors={errors.length > 0}
          onStartScreening={onStartScreening}
        />

      </section>

      <section className="card">
        <h2>참고할 데이터</h2>
        <p className="muted">
          {dataFile
            ? `${dataFile.name}의 컬럼 목록과 관측값을 보면서 규칙을 만들 수 있습니다.`
            : "위에서 데이터 파일을 올리면 컬럼 목록과 관측값을 보면서 규칙을 만들 수 있습니다."}
        </p>
        {dataFile && (
          <button
            className="button button-ghost"
            onClick={() =>
              replace(
                draft.name,
                draftFromWorkbook(dataFile.info, dataFile.codebook),
              )
            }
          >
            이 데이터로 규칙 초안 만들기
          </button>
        )}
        <datalist id={COLUMN_LIST_ID}>
          {columns.map((c) => (
            <option key={c} value={nameOf(c)}>
              {nameOf(c) === c ? undefined : c}
            </option>
          ))}
        </datalist>
      </section>

      {(errors.length > 0 || missing.length > 0) && (
        <div
          className={`message ${errors.length ? "message-error" : "message-warning"}`}
        >
          <ul>
            {errors.map((e) => (
              <li key={e}>{e}</li>
            ))}
            {missing.map((c) => (
              <li key={c}>
                컬럼 '{c}'이 불러온 데이터에 없습니다. 이 데이터에서는 해당
                검사를 건너뜁니다.
              </li>
            ))}
          </ul>
        </div>
      )}

      {stray.length > 0 && (
        <div className="message message-warning">
          <strong>변수 유형과 맞지 않는 규칙이 있습니다.</strong> 변수 설정에서
          유형을 확인하거나, 필요 없으면 지우세요.
          <ul>
            {stray.map((r) => (
              <li key={`${r.kind}:${r.column}`}>
                {nameOf(r.column)}: {r.label} (지금 유형:{" "}
                {TYPE_LABELS[typeOf(profiles.get(r.column)!)]}){" "}
                <button
                  className="link-button"
                  onClick={() =>
                    update((f) => void f[r.kind].splice(r.index, 1))
                  }
                >
                  규칙 지우기
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {dataFile ? (
        <section className="card">
          <div className="section-header">
            <div className="segmented" role="tablist">
              {TYPE_TABS.map(({ key }) => {
                const list = ofType(key);
                const done =
                  key === "identifier"
                    ? list.filter((p) => form.id.column.trim() === p.column)
                        .length
                    : list.filter((p) =>
                        hasRule(
                          key === "continuous"
                            ? "numeric"
                            : key === "date"
                              ? "dates"
                              : "categorical",
                          p.column,
                        ),
                      ).length;
                return (
                  <button
                    key={key}
                    role="tab"
                    aria-selected={tab === key}
                    onClick={() => setTab(key)}
                  >
                    {TYPE_LABELS[key]}{" "}
                    <span
                      className="muted"
                      title={`${list.length}개 변수 중 ${done}개에 규칙을 정했습니다`}
                    >
                      {list.length ? `${done}/${list.length}` : 0}
                    </span>
                  </button>
                );
              })}
              <button
                role="tab"
                aria-selected={tab === "common"}
                onClick={() => setTab("common")}
              >
                공통 규칙
              </button>
            </div>
            {(tab === "continuous" ||
              tab === "categorical" ||
              tab === "date") && (
              <input
                type="search"
                placeholder="변수 이름 검색"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            )}
          </div>

          {tab !== "common" && (
            <p className="muted">
              {TYPE_TABS.find((t) => t.key === tab)!.help}
            </p>
          )}

          {tab !== "common" && ofType(tab).length === 0 && (
            <p className="muted">{TYPE_LABELS[tab]} 변수가 없습니다.</p>
          )}

          {tab === "continuous" && (
            <div className="rule-rows">
              {ofType("continuous")
                .filter(matches)
                .map((p) => {
                  const range = getRange(form, "numeric", p.column);
                  const empty = !range.min.trim() && !range.max.trim();
                  return (
                    <div className="rule-row" key={p.column}>
                      <span className="rule-name" title={p.column}>
                        {nameOf(p.column)}
                        {form.allowMissing.includes(p.column) && (
                          <span className="muted small"> · 결측 허용</span>
                        )}
                      </span>
                      <input
                        className="narrow"
                        inputMode="decimal"
                        placeholder="최소"
                        aria-label={`${nameOf(p.column)} 최소`}
                        value={range.min}
                        onChange={(e) =>
                          setForm(
                            setRange(
                              form,
                              "numeric",
                              p.column,
                              e.target.value,
                              range.max,
                            ),
                          )
                        }
                      />
                      <span>~</span>
                      <input
                        className="narrow"
                        inputMode="decimal"
                        placeholder="최대"
                        aria-label={`${nameOf(p.column)} 최대`}
                        value={range.max}
                        onChange={(e) =>
                          setForm(
                            setRange(
                              form,
                              "numeric",
                              p.column,
                              range.min,
                              e.target.value,
                            ),
                          )
                        }
                      />
                      <Observed profile={p} />
                      {empty && (
                        <span className="muted small">⚠ 검사 안 함</span>
                      )}
                    </div>
                  );
                })}
            </div>
          )}

          {tab === "categorical" && (
            <div className="rule-rows">
              {ofType("categorical")
                .filter(matches)
                .map((p) => {
                  const allowed =
                    form.categorical.find((r) => r.column.trim() === p.column)
                      ?.allowed ?? [];
                  return (
                    <div className="rule-row" key={p.column}>
                      <span className="rule-name" title={p.column}>
                        {nameOf(p.column)}
                        {!allowed.length && (
                          <span className="muted small"> ⚠ 검사 안 함</span>
                        )}
                        {form.allowMissing.includes(p.column) && (
                          <span className="muted small"> · 결측 허용</span>
                        )}
                      </span>
                      <AllowedValues
                        values={allowed}
                        observed={p.values}
                        levels={dataFile.codebook?.[p.column]}
                        onChange={(values) =>
                          setForm(setAllowed(form, p.column, values))
                        }
                      />
                    </div>
                  );
                })}
            </div>
          )}

          {tab === "date" && (
            <div className="rule-rows">
              {ofType("date")
                .filter(matches)
                .map((p) => {
                  const row = form.dates.find(
                    (r) => r.column.trim() === p.column,
                  );
                  const limits = (min: string, max: string) =>
                    setForm(setDateRule(form, p.column, { min, max }));
                  return (
                    <div className="rule-row" key={p.column}>
                      <span className="rule-name" title={p.column}>
                        {nameOf(p.column)}
                        {form.allowMissing.includes(p.column) && (
                          <span className="muted small"> · 결측 허용</span>
                        )}
                      </span>
                      <label className="inline">
                        <input
                          type="checkbox"
                          checked={!!row}
                          onChange={(e) =>
                            setForm(
                              setDateRule(
                                form,
                                p.column,
                                e.target.checked ? { min: "", max: "" } : null,
                              ),
                            )
                          }
                        />
                        검사
                      </label>
                      <input
                        type="date"
                        aria-label={`${nameOf(p.column)} 시작일`}
                        value={row?.min ?? ""}
                        onChange={(e) => limits(e.target.value, row?.max ?? "")}
                      />
                      <span>~</span>
                      <input
                        type="date"
                        aria-label={`${nameOf(p.column)} 종료일`}
                        value={row?.max ?? ""}
                        onChange={(e) => limits(row?.min ?? "", e.target.value)}
                      />
                      <Observed profile={p} />
                      {!row && (
                        <span className="muted small">⚠ 검사 안 함</span>
                      )}
                    </div>
                  );
                })}
            </div>
          )}

          {tab === "identifier" && (
            <div className="rule-rows">
              {ofType("identifier").length > 0 && (
                <div className="chips">
                  <span className="muted small">ID 변수:</span>
                  {ofType("identifier").map((p) => (
                    <button
                      key={p.column}
                      title={p.column}
                      className={`chip ${form.id.column.trim() === p.column ? "on" : ""}`}
                      onClick={() =>
                        update((f) => {
                          f.id.column = p.column;
                          // 형식이 비어 있으면 데이터의 첫 ID로 형식을 만들어 둔다 (예: SUBJ-001 → ^SUBJ-\d{3}$)
                          if (!f.id.pattern.trim() && p.examples?.[0])
                            f.id.pattern = patternFromExample(p.examples[0]);
                        })
                      }
                    >
                      {nameOf(p.column)}
                    </button>
                  ))}
                </div>
              )}
              <div className="rule-row">
                <ColumnInput
                  names={names}
                  value={form.id.column}
                  onChange={(v) => update((f) => void (f.id.column = v))}
                />
                <input
                  className="mono grow"
                  placeholder="^SUBJ-\d{3}$"
                  value={form.id.pattern}
                  onChange={(e) =>
                    update((f) => void (f.id.pattern = e.target.value))
                  }
                />
              </div>
              <PatternTester
                pattern={form.id.pattern}
                examples={profiles.get(form.id.column)?.examples}
                onPattern={(p) => update((f) => void (f.id.pattern = p))}
              />
            </div>
          )}

          {tab === "common" && (
            <>
              <h3>중복 레코드</h3>
              <p className="muted">
                고른 변수의 값이 모두 같은 행을 중복으로 표시합니다. 예: 대상자
                ID + 방문을 고르면 같은 사람의 같은 방문이 두 번 있는 행.
              </p>
              <div className="chips">
                {form.duplicateKeys.map((key, i) => (
                  <span className="chip on" key={key} title={key}>
                    {nameOf(key)}
                    <button
                      aria-label={`${nameOf(key)} 빼기`}
                      onClick={() =>
                        update((f) => void f.duplicateKeys.splice(i, 1))
                      }
                    >
                      ×
                    </button>
                  </span>
                ))}
                <AddColumn
                  names={names}
                  exclude={form.duplicateKeys}
                  onAdd={(column) =>
                    update((f) => void f.duplicateKeys.push(column))
                  }
                />
              </div>
              <div className="section-header">
                <h3>컬럼 간 조건</h3>
                <button
                  className="button button-ghost"
                  onClick={() =>
                    update(
                      (f) =>
                        void f.cross.push({
                          left: "",
                          op: ">",
                          right: "",
                          detail: "",
                        }),
                    )
                  }
                >
                  + 추가
                </button>
              </div>
              <p className="muted">
                한 행 안에서 두 값의 관계를 검사합니다. 오른쪽에는 컬럼 이름이나
                숫자를 넣을 수 있습니다. 예: SBP &gt; DBP
              </p>
              <div className="rule-rows">
                {form.cross.map((row, i) => (
                  <div className="rule-row" key={i}>
                    <ColumnInput
                      names={names}
                      value={row.left}
                      onChange={(v) =>
                        update((f) => void (f.cross[i].left = v))
                      }
                    />
                    <select
                      className="narrow"
                      value={row.op}
                      onChange={(e) =>
                        update((f) => void (f.cross[i].op = e.target.value))
                      }
                    >
                      {OPERATORS.map((op) => (
                        <option key={op}>{op}</option>
                      ))}
                    </select>
                    <ColumnInput
                      names={names}
                      value={row.right}
                      placeholder="컬럼 또는 숫자"
                      onChange={(v) =>
                        update((f) => void (f.cross[i].right = v))
                      }
                    />
                    <input
                      className="grow"
                      placeholder="결과에 보일 설명 (선택)"
                      value={row.detail}
                      onChange={(e) =>
                        update((f) => void (f.cross[i].detail = e.target.value))
                      }
                    />
                    <RemoveButton
                      onClick={() => update((f) => void f.cross.splice(i, 1))}
                    />
                  </div>
                ))}
              </div>
            </>
          )}
        </section>
      ) : (
        <>
          <Section
            title="숫자 범위"
            help="값이 최소~최대를 벗어나면 '허용 범위 밖'으로, 숫자가 아니면 '숫자 변환 불가'로 표시합니다. 임상적으로 가능한 범위를 입력하세요."
            onAdd={() =>
              update(
                (f) => void f.numeric.push({ column: "", min: "", max: "" }),
              )
            }
          >
            {form.numeric.map((row, i) => (
              <div className="rule-row" key={i}>
                <ColumnInput
                  value={row.column}
                  onChange={(v) =>
                    update((f) => void (f.numeric[i].column = v))
                  }
                />
                <input
                  className="narrow"
                  inputMode="decimal"
                  placeholder="최소"
                  value={row.min}
                  onChange={(e) =>
                    update((f) => void (f.numeric[i].min = e.target.value))
                  }
                />
                <span>~</span>
                <input
                  className="narrow"
                  inputMode="decimal"
                  placeholder="최대"
                  value={row.max}
                  onChange={(e) =>
                    update((f) => void (f.numeric[i].max = e.target.value))
                  }
                />
                <Observed profile={profiles.get(row.column)} />
                <RemoveButton
                  onClick={() => update((f) => void f.numeric.splice(i, 1))}
                />
              </div>
            ))}
          </Section>

          <Section
            title="범주형 허용값"
            help="허용값 외의 값은 '허용되지 않는 값'으로, 대소문자나 Male/Yes처럼 표기만 다른 값은 '표기 차이'로 표시합니다."
            onAdd={() =>
              update(
                (f) => void f.categorical.push({ column: "", allowed: [] }),
              )
            }
          >
            {form.categorical.map((row, i) => (
              <div className="rule-row" key={i}>
                <ColumnInput
                  value={row.column}
                  onChange={(v) =>
                    update((f) => void (f.categorical[i].column = v))
                  }
                />
                <AllowedValues
                  values={row.allowed}
                  observed={profiles.get(row.column)?.values}
                  onChange={(values) =>
                    update((f) => void (f.categorical[i].allowed = values))
                  }
                />
                <RemoveButton
                  onClick={() => update((f) => void f.categorical.splice(i, 1))}
                />
              </div>
            ))}
          </Section>

          <Section
            title="대상자 ID 형식"
            help="ID가 형식(정규식)에 맞지 않으면 '오류'로 표시합니다. 예시 ID를 넣으면 형식을 자동으로 만들어 줍니다."
          >
            <div className="rule-row">
              <ColumnInput
                value={form.id.column}
                onChange={(v) => update((f) => void (f.id.column = v))}
              />
              <input
                className="mono grow"
                placeholder="^SUBJ-\d{3}$"
                value={form.id.pattern}
                onChange={(e) =>
                  update((f) => void (f.id.pattern = e.target.value))
                }
              />
            </div>
            <PatternTester
              pattern={form.id.pattern}
              examples={profiles.get(form.id.column)?.examples}
              onPattern={(p) => update((f) => void (f.id.pattern = p))}
            />
          </Section>

          <Section
            title="중복 레코드"
            help="고른 변수의 값이 모두 같은 행을 중복으로 표시합니다. 예: 대상자 ID + 방문을 고르면 같은 사람의 같은 방문이 두 번 있는 행."
          >
            <div className="chips">
              {form.duplicateKeys.map((key, i) => (
                <span className="chip on" key={key}>
                  {key}
                  <button
                    aria-label={`${key} 빼기`}
                    onClick={() =>
                      update((f) => void f.duplicateKeys.splice(i, 1))
                    }
                  >
                    ×
                  </button>
                </span>
              ))}
              <AddColumn
                exclude={form.duplicateKeys}
                onAdd={(column) =>
                  update((f) => void f.duplicateKeys.push(column))
                }
              />
            </div>
          </Section>

          <Section
            title="날짜"
            help="날짜로 읽을 수 없는 값은 '오류', 연구 기간 밖의 날짜는 '확인 필요'로 표시합니다. 기간은 비워 두면 형식만 검사합니다."
            onAdd={() =>
              update((f) => void f.dates.push({ column: "", min: "", max: "" }))
            }
          >
            {form.dates.map((row, i) => (
              <div className="rule-row" key={i}>
                <ColumnInput
                  value={row.column}
                  onChange={(v) => update((f) => void (f.dates[i].column = v))}
                />
                <input
                  type="date"
                  value={row.min}
                  onChange={(e) =>
                    update((f) => void (f.dates[i].min = e.target.value))
                  }
                />
                <span>~</span>
                <input
                  type="date"
                  value={row.max}
                  onChange={(e) =>
                    update((f) => void (f.dates[i].max = e.target.value))
                  }
                />
                <Observed profile={profiles.get(row.column)} />
                <RemoveButton
                  onClick={() => update((f) => void f.dates.splice(i, 1))}
                />
              </div>
            ))}
          </Section>

          <Section
            title="컬럼 간 조건"
            help="한 행 안에서 두 값의 관계를 검사합니다. 오른쪽에는 컬럼 이름이나 숫자를 넣을 수 있습니다. 예: SBP > DBP"
            onAdd={() =>
              update(
                (f) =>
                  void f.cross.push({
                    left: "",
                    op: ">",
                    right: "",
                    detail: "",
                  }),
              )
            }
          >
            {form.cross.map((row, i) => (
              <div className="rule-row" key={i}>
                <ColumnInput
                  value={row.left}
                  onChange={(v) => update((f) => void (f.cross[i].left = v))}
                />
                <select
                  className="narrow"
                  value={row.op}
                  onChange={(e) =>
                    update((f) => void (f.cross[i].op = e.target.value))
                  }
                >
                  {OPERATORS.map((op) => (
                    <option key={op}>{op}</option>
                  ))}
                </select>
                <ColumnInput
                  value={row.right}
                  placeholder="컬럼 또는 숫자"
                  onChange={(v) => update((f) => void (f.cross[i].right = v))}
                />
                <input
                  className="grow"
                  placeholder="결과에 보일 설명 (선택)"
                  value={row.detail}
                  onChange={(e) =>
                    update((f) => void (f.cross[i].detail = e.target.value))
                  }
                />
                <RemoveButton
                  onClick={() => update((f) => void f.cross.splice(i, 1))}
                />
              </div>
            ))}
          </Section>
        </>
      )}

      <details className="card">
        <summary>규칙 JSON 미리 보기</summary>
        <pre>{JSON.stringify(rules, null, 2)}</pre>
      </details>
    </div>
  );
}

// 규칙이 언제 저장·적용되는지 헷갈리지 않도록 상태를 항상 보여 준다
function SaveStatus({
  autoSave,
  hasErrors,
  onStartScreening,
}: {
  autoSave: AutoSave;
  hasErrors: boolean;
  onStartScreening: () => void;
}) {
  if (autoSave?.state === "failed") {
    return (
      <div className="message message-warning save-status">
        <span className="grow">
          <strong>이 브라우저에 자동 저장할 수 없습니다.</strong> (개인정보 보호
          모드 등) 편집한 규칙은 지금 스크리닝에는 적용되지만, 새로고침하면
          사라지니 [규칙 파일로 내보내기]로 저장해 두세요.
        </span>
      </div>
    );
  }

  if (hasErrors) {
    return (
      <div className="message message-warning save-status">
        <span className="grow">
          <strong>편집 내용은 자동 저장되었습니다.</strong> 아래 오류를 고쳐야
          이 규칙으로 스크리닝을 실행할 수 있습니다.
        </span>
      </div>
    );
  }

  const time =
    autoSave?.state === "saved"
      ? autoSave.at.toLocaleTimeString("ko-KR")
      : null;
  return (
    <div className="message message-ok save-status">
      <span className="grow">
        <strong>✓ 자동 저장됨{time && ` · ${time}`}</strong> 편집한 규칙은 이
        브라우저에 저장되고 [스크리닝] 단계에 바로 적용됩니다. 따로 저장 버튼을
        누르지 않아도 됩니다.
      </span>
      <button className="button" onClick={onStartScreening}>
        이 규칙으로 스크리닝 →
      </button>
    </div>
  );
}

function Section({
  title,
  help,
  onAdd,
  children,
}: {
  title: string;
  help: string;
  onAdd?: () => void;
  children: ReactNode;
}) {
  return (
    <section className="card">
      <div className="section-header">
        <h2>{title}</h2>
        {onAdd && (
          <button className="button button-ghost" onClick={onAdd}>
            + 추가
          </button>
        )}
      </div>
      <p className="muted">{help}</p>
      <div className="rule-rows">{children}</div>
    </section>
  );
}

const RULE_PATHS = ["numeric_columns", "categorical_columns", "date_columns"];

// 오류 문구에 들어 있는 변수 이름('SBP', numeric_columns.SBP)을 라벨로 바꾼다
function labelError(error: string, names: VariableLabels) {
  for (const [column, name] of Object.entries(names)) {
    if (name === column) continue;
    if (error.includes(`'${column}'`))
      return error.replace(`'${column}'`, () => `'${name}'`);
    for (const path of RULE_PATHS) {
      const where = `${path}.${column}`;
      if ([":", ".min:", ".max:"].some((end) => error.startsWith(where + end)))
        return `${path}.${name}${error.slice(where.length)}`;
    }
  }
  return error;
}

// 입력한 글자가 화면에 보이는 이름(라벨)이면 원래 변수 이름으로 바꾼다. 원래 이름을 적어도 된다
function columnOf(text: string, names: VariableLabels) {
  const shown = text.trim();
  return Object.keys(names).find((column) => names[column] === shown) ?? text;
}

function ColumnInput({
  value,
  onChange,
  placeholder = "컬럼",
  names = {},
}: {
  value: string;
  names?: VariableLabels;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  // 입력하는 동안에는 적은 글자를 그대로 두고, 칸을 벗어나면 라벨로 보여 준다
  const [typing, setTyping] = useState<string | null>(null);
  return (
    <input
      className="column-input"
      list={COLUMN_LIST_ID}
      placeholder={placeholder}
      title={names[value] ? value : undefined}
      value={typing ?? names[value] ?? value}
      onChange={(e) => {
        setTyping(e.target.value);
        onChange(columnOf(e.target.value, names));
      }}
      onBlur={() => setTyping(null)}
    />
  );
}

function RemoveButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      className="icon-button"
      aria-label="삭제"
      title="삭제"
      onClick={onClick}
    >
      ×
    </button>
  );
}

function Observed({ profile }: { profile?: ColumnProfile }) {
  if (!profile || profile.min === undefined) return null;
  return (
    <span className="muted small">
      관측 {profile.min} ~ {profile.max}
      {profile.invalid ? ` · 읽을 수 없는 값 ${profile.invalid}개` : ""}
    </span>
  );
}

function AllowedValues({
  values,
  observed,
  levels,
  onChange,
}: {
  values: string[];
  observed?: Record<string, number>;
  // 코드를 적용한 변수의 코드와 라벨. 있으면 데이터의 값 대신 코드를 제안한다 (오류 값이 제안되지 않도록)
  levels?: CodeLevel[];
  onChange: (values: string[]) => void;
}) {
  const [input, setInput] = useState("");
  const labelOf = (value: string) =>
    levels?.find((level) => String(level.code) === value)?.label;
  const suggestions: [string, string | number][] = levels
    ? levels.map((level) => [String(level.code), level.label])
    : Object.entries(observed ?? {});
  const remaining = suggestions.filter(([value]) => !values.includes(value));

  function add(text: string) {
    const items = text
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t && !values.includes(t));
    if (items.length) onChange([...values, ...items]);
    setInput("");
  }

  return (
    <div className="allowed">
      <div className="chips">
        {values.map((value) => (
          <span className="chip on" key={value}>
            {value}
            {labelOf(value) && <span className="muted">{labelOf(value)}</span>}
            <button
              aria-label={`${value} 빼기`}
              onClick={() => onChange(values.filter((v) => v !== value))}
            >
              ×
            </button>
          </span>
        ))}
        <input
          className="narrow"
          placeholder="값 입력 후 Enter"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === ",") {
              e.preventDefault();
              add(input);
            }
          }}
          onBlur={() => input && add(input)}
        />
      </div>
      {remaining.length > 0 && (
        <div className="chips suggestions">
          <span className="muted small">
            {levels ? "코드:" : "데이터의 값:"}
          </span>
          {remaining.map(([value, detail]) => (
            <button
              className="chip"
              key={value}
              onClick={() => onChange([...values, value])}
            >
              + {value} <span className="muted">{detail}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function AddColumn({
  exclude,
  onAdd,
  names = {},
}: {
  exclude: string[];
  names?: VariableLabels;
  onAdd: (column: string) => void;
}) {
  const [value, setValue] = useState("");

  function submit() {
    const column = columnOf(value, names).trim();
    if (column && !exclude.includes(column)) onAdd(column);
    setValue("");
  }

  return (
    <input
      className="column-input"
      list={COLUMN_LIST_ID}
      placeholder="컬럼 추가 후 Enter"
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          submit();
        }
      }}
      onBlur={submit}
    />
  );
}

function PatternTester({
  pattern,
  examples,
  onPattern,
}: {
  pattern: string;
  examples?: string[];
  onPattern: (pattern: string) => void;
}) {
  const [sample, setSample] = useState("");

  const regex = useMemo(() => {
    try {
      return pattern ? new RegExp(pattern) : null;
    } catch {
      return null;
    }
  }, [pattern]);

  // Python fullmatch와 같게: 문자열 전체가 맞아야 통과
  const test = (text: string) => {
    if (!regex) return null;
    const match = text.trim().match(regex);
    return !!match && match[0] === text.trim();
  };
  const result = sample ? test(sample) : null;

  return (
    <div className="rule-row">
      <input
        className="column-input mono"
        placeholder="ID 예시로 확인 (예: SUBJ-001)"
        value={sample}
        onChange={(e) => setSample(e.target.value)}
      />
      {result !== null && (
        <span className={result ? "text-ok" : "text-error"}>
          {result ? "형식에 맞음" : "형식에 맞지 않음"}
        </span>
      )}
      {sample.trim() && (
        <button
          className="button button-ghost"
          onClick={() => onPattern(patternFromExample(sample))}
        >
          이 예시로 형식 만들기
        </button>
      )}
      {examples && examples.length > 0 && (
        <span className="muted small">
          데이터 예: {examples.slice(0, 3).join(", ")}
        </span>
      )}
    </div>
  );
}
