import json
import sys
from datetime import datetime
from io import BytesIO
from pathlib import Path

import pandas as pd
import pytest

BASE_DIR = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(BASE_DIR / "backend" / "src"))

from openpyxl import Workbook, load_workbook  # noqa: E402

from editor import LOG_SHEET, apply_edits, convert_value  # noqa: E402
from inspector import inspect_workbook  # noqa: E402
from rules import validate_rules  # noqa: E402
from screening import RulesError, run_screening  # noqa: E402

TEST_FILE = BASE_DIR / "data" / "test_all_checks.xlsx"
RULES_FILE = BASE_DIR / "data" / "study_rules.json"


@pytest.fixture
def rules():
    return json.loads(RULES_FILE.read_text(encoding="utf-8"))


def test_planted_issues_match_expected(rules):
    result = run_screening(TEST_FILE.read_bytes(), rules)
    expected = pd.read_excel(TEST_FILE, sheet_name="Expected_Issues", dtype=str)

    actual = set(zip(result["issues"]["Cell"], result["issues"]["Issue_Type"]))
    assert actual == set(zip(expected["Cell"], expected["Expected_Issue"]))
    assert result["warnings"] == []


def test_report_contains_all_sheets(rules):
    result = run_screening(TEST_FILE.read_bytes(), rules)
    book = pd.ExcelFile(pd.io.common.BytesIO(result["report"]))
    assert book.sheet_names == ["Summary", "Issues", "Rules", "Raw_Data"]


def test_missing_rule_column_warns(rules):
    rules["date_columns"] = {"Visit_date": {"min": "2026-09-01"}}
    result = run_screening(TEST_FILE.read_bytes(), rules)
    assert any("Visit_date" in w for w in result["warnings"])


@pytest.mark.parametrize("broken, message", [
    ({"numeric_columns": {"Age": {"min": 18}}}, "min과 max"),
    ({"numeric_columns": {"Age": {"min": 100, "max": 18}}}, "보다 큽니다"),
    ({"cross_checks": [{"left": "SBP", "op": "=>", "right": "DBP"}]}, "연산자"),
    ({"id_column": {"column": "Subject_ID", "pattern": "SUBJ-("}}, "정규식"),
    ({"date_columns": {"Visit_Date": {"min": "2026-13-01"}}}, "날짜 형식"),
    ({"categorical_column": {"Sex": ["M", "F"]}}, "알 수 없는 항목"),
])
def test_invalid_rules_are_rejected(broken, message):
    assert any(message in e for e in validate_rules(broken))
    with pytest.raises(RulesError):
        run_screening(TEST_FILE.read_bytes(), broken)


def test_inspect_suggests_column_types():
    info = inspect_workbook(TEST_FILE.read_bytes())
    types = {c["column"]: c["type"] for c in info["columns"]}

    assert info["sheets"] == ["Raw_Data", "Expected_Issues"]
    assert types["SBP"] == "numeric"
    assert types["Visit_Date"] == "date"
    assert types["Sex"] == "categorical"
    assert types["Notes"] == "empty"


def test_inspect_reads_dates_only_when_needed(monkeypatch):
    import inspector
    import pandas as pd

    parsed = []
    original = inspector.parse_date
    monkeypatch.setattr(inspector, "parse_date", lambda value: parsed.append(value) or original(value))
    df = pd.DataFrame({
        "Lab": [str(i / 10) for i in range(100)],  # 숫자 열은 날짜로 읽어 보지 않는다
        "Memo": [f"메모 {i}" for i in range(100)],  # 날짜가 아닌 것이 분명해지면 멈춘다
        "Visit": ["2026-01-01"] * 80 + ["미정"] * 20,  # 80%가 날짜면 날짜 열이고, 같은 값은 한 번만 읽는다
    }, dtype=object)
    profiles = {c["column"]: c for c in inspector.inspect_columns(df)}

    assert {name: c["type"] for name, c in profiles.items()} == {"Lab": "numeric", "Memo": "text", "Visit": "date"}
    assert profiles["Visit"]["invalid"] == 20
    assert len(parsed) == 21 + 2


def test_edits_fix_issues_and_are_logged(rules):
    edits = [
        {"cell": "G5", "value": "170", "issue": "SUSPECTED_TYPO"},
        {"cell": "H4", "value": "72.5", "issue": "EXTRA_WHITESPACE"},
        {"cell": "C20", "value": "2026-10-01", "issue": "DATE_OUT_OF_PERIOD"},
    ]
    edited = apply_edits(TEST_FILE.read_bytes(), "Raw_Data", edits, "2026-10-23 10:00:00")

    fixed_cells = {e["cell"] for e in edits}
    before = run_screening(TEST_FILE.read_bytes(), rules)["issues"]
    after = run_screening(edited, rules)["issues"]
    assert fixed_cells <= set(before["Cell"])
    assert not fixed_cells & set(after["Cell"])
    assert len(after) == len(before) - len(edits)

    book = load_workbook(BytesIO(edited))
    assert book.sheetnames == ["Raw_Data", "Expected_Issues", LOG_SHEET]
    assert book["Raw_Data"]["G5"].value == 170
    assert book["Raw_Data"]["C20"].value == "2026-10-01"

    log = [list(row) for row in book[LOG_SHEET].iter_rows(min_row=2, values_only=True)]
    assert log[0][:7] == ["2026-10-23 10:00:00", "Raw_Data", "G5", "Height_cm", "17O", "170", "SUSPECTED_TYPO"]
    assert [row[2] for row in log] == ["G5", "H4", "C20"]


def test_edits_append_to_existing_log():
    first = apply_edits(TEST_FILE.read_bytes(), "Raw_Data", [{"cell": "G5", "value": "170"}])
    second = apply_edits(first, "Raw_Data", [{"cell": "I7", "value": "150"}])

    log = load_workbook(BytesIO(second))[LOG_SHEET]
    assert [row[2] for row in log.iter_rows(min_row=2, values_only=True)] == ["G5", "I7"]


def test_header_row_cannot_be_edited():
    with pytest.raises(ValueError, match="머리글"):
        apply_edits(TEST_FILE.read_bytes(), "Raw_Data", [{"cell": "N1", "value": "x"}])


@pytest.mark.parametrize("text, before, expected", [
    ("120", "12O", 120),
    ("72.5", " 72.5", 72.5),
    ("-3", None, -3),
    ("001", "01", "001"),
    ("SUBJ-016", "subj-016", "SUBJ-016"),
    ("", "x", None),
    ("2026-10-01", datetime(2026, 12, 1), datetime(2026, 10, 1)),
    ("2026-10-01", "2027-03-01", "2026-10-01"),
])
def test_convert_value(text, before, expected):
    assert convert_value(text, before) == expected


def test_table_matches_issue_cells(rules):
    result = run_screening(TEST_FILE.read_bytes(), rules)
    table = result["table"]

    assert len(table["rows"]) == result["summary"]["total_rows"]
    assert table["columns"][6] == "Height_cm"
    # 문제 셀 G5 = 7번째 컬럼, 엑셀 5행 = rows[3]
    assert table["rows"][3][6] == "17O"
    for issue in result["issues"].itertuples():
        if issue.Excel_Row > 1:
            col = table["columns"].index(issue.Column)
            assert table["rows"][issue.Excel_Row - 2][col] == issue.Original_Value


def test_allow_missing_skips_blank_cells(rules):
    data = TEST_FILE.read_bytes()
    before = run_screening(data, rules)["issues"]
    assert "K3" in set(before.loc[before["Issue_Type"] == "MISSING_VALUE", "Cell"])

    after = run_screening(data, {**rules, "allow_missing": ["Heart_Rate"]})["issues"]
    assert "K3" not in set(after["Cell"])
    assert len(after) == len(before) - 1


def test_allow_missing_must_be_column_list():
    assert any("allow_missing" in e for e in validate_rules({"allow_missing": "Heart_Rate"}))


def test_log_records_who_which_file_and_why():
    edits = [
        {"cell": "G5", "value": "170", "issue": "SUSPECTED_TYPO", "reason": " 원자료(CRF) 확인 "},
        {"cell": "H4", "value": "72.5", "issue": "EXTRA_WHITESPACE"},
    ]
    edited = apply_edits(TEST_FILE.read_bytes(), "Raw_Data", edits, "2026-11-20 14:00:00", "이태경", "test_all_checks.xlsx")

    rows = list(load_workbook(BytesIO(edited))[LOG_SHEET].values)
    assert rows[0][-3:] == ("Changed_By", "File", "Reason")
    assert rows[1][-3:] == ("이태경", "test_all_checks.xlsx", "원자료(CRF) 확인")
    # 사유를 비워 두면 빈칸
    assert rows[2][-1] in (None, "")


def test_old_log_gets_new_columns_added():
    book = load_workbook(BytesIO(TEST_FILE.read_bytes()))
    old = book.create_sheet(LOG_SHEET)
    old.append(["Changed_At", "Sheet", "Cell", "Column", "Before", "After", "Issue_Type"])
    old.append(["2026-10-01 09:00:00", "Raw_Data", "H4", "Weight_kg", " 72.5", "72.5", "EXTRA_WHITESPACE"])
    buffer = BytesIO()
    book.save(buffer)

    edited = apply_edits(buffer.getvalue(), "Raw_Data", [{"cell": "G5", "value": "170", "reason": "오타"}], None, "홍길동", "a.xlsx")
    rows = list(load_workbook(BytesIO(edited))[LOG_SHEET].values)
    assert rows[0][-3:] == ("Changed_By", "File", "Reason")
    assert rows[1][7:] == (None, None, None)
    assert rows[2][-3:] == ("홍길동", "a.xlsx", "오타")


def date_workbook():
    book = Workbook()
    ws = book.active
    ws.title = "Data"
    ws.append(["ID", "Visit_Date", "Notes"])
    ws.append(["001", datetime(2026, 1, 5), "메모"])
    ws.append(["002", "2026-13-02", None])  # 날짜 열 안의 틀린 글자
    ws.append(["003", datetime(2026, 2, 1), None])
    output = BytesIO()
    book.save(output)
    return output.getvalue()


def test_fixed_text_in_date_column_is_saved_as_date():
    edits = [{"cell": "B3", "value": "2025-12-02"}, {"cell": "C2", "value": "2025-12-02"}]
    book = load_workbook(BytesIO(apply_edits(date_workbook(), "Data", edits)))
    cell = book["Data"]["B3"]

    assert cell.value == datetime(2025, 12, 2)
    assert cell.number_format == "yyyy-mm-dd"
    # 날짜 열이 아니면 입력한 글자 그대로
    assert book["Data"]["C2"].value == "2025-12-02"
    # 수정 기록에는 시각 없이 남긴다
    log = list(book[LOG_SHEET].values)
    assert log[1][4:6] == ("2026-13-02", "2025-12-02")
