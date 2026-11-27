from io import BytesIO
from pathlib import Path
import sys

from openpyxl import Workbook, load_workbook

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from audit import rule_rows, rules_from_rows  # noqa: E402
from editor import apply_edits  # noqa: E402
from variables import export_analysis, export_variables, read_codebook  # noqa: E402

A = {"by": "A", "at": "2026-11-20 14:03"}
B = {"by": "B", "at": "2026-11-21 10:12"}
VARIABLES = {"Age": "continuous", "Sex": "categorical"}
CODEBOOK = {"Sex": [{"code": 1, "label": "남", "sources": ["M"]}, {"code": 0, "label": "여", "sources": ["F"]}]}
RULES = {
    "numeric_columns": {"Age": {"min": 18, "max": 100.5}},
    "categorical_columns": {"Sex": ["M", "F"]},
    "date_columns": {"Visit_Date": {"min": "2026-01-01"}, "End_Date": {}},
    "id_column": {"column": "ID", "pattern": "^\\d{3}$"},
    "duplicate_keys": ["ID", "Visit"],
    "cross_checks": [{"left": "SBP", "op": ">", "right": "DBP"}, {"left": "Age", "op": ">=", "right": 18, "detail": "성인"}],
    "allow_missing": ["Notes"],
}


def workbook():
    book = Workbook()
    sheet = book.active
    sheet.title = "Raw"
    for row in [("ID", "Age", "Sex"), ("001", 30, "M"), ("002", 400, "F"), ("003", 50, "M")]:
        sheet.append(row)
    output = BytesIO()
    book.save(output)
    return output.getvalue()


def rows(data, sheet):
    return [row for row in load_workbook(BytesIO(data))[sheet].values]


def test_rules_round_trip_through_sheet_rows():
    assert rules_from_rows(rule_rows(RULES)) == RULES


def test_rules_sheet_records_who_set_each_rule():
    out = export_variables(workbook(), "Raw", VARIABLES, {}, True, RULES, author=A)
    table = rows(out, "Rules")
    assert table[0] == ("Variable", "Rule", "Setting", "Set_By", "Set_At")
    assert ("Age", "숫자 범위", "18 ~ 100.5", "A", A["at"]) in table
    assert ("ID, Visit", "중복 기준", None, "A", A["at"]) in table
    assert read_codebook(out)["rules"] == RULES


def test_only_changed_rules_and_codes_get_the_new_author():
    coded = export_analysis(workbook(), "Raw", CODEBOOK, A)
    first = export_variables(coded, "Analysis_Data", VARIABLES, {}, True, RULES, author=A, raw_sheet="Raw")

    # B가 A의 파일을 열어 Age 범위를 바꾸고, 여 라벨을 바꾸고, 규칙 하나를 더한다
    changed = {**RULES, "numeric_columns": {"Age": {"min": 20, "max": 90}, "SBP": {"min": 70, "max": 250}}}
    codebook = {"Sex": [{"code": 1, "label": "남", "sources": ["M"]}, {"code": 0, "label": "여성", "sources": ["F"]}]}
    recoded = export_analysis(first, "Original_Data", codebook, B)
    second = export_variables(recoded, "Analysis_Data", VARIABLES, {}, True, changed, author=B)

    by = {(row[0], row[1]): row[3] for row in rows(second, "Rules")[1:]}
    assert by[("Age", "숫자 범위")] == "B"
    assert by[("SBP", "숫자 범위")] == "B"
    assert by[("Sex", "허용값")] == "A"
    codes = {row[1]: (row[2], row[5]) for row in rows(second, "Codebook")[1:]}
    assert codes == {0: ("여성", "B"), 1: ("남", "A")}


def test_sheets_are_named_for_analysis_and_edits_are_marked():
    coded = export_analysis(workbook(), "Raw", CODEBOOK, A)
    edited = apply_edits(coded, "Analysis_Data", [{"cell": "B3", "value": "40", "reason": "오타 수정"}],
                         "2026-11-20 15:00:00", "A", "raw.xlsx")
    out = export_variables(edited, "Analysis_Data", VARIABLES, {}, True, RULES, author=A, raw_sheet="Raw")

    book = load_workbook(BytesIO(out))
    assert book.sheetnames == ["Original_Data", "Analysis_Data", "Codebook", "Change_Log", "Rules"]
    cell = book["Analysis_Data"]["B3"]
    assert cell.value == 40
    assert "A: 400 → 40 (오타 수정)" in cell.comment.text
    assert cell.fill.fgColor.rgb.endswith("FFF2CC")
    assert book["Analysis_Data"]["B2"].comment is None
    assert book["Change_Log"]["B2"].value == "Analysis_Data"


def test_uncoded_export_can_be_coded_again():
    edited = apply_edits(workbook(), "Raw", [{"cell": "B3", "value": "40"}], "2026-11-20 15:00:00", "A", "raw.xlsx")
    out = export_variables(edited, "Raw", VARIABLES, {}, True, {}, author=A)
    book = load_workbook(BytesIO(out))
    assert book.sheetnames == ["Analysis_Data", "Change_Log"]
    assert book["Change_Log"]["B2"].value == "Analysis_Data"
    assert book["Analysis_Data"]["B3"].comment is not None

    # 받은 파일을 다시 열어 코드로 바꾸면 그 시트는 원본 보관용(Original_Data)이 된다
    coded = load_workbook(BytesIO(export_analysis(out, "Analysis_Data", CODEBOOK, B)))
    assert coded.sheetnames == ["Original_Data", "Change_Log", "Analysis_Data", "Codebook"]
    assert coded["Change_Log"]["B2"].value == "Original_Data"
    assert [row[0].value for row in coded["Analysis_Data"]["C2:C4"]] == [1, 0, 1]
