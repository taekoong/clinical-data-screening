"""누가 어떤 규칙·라벨을 정했고 어떤 값을 고쳤는지 받는 엑셀에 남긴다.

- Rules 시트: 지금 규칙 한 줄마다 정한 사람(Set_By)과 시각(Set_At)
- Codebook 시트: 코드 한 줄마다 정한 사람과 시각
- Variable_Labels 시트: 변수 이름에 붙인 라벨과 정한 사람, 시각
- 분석용 데이터 시트: Change_Log에 있는 수정 셀에 색을 칠하고 메모(누가·언제·수정 전 값·사유)를 단다

정한 사람은 파일을 만들 때 이전 기록과 비교해서 정한다. 이전 파일과 내용이 같은 줄은 원래 사람·시각을 두고,
바뀌었거나 새로 생긴 줄만 지금 작업자로 바꾼다. 지운 규칙은 시트에서 사라진다.
"""
import re

from openpyxl.comments import Comment
from openpyxl.styles import PatternFill

from editor import LOG_SHEET

RULES_SHEET = "Rules"
RULES_COLUMNS = ("Variable", "Rule", "Setting", "Set_By", "Set_At")
AUTHOR_COLUMNS = ("Set_By", "Set_At")
LABELS_SHEET = "Variable_Labels"
LABELS_COLUMNS = ("Variable", "Label", *AUTHOR_COLUMNS)

NUMERIC_RANGE = "숫자 범위"
ALLOWED_VALUES = "허용값"
DATE_RANGE = "날짜 기간"
ID_PATTERN = "ID 형식"
DUPLICATE_KEYS = "중복 기준"
CROSS_CHECK = "컬럼 간 조건"
ALLOW_MISSING = "결측 허용"

LIST_SEPARATOR = ", "
OPERATORS = (">=", "<=", "==", "!=", ">", "<")
CROSS_SETTING = re.compile(r"^(>=|<=|==|!=|>|<) (.*?)(?: \(설명: (.*)\))?$")
EDITED_FILL = PatternFill("solid", fgColor="FFF2CC")


def text(value):
    return "" if value is None else str(value)


def number_text(value):
    if value is None:
        return ""
    number = float(value)
    return str(int(number)) if number.is_integer() else str(number)


def range_setting(low, high, show):
    if low in (None, "") and high in (None, ""):
        return ""
    return f"{show(low)} ~ {show(high)}"


def parse_range(setting, convert):
    if not setting or "~" not in setting:
        return None, None
    low, high = (part.strip() for part in setting.split("~", 1))
    return (convert(low) if low else None), (convert(high) if high else None)


def to_number(value):
    number = float(value)
    return int(number) if number.is_integer() else number


# ---------- 규칙 ↔ Rules 시트 ----------

def rule_rows(rules):
    """규칙 JSON을 사람이 읽는 줄 (Variable, Rule, Setting)로 푼다"""
    rules = rules or {}
    rows = []
    for column, limits in (rules.get("numeric_columns") or {}).items():
        rows.append((column, NUMERIC_RANGE, range_setting(limits.get("min"), limits.get("max"), number_text)))
    for column, allowed in (rules.get("categorical_columns") or {}).items():
        rows.append((column, ALLOWED_VALUES, LIST_SEPARATOR.join(text(value) for value in allowed)))
    for column, limits in (rules.get("date_columns") or {}).items():
        rows.append((column, DATE_RANGE, range_setting(limits.get("min"), limits.get("max"), text)))
    id_rule = rules.get("id_column")
    if id_rule:
        rows.append((id_rule.get("column", ""), ID_PATTERN, id_rule.get("pattern", "")))
    if rules.get("duplicate_keys"):
        rows.append((LIST_SEPARATOR.join(rules["duplicate_keys"]), DUPLICATE_KEYS, ""))
    for check in rules.get("cross_checks") or []:
        setting = f"{check['op']} {text(check['right'])}"
        if check.get("detail"):
            setting += f" (설명: {check['detail']})"
        rows.append((check["left"], CROSS_CHECK, setting))
    for column in rules.get("allow_missing") or []:
        rows.append((column, ALLOW_MISSING, ""))
    return rows


def rules_from_rows(rows):
    """Rules 시트의 줄을 규칙 JSON으로 되돌린다 (파일을 다시 열 때 규칙을 불러오기 위해)"""
    rules = {}
    for variable, rule, setting in rows:
        variable, setting = text(variable), text(setting)
        if rule == NUMERIC_RANGE:
            low, high = parse_range(setting, to_number)
            rules.setdefault("numeric_columns", {})[variable] = {"min": low, "max": high}
        elif rule == ALLOWED_VALUES:
            rules.setdefault("categorical_columns", {})[variable] = setting.split(LIST_SEPARATOR) if setting else []
        elif rule == DATE_RANGE:
            low, high = parse_range(setting, str)
            limits = {}
            if low:
                limits["min"] = low
            if high:
                limits["max"] = high
            rules.setdefault("date_columns", {})[variable] = limits
        elif rule == ID_PATTERN:
            rules["id_column"] = {"column": variable, "pattern": setting}
        elif rule == DUPLICATE_KEYS:
            rules["duplicate_keys"] = variable.split(LIST_SEPARATOR)
        elif rule == CROSS_CHECK:
            match = CROSS_SETTING.match(setting)
            if not match:
                continue
            op, right, detail = match.groups()
            try:
                right_value = to_number(right)
            except ValueError:
                right_value = right
            check = {"left": variable, "op": op, "right": right_value}
            if detail:
                check["detail"] = detail
            rules.setdefault("cross_checks", []).append(check)
        elif rule == ALLOW_MISSING:
            rules.setdefault("allow_missing", []).append(variable)
    return rules


def sheet_rows(book, name, columns):
    """머리글이 columns로 시작하는 시트의 줄을 dict로 읽는다 (없거나 모양이 다르면 빈 목록)"""
    if name not in book.sheetnames:
        return []
    values = list(book[name].iter_rows(values_only=True))
    if not values:
        return []
    header = [text(cell) for cell in values[0]]
    if tuple(header[:len(columns)]) != tuple(columns):
        return []
    return [dict(zip(header, row)) for row in values[1:] if any(cell is not None for cell in row)]


def read_rules(book):
    rows = sheet_rows(book, RULES_SHEET, RULES_COLUMNS[:3])
    return rules_from_rows([(row["Variable"], row["Rule"], row["Setting"]) for row in rows])


# ---------- 정한 사람 ----------

def stamp(rows, previous, keys, author):
    """이전 기록에 내용이 똑같은 줄이 있으면 그 사람·시각을, 없으면 지금 작업자를 붙인다"""
    def key(row):
        return tuple(text(row.get(name)) for name in keys)

    known = {}
    for row in previous:
        known.setdefault(key(row), (row.get("Set_By"), row.get("Set_At")))
    by, at = author.get("by", ""), author.get("at", "")
    stamped = []
    for row in rows:
        old_by, old_at = known.get(key(row), (None, None))
        if old_by is None and old_at is None:
            old_by, old_at = by, at
        stamped.append({**row, "Set_By": old_by, "Set_At": old_at})
    return stamped


def write_rows(book, name, columns, rows):
    if name in book.sheetnames:
        del book[name]
    ws = book.create_sheet(name)
    ws.append(list(columns))
    for row in rows:
        ws.append([row.get(column) for column in columns])
        # 허용값·형식은 숫자처럼 보여도 입력한 글자 그대로 둔다
        for cell in ws[ws.max_row]:
            if isinstance(cell.value, str):
                cell.data_type = "s"
    return ws


def write_rules(book, rules, author):
    rows = [dict(zip(RULES_COLUMNS[:3], row)) for row in rule_rows(rules)]
    if RULES_SHEET in book.sheetnames and not rows:
        del book[RULES_SHEET]
    if not rows:
        return
    previous = sheet_rows(book, RULES_SHEET, RULES_COLUMNS[:3])
    write_rows(book, RULES_SHEET, RULES_COLUMNS, stamp(rows, previous, RULES_COLUMNS[:3], author))


# ---------- 변수 라벨 ↔ Variable_Labels 시트 ----------

def read_variable_labels(book):
    """{변수 이름: 라벨}"""
    rows = sheet_rows(book, LABELS_SHEET, LABELS_COLUMNS[:2])
    return {text(row["Variable"]): text(row["Label"]) for row in rows if row["Variable"] is not None and row["Label"]}


def write_variable_labels(book, labels, author):
    """labels에 있는 변수만 적는다. 라벨을 모두 지웠으면 시트도 지운다"""
    rows = [{"Variable": column, "Label": label} for column, label in labels.items()]
    previous = sheet_rows(book, LABELS_SHEET, LABELS_COLUMNS[:2])
    if rows:
        write_rows(book, LABELS_SHEET, LABELS_COLUMNS, stamp(rows, previous, LABELS_COLUMNS[:2], author))
    elif LABELS_SHEET in book.sheetnames:
        del book[LABELS_SHEET]


# ---------- 시트 이름과 수정 표시 ----------

def rename_sheet(book, old, new):
    """시트 이름을 바꾸고 Change_Log의 Sheet 열도 새 이름으로 맞춘다"""
    if old == new or old not in book.sheetnames:
        return
    book[old].title = new
    if LOG_SHEET in book.sheetnames:
        log = book[LOG_SHEET]
        for row in range(2, log.max_row + 1):
            if log.cell(row=row, column=2).value == old:
                log.cell(row=row, column=2, value=new)


def drop_log_rows(book, sheet):
    if LOG_SHEET not in book.sheetnames:
        return
    log = book[LOG_SHEET]
    for row in range(log.max_row, 1, -1):
        if log.cell(row=row, column=2).value == sheet:
            log.delete_rows(row)


def mark_edits(book, sheet, source_sheets):
    """Change_Log에 기록된 셀을 색칠하고, 그 셀의 수정 이력을 메모로 단다"""
    rows = sheet_rows(book, LOG_SHEET, ("Changed_At", "Sheet", "Cell"))
    history = {}
    for row in rows:
        if row.get("Sheet") in source_sheets and row.get("Cell"):
            history.setdefault(str(row["Cell"]), []).append(row)
    ws = book[sheet]
    for cell_name, edits in history.items():
        cell = ws[cell_name]
        lines = []
        for edit in edits:
            line = f"{text(edit.get('Changed_At'))} {text(edit.get('Changed_By')) or '(이름 없음)'}: "
            line += f"{text(edit.get('Before')) or '(빈칸)'} → {text(edit.get('After')) or '(빈칸)'}"
            if edit.get("Reason"):
                line += f" ({edit['Reason']})"
            lines.append(line)
        last = text(edits[-1].get("Changed_By")) or "Screening"
        comment = Comment("\n".join(lines), last)
        comment.width = 320
        comment.height = 40 + 20 * len(lines)
        cell.comment = comment
        cell.fill = EDITED_FILL
