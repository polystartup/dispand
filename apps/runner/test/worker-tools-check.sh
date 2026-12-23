#!/usr/bin/env bash
# The worker's document tools, on a host with Docker: in a worker started as a session's is (non-root,
# read-only image, no capability, no network), Python writes a PDF, a spreadsheet and a Word file in
# the workspace and reads each back, and poppler, unzip and jq read them too.
# The flags are a session's (src/sandbox/worker.ts), with no network at all.
# Usage: worker-tools-check.sh <worker image> [runc|runsc]
set -euo pipefail
image="$1"
runtime="${2:-runc}"
run="$(mktemp -d)"
trap 'rm -rf "$run"' EXIT
chmod 0777 "$run"
seccomp=()
[ "$runtime" = runsc ] && seccomp=(--security-opt seccomp=unconfined)
docker run --rm -i --name "dispand-test-tools-$$" --runtime "$runtime" --read-only --cap-drop ALL \
  --security-opt no-new-privileges "${seccomp[@]}" --user 1000:1000 --network none --tmpfs /tmp \
  --mount "type=bind,src=$run,dst=/workspace" --workdir /workspace -e HOME=/tmp "$image" sh -eu <<'CHECK'
python3 - <<'PY'
from docx import Document
from openpyxl import Workbook, load_workbook
from pypdf import PdfReader, PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

w = PdfWriter()
page = w.add_blank_page(612, 792)
font = DictionaryObject({NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type1"), NameObject("/BaseFont"): NameObject("/Helvetica")})
page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})})
text = DecodedStreamObject()
text.set_data(b"BT /F1 24 Tf 72 700 Td (Invoice 42) Tj ET")
page[NameObject("/Contents")] = w._add_object(text)
w.write("made.pdf")
assert "Invoice 42" in PdfReader("made.pdf").pages[0].extract_text()

book = Workbook()
book.active.append(["client", "amount"])
book.active.append(["Acme", 42])
book.save("made.xlsx")
assert [c.value for c in load_workbook("made.xlsx").active[2]] == ["Acme", 42]

doc = Document()
doc.add_paragraph("Invoice 42")
doc.save("made.docx")
assert Document("made.docx").paragraphs[0].text == "Invoice 42"
PY
pdftotext made.pdf - | grep -q "Invoice 42"
pdftoppm -png -r 20 -singlefile made.pdf page
test -s page.png
unzip -p made.docx word/document.xml | grep -q "Invoice 42"
echo '{"ok":true}' | jq -e .ok >/dev/null
echo "worker tools check passed on $(id -u):$(id -g), $(python3 --version)"
CHECK
