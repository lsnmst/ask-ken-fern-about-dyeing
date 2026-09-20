"""
Step 6 - Split del DB finale in chunk per sql.js-httpvfs

sql.js-httpvfs (serverMode: "chunked") si aspetta un file per ogni chunk,
nominato <prefix><indice> (es. ask_ken_fern_dye_v2.sqlite.0,
ask_ken_fern_dye_v2.sqlite.1, ...), tutti della stessa dimensione tranne
l'ultimo. Questo script:

  1. Splitta il DB in chunk binari puri (nessuna conversione di encoding,
     quindi sicuro anche su Windows).
  2. Riassembla i chunk e confronta lo SHA256 con l'originale, per
     garantire che lo split non abbia corrotto nulla.

Lo chunk size DEVE combaciare con DB_CHUNK_SIZE in app.js.

Uso:
    py split_db.py ask_ken_fern_dye_v2.sqlite --chunk-size 67108864
    (67108864 = 64 * 1024 * 1024, cioe' 64 MiB - default)
"""

import argparse
import hashlib
import os
import sys


def sha256_of_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(8 * 1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def split_file(input_path: str, chunk_size: int) -> list[str]:
    output_paths = []
    total_size = os.path.getsize(input_path)
    n_chunks = (total_size + chunk_size - 1) // chunk_size

    print(f"File di input      : {input_path}")
    print(f"Dimensione totale   : {total_size:,} byte")
    print(f"Dimensione chunk    : {chunk_size:,} byte")
    print(f"Numero di chunk     : {n_chunks}")

    with open(input_path, "rb") as src:
        for i in range(n_chunks):
            out_path = f"{input_path}.{i}"
            with open(out_path, "wb") as dst:
                remaining = chunk_size
                while remaining > 0:
                    block = src.read(min(1024 * 1024, remaining))
                    if not block:
                        break
                    dst.write(block)
                    remaining -= len(block)
            actual_size = os.path.getsize(out_path)
            print(f"  {out_path}  ({actual_size:,} byte)")
            output_paths.append(out_path)

    return output_paths


def verify_split(input_path: str, chunk_paths: list[str]) -> bool:
    print("\nVerifica integrita' (riassemblo i chunk e confronto SHA256)...")

    original_hash = sha256_of_file(input_path)

    h = hashlib.sha256()
    total_reassembled = 0
    for chunk_path in chunk_paths:
        with open(chunk_path, "rb") as f:
            while True:
                block = f.read(8 * 1024 * 1024)
                if not block:
                    break
                h.update(block)
                total_reassembled += len(block)
    reassembled_hash = h.hexdigest()

    original_size = os.path.getsize(input_path)

    print(f"  Dimensione originale     : {original_size:,} byte")
    print(f"  Dimensione riassemblata  : {total_reassembled:,} byte")
    print(f"  SHA256 originale         : {original_hash}")
    print(f"  SHA256 riassemblato      : {reassembled_hash}")

    ok = (original_size == total_reassembled) and (original_hash == reassembled_hash)
    print(f"\n  {'OK - split integro' if ok else 'ERRORE - i chunk NON corrispondono al file originale!'}")
    return ok


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("db_path", help="DB finale da splittare (es. ask_ken_fern_dye_v2.sqlite)")
    ap.add_argument(
        "--chunk-size",
        type=int,
        default=64 * 1024 * 1024,
        help="dimensione di ogni chunk in byte (default: 64 MiB = 67108864). "
             "Deve combaciare con DB_CHUNK_SIZE in app.js.",
    )
    args = ap.parse_args()

    if not os.path.exists(args.db_path):
        print(f"File non trovato: {args.db_path}", file=sys.stderr)
        sys.exit(1)

    chunk_paths = split_file(args.db_path, args.chunk_size)
    ok = verify_split(args.db_path, chunk_paths)

    if not ok:
        sys.exit(1)

    print(f"\nFatto. Carica questi {len(chunk_paths)} file insieme a index.html, app.js, style.css,")
    print("sqlite.worker.js e sql-wasm.wasm. Non serve caricare il file .sqlite originale intero.")


if __name__ == "__main__":
    main()