import math
from collections import Counter
from datetime import datetime
from io import BytesIO

import pandas as pd
from openpyxl import Workbook, load_workbook

from audit import (
    LABELS_SHEET,
    RULES_SHEET,
    drop_log_rows,
    mark_edits,
    read_rules,
    read_variable_labels,
    rename_sheet,
    sheet_rows,
    stamp,
    write_rules,
    write_variable_labels,
)
from editor import LOG_SHEET, convert_value, is_date_column, open_log
from validator import cell_text, is_blank, is_numeric, parse_date

VARIABLE_TYPES = ("continuous", "categorical", "date", "identifier", "text")
CONTINUOUS_SHEET = "Continuous_Summary"
FREQUENCY_SHEET = "Frequencies"
OTHER_SHEET = "Other_Variables"
CODEBOOK_SHEET = "Codebook"
CODEBOOK_COLUMNS = ("Variable", "Code", "Label", "Source_Values")
# 순서형 변수는 Ordered 열에 Y, 누가 언제 정했는지는 Set_By·Set_At.
# 이 열들이 없는 예전 파일도 읽을 수 있도록 머리글 확인에는 앞의 4개만 쓴다
CODEBOOK_WRITE_COLUMNS = (*CODEBOOK_COLUMNS, "Ordered", "Set_By", "Set_At")
# 같은 코드 줄인지 비교할 때 쓰는 열 (내용이 같으면 처음 정한 사람을 그대로 둔다)
CODEBOOK_KEY = (*CODEBOOK_COLUMNS, "Ordered")
ANALYSIS_SHEET = "Analysis_Data"
# 받는 파일에서 코드로 바꾸기 전 원본을 보관하는 시트
ORIGINAL_SHEET = "Original_Data"
# 코드표에서 빈 칸을 가리키는 원본 값 (화면의 BLANK_SOURCE와 같은 글자)
BLANK_SOURCE = "(빈 칸)"
# 빈 칸을 채운 기록의 Change_Log Issue_Type
FILL_ISSUE = "MISSING_FILL"
SUMMARY_SHEETS = (CONTINUOUS_SHEET, FREQUENCY_SHEET, OTHER_SHEET)
# 앱이 만드는 시트. 이 밖의 첫 시트를 원본 데이터 시트로 본다
GENERATED_SHEETS = {ANALYSIS_SHEET, CODEBOOK_SHEET, LABELS_SHEET, LOG_SHEET, RULES_SHEET, *SUMMARY_SHEETS}


def read_sheet(file_bytes, sheet):
    return pd.read_excel(BytesIO(file_bytes), sheet_name=sheet, dtype=object, engine="openpyxl")


def number_or_none(value):
    """NaN이나 무한대처럼 JSON·엑셀에 쓸 수 없는 값은 None으로"""
    if value is None or not math.isfinite(value):
        return None
    return float(value)


def plain_number(value):
    """코드 값: 정수로 떨어지면 int (1.0 → 1)"""
    number = float(value)
    return int(number) if number.is_integer() else number


# 연속형 변수: 숫자로 읽히는 값만 계산에 쓰고, 숫자가 아닌 값(17O 등)은 따로 센다
def numeric_parts(series):
    filled = series[~series.map(is_blank)]
    mask = filled.map(is_numeric)
    numbers = filled[mask].map(lambda value: float(str(value).strip())).astype(float)
    invalid = filled[~mask].map(cell_text)
    return numbers, invalid


# 규칙(규칙 편집 탭과 같은 JSON)에 적힌 숫자 범위·날짜 기간. 없으면 (None, None)
def rule_limits(rules, key, column):
    limits = (rules or {}).get(key, {}).get(column) or {}
    return limits.get("min"), limits.get("max")


def outside(value, low, high):
    return (low is not None and value < low) or (high is not None and value > high)


def describe_continuous(series, low=None, high=None, exclude=False):
    numbers, invalid = numeric_parts(series)
    out_mask = numbers.map(lambda v: outside(v, low, high)).astype(bool)
    out = numbers[out_mask]
    if exclude:
        numbers = numbers[~out_mask]
    stats = {
        "range_min": low,
        "range_max": high,
        "out_of_range": int(len(out)),
        "out_of_range_examples": [plain_number(v) for v in out.drop_duplicates().sort_values().head(5)],
        "excluded": bool(exclude and len(out)),
        "valid": int(len(numbers)),
        "invalid": int(len(invalid)),
        "invalid_examples": invalid.drop_duplicates().head(5).tolist(),
        "values": numbers.tolist(),  # 화면에서 구간별 개수를 바로 보여 주기 위해 넘긴다
    }
    for name, value in {
        "mean": numbers.mean(),
        "std": numbers.std(ddof=1),
        "min": numbers.min(),
        "q1": numbers.quantile(0.25),
        "median": numbers.median(),
        "q3": numbers.quantile(0.75),
        "max": numbers.max(),
        "skewness": numbers.skew(),   # 엑셀 SKEW와 같은 표본 왜도 (3개 이상 필요)
        "kurtosis": numbers.kurt(),   # 엑셀 KURT와 같은 초과 첨도 (4개 이상 필요)
    }.items():
        stats[name] = number_or_none(value) if len(numbers) else None
    return stats

def validate_codebook(codebook):
    errors = []
    for column, levels in codebook.items():
        codes, sources = set(), set()
        for level in levels:
            code = level.get("code")
            if not is_numeric(code):
                errors.append(f"{column}: 코드는 숫자여야 합니다 ({code}).")
            elif float(code) in codes:
                errors.append(f"{column}: 코드 {code}이 중복됩니다.")
            else:
                codes.add(float(code))

            if not str(level.get("label", "")).strip():
                errors.append(f"{column}: 코드 {code}의 라벨을 입력하세요.")
            if not level.get("sources"):
                errors.append(f"{column}: 코드 {code}에 연결된 원본 값이 없습니다.")

            for source in level.get("sources", []):
                if source in sources:
                    errors.append(f"{column}: 원본 값 '{source}'이 두 코드에 들어있습니다. ")
                sources.add(source)
    return errors

# 범주형 변수: 값은 원본 그대로 센다 (" M"과 "M"은 다른 값으로 보여 줘야 표기 문제가 드러난다)
def level_sort_key(value):
    return (0, float(value), "") if is_numeric(value) else (1, 0.0, value)


def describe_categorical(series, labels=None):
    texts = series[~series.map(is_blank)].map(cell_text)
    counts = texts.value_counts()
    total = int(counts.sum())
    levels = [
        {"value": value, "count": int(counts[value]), "percent": round(counts[value] / total * 100, 1)}
        for value in sorted(counts.index, key=level_sort_key)
    ]
    if labels:
        for level in levels:
            level["label"] = labels.get(level["value"])
    return {"levels": levels}


# 날짜: 기간과 날짜로 읽히지 않는 값
def describe_date(series, first=None, last=None):
    filled = series[~series.map(is_blank)]
    dates = filled.map(parse_date)
    valid = dates.dropna()
    invalid = filled[dates.isna()].map(cell_text)
    low = pd.Timestamp(first) if first else None
    high = pd.Timestamp(last) if last else None
    out = valid[valid.map(lambda d: outside(d.normalize(), low, high)).astype(bool)]
    return {
        "range_min": first,
        "range_max": last,
        "out_of_range": int(len(out)),
        "out_of_range_examples": sorted({d.date().isoformat() for d in out})[:5],
        "valid": int(len(valid)),
        "invalid": int(len(invalid)),
        "invalid_examples": invalid.drop_duplicates().head(5).tolist(),
        "first": valid.min().date().isoformat() if len(valid) else None,
        "last": valid.max().date().isoformat() if len(valid) else None,
    }


# ID: 대상자 수와 여러 행에 나오는 ID (반복 측정이면 정상, 아니면 중복 입력)
def describe_identifier(series):
    texts = series[~series.map(is_blank)].map(cell_text)
    counts = texts.value_counts()
    repeated = counts[counts > 1]
    return {
        "unique": int(len(counts)),
        "repeated": int(len(repeated)),
        "max_rows": int(counts.max()) if len(counts) else 0,
        "repeated_examples": [{"value": value, "count": int(count)} for value, count in repeated.head(5).items()],
    }


# 자유 텍스트: 자주 나오는 값만 보여 준다
def describe_text(series):
    texts = series[~series.map(is_blank)].map(cell_text)
    counts = texts.value_counts()
    return {
        "unique": int(len(counts)),
        "top": [{"value": value, "count": int(count)} for value, count in counts.head(5).items()],
    }


DESCRIBERS = {
    "continuous": describe_continuous,
    "categorical": describe_categorical,
    "date": describe_date,
    "identifier": describe_identifier,
    "text": describe_text,
}


def describe_variables(df, variables, rules=None, exclude_out_of_range=False, labels=None):
    """variables: {컬럼: 유형} (선택한 순서대로). 유형은 VARIABLE_TYPES 중 하나
    rules: 규칙 JSON. 숫자 범위·날짜 기간 밖의 값을 세고, exclude_out_of_range면 연속형 계산에서 뺀다
    labels: {컬럼: {코드: 라벨}}. 범주형 빈도에 라벨을 붙인다"""
    results = []
    for column, kind in variables.items():
        if column not in df.columns:
            continue
        series = df[column]
        missing = int(series.map(is_blank).sum())
        base = {
            "column": column,
            "type": kind,
            "n": int(len(series)),
            "missing": missing,
            "missing_percent": round(missing / len(series) * 100, 1) if len(series) else 0.0,
        }
        if kind not in DESCRIBERS:
            raise ValueError(f"{column}: 알 수 없는 변수 유형 '{kind}'")
        if kind == "continuous":
            low, high = rule_limits(rules, "numeric_columns", column)
            details = describe_continuous(series, low, high, exclude_out_of_range)
        elif kind == "date":
            details = describe_date(series, *rule_limits(rules, "date_columns", column))
        elif kind == "categorical":
            details = describe_categorical(series, (labels or {}).get(column))
        else:
            details = DESCRIBERS[kind](series)
        results.append({**base, **details})
    return results


# 코드를 적용한 Analysis_Data를 요약할 때만 Codebook 시트의 라벨을 쓴다 (원본 시트의 값은 코드가 아니다)
def read_labels(file_bytes, sheet):
    if sheet != ANALYSIS_SHEET:
        return {}
    book = load_workbook(BytesIO(file_bytes), read_only=True)
    if CODEBOOK_SHEET not in book.sheetnames:
        return {}
    rows = list(book[CODEBOOK_SHEET].iter_rows(values_only=True))
    if not rows or tuple(rows[0][:len(CODEBOOK_COLUMNS)]) != CODEBOOK_COLUMNS:
        return {}
    labels = {}
    for variable, code, label, *_ in rows[1:]:
        labels.setdefault(str(variable), {})[cell_text(code)] = "" if label is None else str(label)
    return labels


# 분석용 엑셀을 다시 열 때 Codebook 시트에서 코드와 라벨을 되살린다 (원래 값은 ", "로 이어 저장되어 있다)
def read_codebook(file_bytes):
    book = load_workbook(BytesIO(file_bytes), read_only=True)
    raw_sheet = next((name for name in book.sheetnames if name not in GENERATED_SHEETS), None)
    codebook = {}
    found = {
        "codebook": codebook, "raw_sheet": raw_sheet, "rules": read_rules(book),
        "variable_labels": read_variable_labels(book), "missing_fill": {},
    }
    if ANALYSIS_SHEET not in book.sheetnames:
        return found
    found["missing_fill"] = fills = read_missing_fill(book)
    if CODEBOOK_SHEET not in book.sheetnames:
        return found
    rows = list(book[CODEBOOK_SHEET].iter_rows(values_only=True))
    if not rows or tuple(rows[0][:len(CODEBOOK_COLUMNS)]) != CODEBOOK_COLUMNS:
        return found

    for row in rows[1:]:
        variable, code, label, sources, ordered = (list(row) + [None] * 5)[:5]
        if variable is None or not is_numeric(code):
            continue
        level = {
            "code": plain_number(code),
            "label": "" if label is None else str(label),
            "sources": [] if sources is None else str(sources).split(", "),
        }
        if ordered == "Y":
            level["ordered"] = True
        codebook.setdefault(str(variable), []).append(level)
    # 범주형의 빈 칸은 코드표의 (빈 칸) 줄로 되살린다
    for column in codebook:
        fills.pop(column, None)
    return found


# 빈 칸에 채운 값을 Change_Log에서 되살린다 {컬럼: 채운 값}
def read_missing_fill(book):
    rows = sheet_rows(book, LOG_SHEET, ("Changed_At", "Sheet", "Cell"))
    return {
        str(row["Column"]): cell_text(row["After"])
        for row in rows
        if row.get("Sheet") == ANALYSIS_SHEET and row.get("Issue_Type") == FILL_ISSUE
    }


def describe_workbook(file_bytes, sheet, variables, rules=None, exclude_out_of_range=False):
    df = read_sheet(file_bytes, sheet)
    return describe_variables(df, variables, rules, exclude_out_of_range, read_labels(file_bytes, sheet))


# ---------- 코딩 (구간 나누기) ----------

def bin_labels(cuts, right_closed):
    def fmt(number):
        return f"{plain_number(number)}"

    if right_closed:
        first, middle, last = "{0} 이하", "{0} 초과 {1} 이하", "{0} 초과"
    else:
        first, middle, last = "{0} 미만", "{0} 이상 {1} 미만", "{0} 이상"
    labels = [first.format(fmt(cuts[0]))]
    labels += [middle.format(fmt(a), fmt(b)) for a, b in zip(cuts, cuts[1:])]
    labels.append(last.format(fmt(cuts[-1])))
    return labels


def validate_plan(df, variables, plan):
    errors = []
    existing = {str(column) for column in df.columns}
    new_columns = []

    for column, kind in variables.items():
        if kind not in VARIABLE_TYPES:
            errors.append(f"{column}: 알 수 없는 변수 유형 '{kind}'")
        if column not in existing:
            errors.append(f"{column}: 데이터에 없는 컬럼입니다.")

    def check_target(item):
        column = item.get("column")
        new_column = str(item.get("new_column", "")).strip()
        if variables.get(column) != "continuous":
            errors.append(f"{column}: 연속형으로 선택한 변수가 아닙니다.")
        if not new_column:
            errors.append(f"{column}: 새 컬럼 이름을 입력하세요.")
        elif new_column in existing:
            errors.append(f"{column}: 새 컬럼 이름 '{new_column}'이 데이터에 이미 있습니다.")
        elif new_column in new_columns:
            errors.append(f"{column}: 새 컬럼 이름 '{new_column}'이 중복됩니다.")
        new_columns.append(new_column)

    for item in plan.get("bins", []):
        check_target(item)
        cuts, codes = item.get("cuts", []), item.get("codes", [])
        column = item.get("column")
        if not cuts or not all(is_numeric(cut) for cut in cuts):
            errors.append(f"{column}: 구간 기준값은 숫자로 하나 이상 입력하세요.")
        elif any(float(a) >= float(b) for a, b in zip(cuts, cuts[1:])):
            errors.append(f"{column}: 구간 기준값은 작은 값부터 겹치지 않게 입력하세요.")
        elif len(codes) != len(cuts) + 1 or not all(is_numeric(code) for code in codes):
            errors.append(f"{column}: 구간마다 숫자 코드를 입력하세요.")
        elif len({float(code) for code in codes}) != len(codes):
            errors.append(f"{column}: 구간 코드가 중복됩니다.")

    return errors


def code_bins(series, item, low=None, high=None):
    cuts = [float(cut) for cut in item["cuts"]]
    codes = [plain_number(code) for code in item["codes"]]
    right_closed = bool(item.get("right_closed", False))
    # 범위 밖 값을 요약에서 뺀 경우 코드도 빈칸으로 둔다 (low/high는 그때만 넘어온다)
    numbers = pd.Series(
        [float(str(v).strip()) if not is_blank(v) and is_numeric(v) else math.nan for v in series],
        index=series.index,
    )
    numbers[numbers.map(lambda v: not math.isnan(v) and outside(v, low, high)).astype(bool)] = math.nan
    groups = pd.cut(numbers, bins=[-math.inf, *cuts, math.inf], right=right_closed, labels=False)
    coded = groups.map(lambda g: None if pd.isna(g) else codes[int(g)])
    codebook = [
        {"Code": code, "Label": label}
        for code, label in zip(codes, bin_labels(cuts, right_closed))
    ]
    return coded, codebook


def apply_codebook(series, levels):
    mapping = {
        source: plain_number(level["code"])
        for level in levels
        for source in level["sources"]
    }

    def convert(value):
        if is_blank(value):
            return None
        return mapping.get(cell_text(value), value)
    return series.map(convert)

def build_coding(df, plan, rules=None, exclude_out_of_range=False):
    """구간 컬럼 값과 코드북 줄을 만든다. 숫자가 아닌 값은 빈칸으로 두고 개수를 알려 준다."""
    columns, codebook, warnings = {}, [], []
    for item in plan.get("bins", []):
        series = df[item["column"]]
        limits = rule_limits(rules, "numeric_columns", item["column"]) if exclude_out_of_range else (None, None)
        coded, book = code_bins(series, item, *limits)
        new_column = item["new_column"].strip()
        columns[new_column] = coded
        codebook += [
            # 구간은 원래 순서가 있으므로 순서형으로 기록한다
            {"Variable": new_column, "Code": row["Code"], "Label": row["Label"],
             "Source_Values": f"{item['column']} 구간", "Ordered": "Y"}
            for row in book
        ]

        uncoded = int((coded.isna() & ~series.map(is_blank)).sum())
        if uncoded:
            warnings.append(f"{new_column}: 숫자가 아닌 값 {uncoded}개는 빈칸으로 두었습니다.")
    return columns, codebook, warnings


# ---------- 엑셀로 내보내기 ----------

def range_text(low, high):
    if low is None and high is None:
        return ""
    return f"{'' if low is None else low} ~ {'' if high is None else high}"


def clean_labels(labels, columns):
    """데이터에 있는 변수의 비어 있지 않은 라벨만, 데이터의 열 순서대로"""
    labels = {column: str(label).strip() for column, label in (labels or {}).items()}
    return {str(column): labels[str(column)] for column in columns if labels.get(str(column))}


def shown_names(columns, labels):
    """요약표와 받는 파일의 머리글에 보일 이름. 라벨이 있으면 라벨만, 다른 변수와 겹치면 구분되도록 원래 이름을 붙인다
    (화면의 shownNames와 같은 규칙)"""
    names = {column: labels.get(column, column) for column in columns}
    counts = Counter(names.values())
    return {
        column: f"{name} ({column})" if counts[name] > 1 and name != column else name
        for column, name in names.items()
    }


def rename_headers(ws, names):
    """names: {지금 머리글: 새 머리글}. 서로 이름을 바꾸는 경우도 있으므로 한 번에 바꾼다"""
    for cell in ws[1]:
        name = names.get(str(cell.value))
        if name is not None and name != cell.value:
            cell.value = name
            cell.data_type = "s"
    # 엑셀 표(Ctrl+T)로 만든 데이터는 표가 기억하는 열 이름도 머리글과 같아야 파일이 깨지지 않는다
    for table in ws.tables.values():
        for column in table.tableColumns:
            column.name = names.get(column.name, column.name)


def restore_headers(file_bytes):
    """받은 파일을 다시 열 때 라벨로 바꿔 둔 Analysis_Data의 머리글을 원래 변수 이름으로 되돌린다
    (규칙·코드표·Change_Log가 원래 이름을 쓴다)"""
    book = load_workbook(BytesIO(file_bytes))
    labels = read_variable_labels(book)
    if not labels or ANALYSIS_SHEET not in book.sheetnames:
        return file_bytes
    ws = book[ANALYSIS_SHEET]
    headers = {str(cell.value) for cell in ws[1]}
    names = {}
    for column, label in labels.items():
        header = next((name for name in (f"{label} ({column})", label) if name in headers), None)
        if header:
            names[header] = column
    rename_headers(ws, names)

    buffer = BytesIO()
    book.save(buffer)
    return buffer.getvalue()


def summary_frames(stats, variable_labels=None):
    names = shown_names([s["column"] for s in stats], variable_labels or {})
    continuous = [
        {
            "Variable": names[s["column"]], "N": s["n"], "Missing": s["missing"], "Missing_%": s["missing_percent"],
            "Non_Numeric": s["invalid"],
            # 연구자가 정한 범위와 그 밖의 값 (Excluded=True면 아래 통계에서 뺐다)
            "Allowed_Range": range_text(s["range_min"], s["range_max"]),
            "Out_of_Range": s["out_of_range"], "Excluded": s["excluded"], "Valid": s["valid"],
            "Mean": s["mean"], "SD": s["std"], "Median": s["median"], "Q1": s["q1"], "Q3": s["q3"],
            "Min": s["min"], "Max": s["max"], "Skewness": s["skewness"], "Kurtosis": s["kurtosis"],
        }
        for s in stats if s["type"] == "continuous"
    ]
    frequencies = []
    for s in stats:
        if s["type"] != "categorical":
            continue
        # 코드로 바꾼 값은 라벨로 보여 주고, 코드가 없는 값(오류값 등)은 원래 값 그대로 둔다
        frequencies += [
            {
                "Variable": names[s["column"]], "Value": level.get("label") or level["value"],
                "Count": level["count"], "Percent": level["percent"],
            }
            for level in s["levels"]
        ]
        frequencies.append({"Variable": names[s["column"]], "Value": "(결측)", "Count": s["missing"], "Percent": None})
    type_names = {"date": "날짜", "identifier": "ID", "text": "텍스트"}
    other = []
    for s in stats:
        if s["type"] not in type_names:
            continue
        if s["type"] == "date":
            detail = f"{s['first']} ~ {s['last']}, 날짜 아님 {s['invalid']}개"
            if s["range_min"] or s["range_max"]:
                detail += f", 기간({range_text(s['range_min'], s['range_max'])}) 밖 {s['out_of_range']}개"
        elif s["type"] == "identifier":
            detail = f"고유 {s['unique']}개, 여러 행에 나오는 ID {s['repeated']}개 (최대 {s['max_rows']}행)"
        else:
            detail = f"고유 {s['unique']}개"
        other.append({
            "Variable": names[s["column"]], "Type": type_names[s["type"]], "N": s["n"],
            "Missing": s["missing"], "Missing_%": s["missing_percent"], "Detail": detail,
        })
    return pd.DataFrame(continuous), pd.DataFrame(frequencies), pd.DataFrame(other)


def write_frame(book, name, frame):
    if name in book.sheetnames:
        del book[name]
    ws = book.create_sheet(name)
    ws.append(list(frame.columns))
    for row in frame.itertuples(index=False):
        ws.append([None if isinstance(v, float) and math.isnan(v) else v for v in row])


# 구간 코드를 더해도 변수 설정에서 정한 코드와 라벨이 사라지지 않도록 합친다
def merge_codebook(book, rows, author=None):
    previous = sheet_rows(book, CODEBOOK_SHEET, CODEBOOK_COLUMNS)
    replaced = {row["Variable"] for row in rows}
    kept = [row for row in previous if row.get("Variable") not in replaced]
    write_codebook(book, kept + stamp(rows, previous, CODEBOOK_KEY, author or {}))


def write_codebook(book, rows):
    write_frame(book, CODEBOOK_SHEET, pd.DataFrame(
        [{column: row.get(column) for column in CODEBOOK_WRITE_COLUMNS} for row in rows],
        columns=list(CODEBOOK_WRITE_COLUMNS),
    ))


def export_variables(file_bytes, sheet, variables, plan, include_data=True, rules=None, exclude_out_of_range=False,
                     author=None, raw_sheet=None, variable_labels=None):
    """include_data=True: 분석용 파일. 스크리닝이 끝난 데이터는 Analysis_Data, 코드로 바꾸기 전 원본은
    Original_Data 시트로 두고, 구간 컬럼·코드표·변수 라벨·규칙(Rules)과 정한 사람, 수정 셀 표시를 더한다.
    include_data=False: 요약 시트만 담은 파일
    variable_labels: {컬럼: 라벨}. Analysis_Data의 머리글에 라벨을 쓴다 (다시 열 때 restore_headers로 되돌린다)"""
    df = read_sheet(file_bytes, sheet)
    plan = plan or {}
    errors = validate_plan(df, variables, plan)
    if errors:
        raise ValueError("\n".join(errors))
    variable_labels = clean_labels(variable_labels, df.columns)
    if include_data:
        return export_data(file_bytes, sheet, df, plan, rules, exclude_out_of_range, author or {}, raw_sheet,
                           variable_labels)

    labels = read_labels(file_bytes, sheet)
    stats = describe_variables(df, variables, rules, exclude_out_of_range, labels)
    continuous, frequencies, other = summary_frames(stats, variable_labels)
    book = Workbook()
    book.remove(book.active)
    if not continuous.empty:
        write_frame(book, CONTINUOUS_SHEET, continuous)
    if not frequencies.empty:
        write_frame(book, FREQUENCY_SHEET, frequencies)
    if not other.empty:
        write_frame(book, OTHER_SHEET, other)
    if not book.sheetnames:
        raise ValueError("요약할 변수를 선택하세요.")

    buffer = BytesIO()
    book.save(buffer)
    return buffer.getvalue()


def export_data(file_bytes, sheet, df, plan, rules, exclude_out_of_range, author, raw_sheet, variable_labels):
    book = load_workbook(BytesIO(file_bytes))
    for name in SUMMARY_SHEETS:  # 예전 버전이 넣었던 요약 시트
        if name in book.sheetnames:
            del book[name]

    if sheet == ANALYSIS_SHEET:
        raw_sheet = raw_sheet or next((name for name in book.sheetnames if name not in GENERATED_SHEETS), None)
        if raw_sheet:
            rename_sheet(book, raw_sheet, ORIGINAL_SHEET)
    else:
        # 코드를 쓰지 않으면 지금 시트가 곧 분석용 데이터다. 예전에 코드로 바꿨다가 되돌린 흔적은 지운다
        if ANALYSIS_SHEET in book.sheetnames:
            del book[ANALYSIS_SHEET]
            drop_log_rows(book, ANALYSIS_SHEET)
        if CODEBOOK_SHEET in book.sheetnames:
            del book[CODEBOOK_SHEET]

    ws = book[sheet]
    columns, codebook, _ = build_coding(df, plan, rules, exclude_out_of_range)
    # pandas의 i번째 행 = 엑셀 i+2행 (1행은 머리글)
    for name, values in columns.items():
        col = ws.max_column + 1
        ws.cell(row=1, column=col, value=name)
        for i, value in enumerate(values):
            ws.cell(row=i + 2, column=col, value=value)
    if codebook:
        merge_codebook(book, codebook, author)

    rename_headers(ws, shown_names([*map(str, df.columns), *columns], variable_labels))
    rename_sheet(book, sheet, ANALYSIS_SHEET)
    mark_edits(book, ANALYSIS_SHEET, {ANALYSIS_SHEET, ORIGINAL_SHEET})
    write_variable_labels(book, variable_labels, author)
    write_rules(book, rules, author)

    buffer = BytesIO()
    book.save(buffer)
    return buffer.getvalue()


def fill_missing(book, ws, df, fills, author, file_name):
    """fills: {컬럼: 채울 값(글자)}. 빈 칸을 채우고 칸마다 Change_Log에 남긴다"""
    columns = [str(column) for column in df.columns]
    blank = df.map(is_blank)
    empty_rows = blank.all(axis=1)  # 통째로 빈 줄은 대상자가 아니므로 채우지 않는다
    log = None
    for column, value in fills.items():
        col = columns.index(column) + 1
        value = convert_value(value, None, is_date_column(ws, col, set()))
        for i in df.index[blank.iloc[:, col - 1] & ~empty_rows]:
            cell = ws.cell(row=i + 2, column=col)
            if cell.data_type == "f":  # 계산된 값이 저장되지 않아 비어 보이는 수식
                continue
            before = cell.value
            cell.value = value
            if isinstance(value, datetime):
                cell.number_format = "yyyy-mm-dd"
            elif isinstance(value, str):
                cell.data_type = "s"  # '='로 시작해도 수식이 아니라 글자로
            log = log or open_log(book)
            log.append([
                author.get("at", ""), ws.title, cell.coordinate, column, cell_text(before), cell_text(value),
                FILL_ISSUE, author.get("by", ""), file_name, "빈 칸 채우기",
            ])
            log.cell(row=log.max_row, column=6).data_type = "s"


def export_analysis(file_bytes, sheet, codebook, author=None, missing_fill=None, file_name=""):
    """원본 시트를 복사한 Analysis_Data에 코드를 입히고 빈 칸을 채운다
    missing_fill: {컬럼: 채울 값}. 범주형은 코드표에서 (빈 칸)에 정한 코드로 채운다"""
    errors = validate_codebook(codebook)
    df = read_sheet(file_bytes, sheet)
    columns = [str(column) for column in df.columns]
    fills = {column: str(value).strip() for column, value in (missing_fill or {}).items() if str(value).strip()}
    errors += [f"{column}: 데이터에 없는 컬럼입니다." for column in fills if column not in columns]
    for column, levels in codebook.items():
        for level in levels:
            if BLANK_SOURCE in level.get("sources", []):
                fills[column] = str(level["code"])
    if not codebook and not fills:
        errors.append("코드를 입력한 범주형 변수나 빈 칸에 채울 값이 없습니다.")
    if errors:
        raise ValueError("\n".join(errors))

    book = load_workbook(BytesIO(file_bytes))
    previous = sheet_rows(book, CODEBOOK_SHEET, CODEBOOK_COLUMNS)
    # 코드 없이 받은 파일은 데이터 시트 이름이 Analysis_Data이므로, 원본 보관용 이름으로 바꾼 뒤 코드를 입힌다
    if sheet == ANALYSIS_SHEET:
        rename_sheet(book, ANALYSIS_SHEET, ORIGINAL_SHEET)
        sheet = ORIGINAL_SHEET
    if ANALYSIS_SHEET in book.sheetnames:
        del book[ANALYSIS_SHEET]
    ws = book.copy_worksheet(book[sheet])
    ws.title = ANALYSIS_SHEET

    # 다시 만들면 Analysis_Data에서 고친 값이 사라지므로 그 수정 기록도 지운다
    drop_log_rows(book, ANALYSIS_SHEET)

    rows = []
    for column, levels in codebook.items():
        col = columns.index(column) + 1
        for i, value in enumerate(apply_codebook(df[column], levels)):
            ws.cell(row=i + 2, column=col, value=None if pd.isna(value) else value)
        ordered = "Y" if any(level.get("ordered") for level in levels) else None
        for level in sorted(levels, key=lambda item: float(item["code"])):
            rows.append({
                "Variable": column,
                "Code": plain_number(level["code"]),
                "Label": level["label"],
                "Source_Values": ", ".join(level["sources"]),
                "Ordered": ordered,
            })
    if rows:
        write_codebook(book, stamp(rows, previous, CODEBOOK_KEY, author or {}))
    elif CODEBOOK_SHEET in book.sheetnames:
        del book[CODEBOOK_SHEET]
    fill_missing(book, ws, df, fills, author or {}, file_name)

    buffer = BytesIO()
    book.save(buffer)
    return buffer.getvalue()


def r_text(text):
    escaped = str(text).replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")
    return f'"{escaped}"'


def r_column(column):
    return "df$`" + column.replace("`", "\\`") + "`"


def build_r_script(file_name, codebook, sheet=ANALYSIS_SHEET, variable_labels=None, columns=None):
    """columns: 받는 파일의 모든 열 (원래 이름). 겹치는 라벨의 머리글을 파일과 똑같이 만들 때 쓴다"""
    columns = columns or list(dict.fromkeys([*codebook, *(variable_labels or {})]))
    variable_labels = clean_labels(variable_labels, columns)
    renamed = {header: column for column, header in shown_names(columns, variable_labels).items() if header != column}
    lines = [
        "# 엑셀 파일과 같은 폴더에서 실행하세요.",
        '# Windows: source("이_파일.R", encoding = "UTF-8")',
        "library(readxl)",
        f'df <- read_excel({r_text(file_name)}, sheet = {r_text(sheet)})',
        "",
    ]
    if renamed:
        lines += [
            "# 엑셀의 머리글(변수 라벨)을 원래 변수 이름으로 바꿉니다",
            f"headers <- c({', '.join(r_text(header) for header in renamed)})",
            f"names(df)[match(headers, names(df))] <- c({', '.join(r_text(column) for column in renamed.values())})",
            "",
        ]
    for column, levels in codebook.items():
        levels = sorted(levels, key=lambda item: float(item["code"]))
        codes = ", ".join(str(plain_number(level["code"])) for level in levels)
        labels = ", ".join(r_text(level["label"]) for level in levels)
        name = r_column(column)
        # 순서형은 코드가 작은 값부터 순서대로 (예: 학사 < 석사 < 박사)
        ordered = ", ordered = TRUE" if any(level.get("ordered") for level in levels) else ""
        lines.append(f"{name} <- factor({name}, levels = c({codes}), labels = c({labels}){ordered})")
    if variable_labels:
        # factor()가 열의 속성을 지우므로 변수 라벨은 맨 뒤에 붙인다
        lines += ["", "# 변수 라벨 (RStudio 표, gtsummary, table1 등에서 변수 이름 대신 보입니다)"]
        lines += [f'attr({r_column(column)}, "label") <- {r_text(label)}'
                  for column, label in variable_labels.items()]
    return "\n".join(lines) + "\n"
