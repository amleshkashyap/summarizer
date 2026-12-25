"""Local FAISS service with persistent CPU index and sentence-transformer embeddings."""
import json
import os
import threading
from pathlib import Path
from typing import Any

import faiss
import numpy as np
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
from sentence_transformers import SentenceTransformer

INDEX_DIR = Path(os.getenv("INDEX_DIR", "/var/lib/faiss"))
COLLECTION = os.getenv("COLLECTION", "governance-documents")
MODEL_PATH = os.getenv("EMBEDDING_MODEL_PATH", "sentence-transformers/all-MiniLM-L6-v2")
DIM = int(os.getenv("VECTOR_DIMENSION", "384"))
INDEX_DIR.mkdir(parents=True, exist_ok=True)
index_path = INDEX_DIR / f"{COLLECTION}.index"
metadata_path = INDEX_DIR / f"{COLLECTION}.json"
lock = threading.RLock()
model = SentenceTransformer(MODEL_PATH)
index = faiss.read_index(str(index_path)) if index_path.exists() else faiss.IndexIDMap2(faiss.IndexFlatIP(DIM))
metadata: dict[str, dict[str, Any]] = json.loads(metadata_path.read_text()) if metadata_path.exists() else {}
app = FastAPI(title="Local FAISS Vector Store", version="1.0.0")

class Record(BaseModel):
    id: str
    text: str
    metadata: dict[str, Any] = {}

class UpsertRequest(BaseModel):
    records: list[Record]

class SearchRequest(BaseModel):
    query: str
    top_k: int = 10
    filters: dict[str, Any] = {}

def persist() -> None:
    faiss.write_index(
        index,
        str(index_path)
    )

    metadata_path.write_text(json.dumps(
        metadata,
        ensure_ascii = False
    ))

@app.get("/health")
def health():
    return {
        "ok": True,
        "collection": COLLECTION,
        "vectors": index.ntotal,
        "dimension": DIM,
        "embedding_model": MODEL_PATH
    }

@app.post("/upsert")
def upsert(req: UpsertRequest):
    if not req.records:
        return {"upserted": 0}
    ids = [r.id for r in req.records]

    with (lock):
        sources = {r.metadata.get("source") for r in req.records}
        existing = [int(i) for i, m in metadata.items() if m.get("record_id") in ids or m.get("source") in sources]
        if existing:
            index.remove_ids(np.array(existing, dtype=np.int64))
            for key in list(metadata):
                if metadata[key].get("record_id") in ids:
                    del metadata[key]
        vectors = model.encode(
            [r.text for r in req.records],
            normalize_embeddings = True,
            convert_to_numpy = True
        ).astype("float32")

        numeric_ids = np.array(
            [int.from_bytes(__import__("hashlib").sha256(i.encode()).digest()[:8], "big") & 0x7fffffffffffffff for i in ids],
            dtype = np.int64
        )

        index.add_with_ids(vectors, numeric_ids)

        for numeric_id, record in zip(numeric_ids, req.records):
            metadata[str(int(numeric_id))] = {
                "record_id": record.id,
                "text": record.text,
                **record.metadata
            }

        persist()
    return {
        "upserted": len(req.records),
        "vectors": index.ntotal
    }

@app.post("/search")
def search(req: SearchRequest):
    with lock:
        if index.ntotal == 0:
            return {"matches": []}
        vector = model.encode(
            [req.query],
            normalize_embeddings = True,
            convert_to_numpy = True
        ).astype("float32")
        scores, ids = index.search(
            vector,
            min(max(req.top_k, 1), index.ntotal)
        )
        out = []
        for score, numeric_id in zip(scores[0], ids[0]):
            entry = metadata.get(str(int(numeric_id)))
            if entry is None or not all(entry.get(k) == v for k, v in req.filters.items()):
                continue
            out.append({
                "id": entry.get("record_id"),
                "score": float(score),
                **{k: v for k, v in entry.items() if k != "record_id"}
            })
        return {"matches": out}

@app.get("/documents")
def list_documents(ingested_day: str, limit: int = 10000):
    """Return every stored chunk for a day; orchestration must not rely on top-k search for coverage."""
    with lock:
        chunks = [
            {
                "id": v.get("record_id"),
                "text": v.get("text", ""),
                **{k: value for k, value in v.items() if k not in ("record_id", "text")}
            }
            for v in metadata.values() if v.get("ingested_day") == ingested_day
        ]
    return {
        "chunks": chunks[:max(1, limit)],
        "total": len(chunks)
    }

@app.delete("/records/{record_id}")
def delete_record(record_id: str):
    with lock:
        match = [int(k) for k, v in metadata.items() if v.get("record_id") == record_id]
        if not match:
            raise HTTPException(404, "record not found")
        index.remove_ids(np.array(match, dtype=np.int64))
        for key in map(str, match): metadata.pop(key, None)
        persist()
    return {"deleted": 1}