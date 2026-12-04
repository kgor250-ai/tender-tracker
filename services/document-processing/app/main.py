"""
FastAPI Microservice for Document Processing & Text Intelligence
Exposes endpoints for PDF extraction, OCR execution, text diffing, full PDF comparison, and classification.
"""

from fastapi import FastAPI, UploadFile, File, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from app.services.pdf_extractor import PdfExtractor
from app.services.diff_engine import DiffEngine
from app.services.classifier import CorrigendumClassifier

app = FastAPI(
    title="Tender Tracker Document Intelligence API",
    version="1.1.0",
    description="Microservice for PDF parsing, OCR fallback, clause-level PDF comparison, and classification."
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

pdf_extractor = PdfExtractor()
diff_engine = DiffEngine()
classifier = CorrigendumClassifier()


class DiffRequest(BaseModel):
    baseText: str
    revisedText: str


class ClassifyRequest(BaseModel):
    text: str


@app.get("/health")
def health_check():
    return {
        "status": "ok",
        "service": "document-processing",
        "version": "1.1.0"
    }


@app.post("/process/extract")
async def extract_pdf(file: UploadFile = File(...)):
    if not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Only PDF files are supported.")

    file_bytes = await file.read()
    try:
        extraction_result = pdf_extractor.extract_document(file_bytes)
        return {
            "filename": file.filename,
            "fileSizeBytes": len(file_bytes),
            "pageCount": extraction_result["pageCount"],
            "pages": extraction_result["pages"],
            "clauses": extraction_result["clauses"],
            "fullText": extraction_result["fullText"]
        }
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"PDF extraction failed: {str(e)}")


@app.post("/process/compare-pdfs")
async def compare_two_pdfs(
    originalFile: UploadFile = File(...),
    amendedFile: UploadFile = File(...),
):
    if not originalFile.filename.lower().endswith(".pdf") or not amendedFile.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Both uploaded files must be PDF documents.")

    orig_bytes = await originalFile.read()
    amend_bytes = await amendedFile.read()

    try:
        orig_doc = pdf_extractor.extract_document(orig_bytes)
        amend_doc = pdf_extractor.extract_document(amend_bytes)
        comparison = diff_engine.compare_clauses(
            orig_doc["clauses"],
            amend_doc["clauses"],
            orig_doc["pageCount"],
            amend_doc["pageCount"],
        )
        return {
            "original": {
                "filename": originalFile.filename,
                "fileSizeBytes": len(orig_bytes),
                "pageCount": orig_doc["pageCount"],
                "ocrPages": [p["pageNumber"] for p in orig_doc["pages"] if p["isOcr"]],
            },
            "amended": {
                "filename": amendedFile.filename,
                "fileSizeBytes": len(amend_bytes),
                "pageCount": amend_doc["pageCount"],
                "ocrPages": [p["pageNumber"] for p in amend_doc["pages"] if p["isOcr"]],
            },
            "summary": comparison["summary"],
            "items": comparison["items"],
        }
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"PDF comparison failed: {str(e)}")


@app.post("/process/diff")
def compute_text_diff(req: DiffRequest):
    return diff_engine.compute_diff(req.baseText, req.revisedText)


@app.post("/process/classify")
def classify_amendment(req: ClassifyRequest):
    category, confidence = classifier.classify(req.text)
    return {
        "amendmentType": category,
        "confidence": confidence
    }
