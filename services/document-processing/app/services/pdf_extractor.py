"""
PDF & OCR Extraction Service
Extracts native text, page structures, tables, headings, clauses, and coordinates
using PyMuPDF (fitz), with automatic fallback to Tesseract OCR when native text
is scarce or image-based.
"""

import io
import re
from typing import List, Dict, Any
import fitz  # PyMuPDF

try:
    import pytesseract
    from PIL import Image
    TESSERACT_AVAILABLE = True
except ImportError:
    TESSERACT_AVAILABLE = False


CLAUSE_PREFIX_RE = re.compile(
    r'^(?:clause\s+\d+(?:\.\d+)*|\d+(?:\.\d+){0,3}[.)]|[ivxlcdm]+\.|[a-z]\)|\(\d+\)|\(\s*[ivx]+\s*\))\s+',
    re.IGNORECASE,
)


class PdfExtractor:
    def __init__(self, ocr_min_chars: int = 35):
        self.ocr_min_chars = ocr_min_chars

    def _segment_page_clauses(self, page_text: str, page_number: int) -> List[Dict[str, Any]]:
        """Segment extracted page text into structured clauses, table rows, and headings."""
        lines = [line.strip() for line in page_text.splitlines() if line.strip()]
        blocks: List[Dict[str, Any]] = []
        current_buf: List[str] = []
        current_clause_num = ""
        current_type = "paragraph"
        clause_seq = 0

        def flush():
            nonlocal clause_seq, current_buf, current_clause_num, current_type
            if not current_buf:
                return
            joined = re.sub(r'\s+', ' ', " ".join(current_buf)).strip()
            if joined:
                clause_seq += 1
                blocks.append({
                    "clauseNumber": current_clause_num or f"P{page_number}.{clause_seq}",
                    "text": joined,
                    "pageNumber": page_number,
                    "blockType": current_type,
                })
            current_buf = []
            current_clause_num = ""
            current_type = "paragraph"

        for line in lines:
            # Skip standalone page counters like "1 / 7"
            if re.match(r'^\d+\s*/\s*\d+$', line):
                continue

            m = CLAUSE_PREFIX_RE.match(line)
            if "|" in line:
                flush()
                clause_seq += 1
                blocks.append({
                    "clauseNumber": f"Row P{page_number}.{clause_seq}",
                    "text": re.sub(r'\s+', ' ', line).strip(),
                    "pageNumber": page_number,
                    "blockType": "table_row",
                })
            elif m:
                flush()
                current_clause_num = m.group(0).strip().rstrip(".:")
                current_type = "clause"
                current_buf.append(line)
            elif len(line) <= 75 and (line.istitle() or line.isupper() or "/" in line):
                flush()
                clause_seq += 1
                blocks.append({
                    "clauseNumber": f"Sec P{page_number}.{clause_seq}",
                    "text": line,
                    "pageNumber": page_number,
                    "blockType": "heading",
                })
            else:
                current_buf.append(line)
                if line.endswith((".", "।")) and len(" ".join(current_buf)) > 160:
                    flush()

        flush()
        return blocks

    def extract_document(self, file_bytes: bytes) -> Dict[str, Any]:
        if not file_bytes or not file_bytes.lstrip().startswith(b"%PDF"):
            raise ValueError("Uploaded file is not a valid PDF document.")

        doc = fitz.open(stream=file_bytes, filetype="pdf")
        if doc.is_encrypted:
            doc.close()
            raise ValueError("PDF is password-protected/encrypted and cannot be extracted.")

        pages_output: List[Dict[str, Any]] = []
        all_clauses: List[Dict[str, Any]] = []
        full_text: List[str] = []

        for page_index in range(len(doc)):
            page = doc[page_index]
            page_number = page_index + 1
            page_text = ""

            # Preserve table cell boundaries if PyMuPDF table detection is available
            try:
                table_finder = page.find_tables() if hasattr(page, "find_tables") else None
                if table_finder and table_finder.tables:
                    table_lines = []
                    for tbl in table_finder.tables:
                        for row in tbl.extract():
                            cleaned_cells = [
                                re.sub(r'\s+', ' ', (c or "")).strip()
                                for c in row
                                if c and c.strip()
                            ]
                            if cleaned_cells:
                                table_lines.append(" | ".join(cleaned_cells))
                    raw_text = page.get_text("text").strip()
                    page_text = raw_text if len(raw_text) >= len("\n".join(table_lines)) else "\n".join(table_lines)
                else:
                    page_text = page.get_text("text").strip()
            except Exception:
                page_text = page.get_text("text").strip()

            is_ocr = False
            # If page text is sparse (scanned/image PDF), execute Tesseract OCR fallback
            if len(page_text) < self.ocr_min_chars and TESSERACT_AVAILABLE:
                try:
                    pix = page.get_pixmap(dpi=220)
                    img = Image.open(io.BytesIO(pix.tobytes("png")))
                    try:
                        ocr_text = pytesseract.image_to_string(img, lang="eng+hin")
                    except Exception:
                        ocr_text = pytesseract.image_to_string(img, lang="eng")
                    if len(ocr_text.strip()) > len(page_text):
                        page_text = ocr_text.strip()
                        is_ocr = True
                except Exception:
                    pass

            page_clauses = self._segment_page_clauses(page_text, page_number)
            all_clauses.extend(page_clauses)

            pages_output.append({
                "pageNumber": page_number,
                "text": page_text,
                "isOcr": is_ocr,
                "charCount": len(page_text),
                "clauseCount": len(page_clauses),
            })
            full_text.append(page_text)

        doc.close()

        return {
            "pageCount": len(pages_output),
            "pages": pages_output,
            "clauses": all_clauses,
            "fullText": "\n\n".join(full_text),
        }
