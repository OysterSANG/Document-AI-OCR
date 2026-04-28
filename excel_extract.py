"""
excel_extract.py
Usage: python excel_extract.py <excel_file_path>
Outputs JSON to stdout:
{
  "sheets": [
    {
      "name": "Sheet1",
      "markdown": "...",
      "headerFields": [...],
      "lineItems": [...],
      "columns": [...]
    }
  ]
}
"""
import sys
import json
import re
import os
import warnings
warnings.filterwarnings("ignore", message="Couldn't find ffmpeg or avconv")

def parse_md_tables(md_text):
    """Parse all markdown tables from text, return list of {columns, rows}."""
    tables = []
    lines = md_text.splitlines()
    i = 0
    while i < len(lines):
        line = lines[i].strip()
        # Detect table header: starts and ends with |
        if line.startswith("|") and line.endswith("|"):
            header_line = line
            # Next line should be separator (---|---)
            if i + 1 < len(lines) and re.match(r"^\|[\s\-\|:]+\|$", lines[i + 1].strip()):
                columns = [c.strip() for c in header_line.strip("|").split("|")]
                columns = [c for c in columns if c]
                rows = []
                j = i + 2
                while j < len(lines):
                    row_line = lines[j].strip()
                    if not row_line.startswith("|"):
                        break
                    cells = [c.strip() for c in row_line.strip("|").split("|")]
                    # Pad or trim to match column count
                    while len(cells) < len(columns):
                        cells.append("")
                    row = dict(zip(columns, cells[:len(columns)]))
                    rows.append(row)
                    j += 1
                tables.append({"columns": columns, "rows": rows})
                i = j
                continue
        i += 1
    return tables


def extract_excel(file_path):
    from markitdown import MarkItDown
    md_converter = MarkItDown()
    result = md_converter.convert(file_path)
    full_md = result.text_content

    # markitdown outputs each sheet as a section: "## Sheet Name\n\n<table>"
    sheets_out = []
    # Split by sheet sections
    sheet_sections = re.split(r"\n## (.+)\n", full_md)

    if len(sheet_sections) <= 1:
        # No sheet sections found, treat entire content as one sheet
        sheet_name = os.path.basename(file_path)
        tables = parse_md_tables(full_md)
        sheets_out.append(_build_sheet_result(sheet_name, full_md, tables))
    else:
        # sheet_sections[0] is content before first ##, then alternating name/content
        # Format: [pre, name1, content1, name2, content2, ...]
        idx = 1
        while idx < len(sheet_sections):
            sheet_name = sheet_sections[idx].strip()
            sheet_md = sheet_sections[idx + 1] if idx + 1 < len(sheet_sections) else ""
            tables = parse_md_tables(sheet_md)
            sheets_out.append(_build_sheet_result(sheet_name, sheet_md, tables))
            idx += 2

    return {"sheets": sheets_out}


def _build_sheet_result(name, md_text, tables):
    """
    Build result for one sheet.
    - First table -> headerFields (key-value pairs if 2-col) or lineItems
    - If multiple tables, first is headerFields source, rest are lineItems
    """
    header_fields = []
    line_items = []
    columns = []

    if len(tables) == 1:
        t = tables[0]
        # If 2 columns and looks like key-value (first col = field name)
        if len(t["columns"]) == 2 and len(t["rows"]) > 0:
            col0, col1 = t["columns"][0], t["columns"][1]
            # Heuristic: if first column values look like field names (no numbers)
            header_fields = [
                {"name": row[col0], "value": row[col1]}
                for row in t["rows"] if row.get(col0)
            ]
            columns = t["columns"]
            line_items = t["rows"]
        else:
            columns = t["columns"]
            line_items = t["rows"]
    elif len(tables) > 1:
        # First table as header fields (if 2-col), rest as line items
        t0 = tables[0]
        if len(t0["columns"]) == 2:
            col0, col1 = t0["columns"][0], t0["columns"][1]
            header_fields = [
                {"name": row[col0], "value": row[col1]}
                for row in t0["rows"] if row.get(col0)
            ]
        # Use largest remaining table as line items
        data_tables = tables[1:] if len(t0["columns"]) == 2 else tables
        if data_tables:
            biggest = max(data_tables, key=lambda t: len(t["rows"]))
            columns = biggest["columns"]
            line_items = biggest["rows"]

    return {
        "name": name,
        "markdown": md_text.strip(),
        "headerFields": header_fields,
        "lineItems": line_items,
        "columns": columns
    }


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(json.dumps({"error": "No file path provided"}))
        sys.exit(1)

    file_path = sys.argv[1]
    if not os.path.exists(file_path):
        print(json.dumps({"error": f"File not found: {file_path}"}))
        sys.exit(1)

    try:
        output = extract_excel(file_path)
        print(json.dumps(output, ensure_ascii=False))
    except Exception as e:
        print(json.dumps({"error": str(e)}))
        sys.exit(1)
