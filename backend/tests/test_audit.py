from io import BytesIO
from pathlib import Path
import sys

from openpyxl import Workbook, load_workbook
from openpyxl.worksheet.table import Table

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from audit import rule_rows, rules_from_rows  # noqa: E402
from editor import apply_edits  # noqa: E402
from variables import build_r_script, export_analysis, export_variables, read_codebook, restore_headers  # noqa: E402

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


def test_variable_labels_are_saved_with_author_and_read_back():
    labels = {"Sex": "성별", "Age": " 나이 ", "ID": "", "없는열": "x"}
    coded = export_analysis(workbook(), "Raw", CODEBOOK, A)
    first = export_variables(coded, "Analysis_Data", VARIABLES, {}, True, {}, author=A, raw_sheet="Raw",
                             variable_labels=labels)
    # 열 순서대로, 라벨이 있는 변수만
    assert rows(first, "Variable_Labels") == [
        ("Variable", "Label", "Set_By", "Set_At"), ("Age", "나이", "A", A["at"]), ("Sex", "성별", "A", A["at"]),
    ]
    # 분석용 데이터의 머리글은 라벨, 원본은 원래 이름
    assert rows(first, "Analysis_Data")[0] == ("ID", "나이", "성별")
    assert rows(first, "Original_Data")[0] == ("ID", "Age", "Sex")
    found = read_codebook(first)
    assert found["variable_labels"] == {"Age": "나이", "Sex": "성별"}
    assert found["raw_sheet"] == "Original_Data"

    # B가 바꾼 라벨만 B로 남고, 모두 지우면 시트도 없어진다
    reopened = restore_headers(first)
    assert rows(reopened, "Analysis_Data")[0] == ("ID", "Age", "Sex")
    second = export_variables(reopened, "Analysis_Data", VARIABLES, {}, True, {}, author=B,
                              variable_labels={"Age": "만 나이", "Sex": "성별"})
    assert [(row[0], row[1], row[2]) for row in rows(second, "Variable_Labels")[1:]] == [
        ("Age", "만 나이", "B"), ("Sex", "성별", "A"),
    ]
    third = export_variables(restore_headers(second), "Analysis_Data", VARIABLES, {}, True, {}, author=B)
    assert "Variable_Labels" not in load_workbook(BytesIO(third)).sheetnames


def test_variable_labels_of_uncoded_file_are_read_back():
    out = export_variables(workbook(), "Raw", VARIABLES, {}, True, {}, author=A, variable_labels={"Age": "나이"})
    found = read_codebook(out)
    assert (found["codebook"], found["variable_labels"]) == ({}, {"Age": "나이"})


def test_summary_shows_variable_labels_instead_of_names():
    def names(labels):
        out = export_variables(workbook(), "Raw", {**VARIABLES, "ID": "identifier"}, {}, False, variable_labels=labels)
        return [rows(out, sheet)[1][0] for sheet in ("Continuous_Summary", "Frequencies", "Other_Variables")]

    assert names({"Age": "나이", "Sex": "성별"}) == ["나이", "성별", "ID"]
    # 라벨이 겹치면 원래 이름을 붙여 구분한다
    assert names({"Age": "값", "Sex": "값"}) == ["값 (Age)", "값 (Sex)", "ID"]
    assert names({"Age": "ID"}) == ["ID (Age)", "Sex", "ID"]


def test_headers_survive_round_trip_when_labels_collide():
    def headers(labels, plan=None):
        out = export_variables(workbook(), "Raw", VARIABLES, plan or {}, True, {}, author=A, variable_labels=labels)
        return rows(out, "Analysis_Data")[0], rows(restore_headers(out), "Analysis_Data")[0]

    names = ("ID", "Age", "Sex")
    assert headers({"Age": "ID"}) == (("ID", "ID (Age)", "Sex"), names)
    assert headers({"Age": "값", "Sex": "값"}) == (("ID", "값 (Age)", "값 (Sex)"), names)
    # 서로 이름이 엇갈려도 되돌아온다
    assert headers({"Age": "Sex", "Sex": "Age"}) == (("ID", "Sex", "Age"), names)
    # 구간 열 이름과 라벨이 같은 경우
    plan = {"bins": [{"column": "Age", "new_column": "나이", "cuts": [40], "codes": [1, 2]}]}
    assert headers({"Age": "나이"}, plan) == (("ID", "나이 (Age)", "Sex", "나이"), (*names, "나이"))


def test_excel_table_columns_follow_the_headers():
    book = load_workbook(BytesIO(workbook()))
    book["Raw"].add_table(Table(displayName="T", ref="A1:C4"))
    data = BytesIO()
    book.save(data)
    out = export_variables(data.getvalue(), "Raw", VARIABLES, {}, True, {}, author=A, variable_labels={"Age": "나이"})
    table = load_workbook(BytesIO(out))["Analysis_Data"].tables["T"]
    assert [column.name for column in table.tableColumns] == ["ID", "나이", "Sex"]


def test_files_without_labels_are_opened_unchanged():
    data = workbook()
    assert restore_headers(data) is data


def test_r_script_restores_names_before_using_them():
    script = build_r_script("a.xlsx", CODEBOOK, variable_labels={"Sex": "성별", "Age": "ID"}, columns=["ID", "Age", "Sex"])
    assert 'headers <- c("ID (Age)", "성별")' in script
    assert 'names(df)[match(headers, names(df))] <- c("Age", "Sex")' in script
    assert script.index("names(df)[") < script.index("factor(df$`Sex`")
    assert "headers" not in build_r_script("a.xlsx", CODEBOOK)


def test_r_script_sets_variable_labels_after_factors():
    script = build_r_script("a.xlsx", CODEBOOK, variable_labels={"Sex": '성"별', "Age": "나이"})
    assert 'attr(df$`Age`, "label") <- "나이"' in script
    assert script.index("factor(df$`Sex`") < script.index('attr(df$`Sex`, "label") <- "성\\"별"')
    assert "attr(" not in build_r_script("a.xlsx", CODEBOOK)
