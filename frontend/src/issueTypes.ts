import type { Issue, VariableLabels } from "./types";

export const ISSUE_LABELS: Record<string, string> = {
  EMPTY_COLUMN: "빈 컬럼",
  MISSING_VALUE: "결측값",
  EXTRA_WHITESPACE: "앞뒤 공백",
  SUSPECTED_TYPO: "숫자 컬럼의 문자",
  INVALID_NUMERIC_VALUE: "숫자 변환 불가",
  OUT_OF_RANGE: "허용 범위 밖",
  INVALID_CATEGORY: "허용되지 않는 값",
  CATEGORY_VARIANT: "표기 차이",
  INVALID_ID_FORMAT: "ID 형식 오류",
  DUPLICATE_RECORD: "중복 레코드",
  INVALID_DATE: "날짜 변환 불가",
  DATE_OUT_OF_PERIOD: "연구 기간 밖",
  CROSS_CHECK_FAILED: "컬럼 간 조건 위반",
};

export const SEVERITY_LABELS = {
  ERROR: "오류",
  REVIEW: "확인 필요",
} as const;

export const issueLabel = (code: string) => ISSUE_LABELS[code] ?? code;

// Int 열에 문자열 들어간 경우 강조를 위해 표시
const NUMERIC_ISSUES = new Set(["SUSPECTED_TYPO", "INVALID_NUMERIC_VALUE"]);

export const isNumericIssue = (code: string) => NUMERIC_ISSUES.has(code);

// 셀을 고칠 때 눌러서 넣는 자주 쓰는 수정 사유
export const REASON_PRESETS = ["오타 수정", "원자료(CRF) 확인", "단위 변환", "연구자 확인"];

// 중복·컬럼 간 조건의 설명에는 변수 이름이 들어 있으므로 라벨로 바꿔 보여 준다
// (names: 변수 이름 → 화면에 보일 이름)
const NAMED_ISSUES = new Set(["DUPLICATE_RECORD", "CROSS_CHECK_FAILED"]);

export function issueDescriber(names: VariableLabels) {
  if (Object.keys(names).every((column) => names[column] === column))
    return (issue: Issue) => issue.Description;
  // 짧은 이름이 긴 이름의 일부(SBP diff의 SBP)를 바꾸지 않도록 모든 변수를 긴 이름부터 찾는다
  const columns = Object.keys(names)
    .sort((a, b) => b.length - a.length)
    .map((column) => column.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:${columns.join("|")})(?![\\p{L}\\p{N}_])`,
    "gu",
  );
  return (issue: Issue) =>
    NAMED_ISSUES.has(issue.Issue_Type)
      ? issue.Description.replace(pattern, (column) => names[column])
      : issue.Description;
}
