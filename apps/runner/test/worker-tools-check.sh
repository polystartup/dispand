#!/usr/bin/env bash
# The worker's document tools, on a host with Docker: in a worker started as a session's is (non-root,
# read-only image, no capability, no network), Python draws a one-page PDF with a table and accented
# text, writes a spreadsheet and a Word file in the workspace and reads each back, and poppler, unzip
# and jq read them too.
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
from reportlab.lib.pagesizes import A4
from reportlab.platypus import Paragraph, SimpleDocTemplate, Table
from reportlab.lib.styles import getSampleStyleSheet

title = "Facture 42 — Élodie Müller, café crème"
SimpleDocTemplate("made.pdf", pagesize=A4).build(
    [Paragraph(title, getSampleStyleSheet()["Title"]), Table([["Article", "Prix"], ["Thé à la menthe", "3,50 €"]])]
)
reader = PdfReader("made.pdf")
assert len(reader.pages) == 1
text = reader.pages[0].extract_text()
assert title in text and "Thé à la menthe" in text and "3,50 €" in text, text
w = PdfWriter()
w.append("made.pdf")
w.append("made.pdf")
w.write("twice.pdf")
assert len(PdfReader("twice.pdf").pages) == 2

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
pdftotext made.pdf - | grep -q "Élodie Müller"
pdftoppm -png -r 20 -singlefile made.pdf page
test -s page.png
unzip -p made.docx word/document.xml | grep -q "Invoice 42"
echo '{"ok":true}' | jq -e .ok >/dev/null
echo "worker tools check passed on $(id -u):$(id -g), $(python3 --version)"
CHECK
