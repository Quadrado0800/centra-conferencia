#!/usr/bin/env python3
"""Ordena por UH o relatório PDF de previsão de check-outs do Desbravador.

Baseado no script `ordenar_checkouts.py` fornecido pelo utilizador.

A função pública é `sort_checkout_pdf(input_path, output_path=None,
descending=False)`:
- devolve o caminho do PDF ordenado;
- devolve o próprio `input_path` quando o PDF não tem o layout esperado,
  está encriptado ou não contém linhas com UH (a impressão segue com o
  original em vez de falhar).

A ordenação é visual: as páginas originais são preservadas e as faixas das
linhas da tabela são reposicionadas por ordem de UH. A coluna de check-out é
tratada como no relatório original (data repetida apenas quando o relatório
tem mais do que uma data).

PDFs de texto usam a extração de spans. O Desbravador também pode entregar
este relatório como páginas de imagem (por exemplo, a pré-visualização do
navegador); nesse caso as linhas são localizadas por OCR nativo do Windows
e as faixas são copiadas na nova ordem. Se o OCR não estiver disponível ou
não reconhecer todas as linhas, o PDF original é devolvido sem alterações.
"""

from __future__ import annotations

import json
import re
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path
from statistics import median

import fitz  # PyMuPDF

# Ajustes para o layout padrão do relatório Desbravador.
ROW_PITCH_FALLBACK = 15.0       # distância vertical típica entre linhas, em pontos
ROW_CLIP_WIDTH_MARGIN = 8.0     # margem lateral da faixa copiada
UH_NUMBER_RE = re.compile(r"^\d{1,5}$")

# O Desbravador gera a previsão de check-outs como PDF de imagem (sem texto
# extraível). Nesse caso a ordem das linhas é obtida por OCR do Windows.
OCR_RENDER_SCALE = 4.0
OCR_RENDER_SCALE_RETRY = 6.0
OCR_TIMEOUT_SECONDS = 180
OCR_DATE_RE = re.compile(r"^\d{2}/\d{2}/\d{2,4}$")

# Script PowerShell (Windows OCR) escrito na pasta temporária em tempo de
# execução. Fica embutido para não depender de ficheiros extra no instalador.
_OCR_PS1 = r"""
param(
    [Parameter(Mandatory=$true)][string]$Path,
    [Parameter(Mandatory=$true)][string]$OutFile
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Storage.StorageFile, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Foundation, ContentType=WindowsRuntime]

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and
    $_.IsGenericMethod -and
    $_.GetGenericArguments().Count -eq 1
})[0]

function Await($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    $netTask.Result
}

$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) {
    foreach ($tag in @('pt-BR', 'en-US')) {
        try {
            $language = New-Object Windows.Globalization.Language $tag
            $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
            if ($null -ne $engine) { break }
        } catch { }
    }
}

if ($null -eq $engine) {
    [System.IO.File]::WriteAllText($OutFile, '[]', [System.Text.UTF8Encoding]::new($false))
    exit 0
}

$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])

$lines = @()
foreach ($line in $result.Lines) {
    $words = @()
    foreach ($word in $line.Words) {
        $words += [pscustomobject]@{
            text = $word.Text
            x = [math]::Round($word.BoundingRect.X, 1)
            y = [math]::Round($word.BoundingRect.Y, 1)
            w = [math]::Round($word.BoundingRect.Width, 1)
            h = [math]::Round($word.BoundingRect.Height, 1)
        }
    }
    $lines += [pscustomobject]@{ text = $line.Text; words = $words }
}

if ($lines.Count -eq 0) {
    $json = '[]'
} else {
    $json = $lines | ConvertTo-Json -Depth 5 -Compress
}
[System.IO.File]::WriteAllText($OutFile, $json, [System.Text.UTF8Encoding]::new($false))
"""


@dataclass
class Row:
    page_no: int
    y_center: float
    uh: int
    original_order: int
    pitch: float = ROW_PITCH_FALLBACK
    checkout_date_page: int | None = None
    checkout_date_y: float | None = None


def get_spans(page: fitz.Page):
    """Retorna todos os spans de texto do PDF."""
    spans = []
    data = page.get_text("dict")
    for block in data.get("blocks", []):
        for line in block.get("lines", []):
            for span in line.get("spans", []):
                text = span.get("text", "").strip()
                if text:
                    spans.append({
                        "text": text,
                        "bbox": fitz.Rect(span["bbox"]),
                        "size": float(span.get("size", 10)),
                    })
    return spans


def detect_uh_rows(page: fitz.Page, page_no: int, fallback_uh_x: float | None,
                   inherited_date_source=None):
    """Localiza a coluna UH e associa a cada registo a data de check-out.

    A data pode aparecer apenas no primeiro registo do grupo; nesse caso é
    herdada para os registos seguintes.
    """
    spans = get_spans(page)

    uh_headers = [s for s in spans if s["text"].strip().upper() == "UH"]
    if uh_headers:
        uh_x = uh_headers[0]["bbox"].x0 + uh_headers[0]["bbox"].width / 2
    elif fallback_uh_x is not None:
        uh_x = fallback_uh_x
    else:
        return [], None, inherited_date_source

    header_y = uh_headers[0]["bbox"].y1 if uh_headers else 0

    total_ys = [
        s["bbox"].y0 for s in spans
        if s["text"].strip().lower() == "totais"
    ]
    table_bottom = min(total_ys) if total_ys else page.rect.height - 35

    found = []
    for span in spans:
        value = span["text"].replace(" ", "")
        if not UH_NUMBER_RE.fullmatch(value):
            continue
        box = span["bbox"]
        x_center = (box.x0 + box.x1) / 2
        y_center = (box.y0 + box.y1) / 2
        if abs(x_center - uh_x) <= 22 and y_center > header_y and y_center < table_bottom:
            found.append((y_center, int(value)))

    found.sort(key=lambda item: item[0])
    unique = []
    for y, uh in found:
        if not unique or abs(y - unique[-1][0]) > 2:
            unique.append((y, uh))

    # Identifica a coluna "Check-out" pelo cabeçalho e localiza as datas.
    checkout_headers = [
        span for span in spans
        if span["text"].strip().lower() in ("check-out", "check out")
    ]
    date_events = []
    if checkout_headers:
        date_x = checkout_headers[0]["bbox"].x0 + checkout_headers[0]["bbox"].width / 2
        for span in spans:
            if re.fullmatch(r"\d{2}/\d{2}/\d{2,4}", span["text"].strip()):
                box = span["bbox"]
                cx = (box.x0 + box.x1) / 2
                cy = (box.y0 + box.y1) / 2
                if abs(cx - date_x) <= 28 and header_y < cy < table_bottom:
                    date_events.append((cy, page_no))

    date_events.sort()
    current_date_source = inherited_date_source
    rows = []
    event_index = 0
    for y, uh in unique:
        while event_index < len(date_events) and date_events[event_index][0] <= y + 1:
            current_date_source = (date_events[event_index][1], date_events[event_index][0])
            event_index += 1
        rows.append(Row(
            page_no=page_no, y_center=y, uh=uh, original_order=0,
            checkout_date_page=current_date_source[0] if current_date_source else None,
            checkout_date_y=current_date_source[1] if current_date_source else None,
        ))

    return rows, uh_x, current_date_source


# ============================================================
# Fallback para PDFs de imagem (sem texto extraível)
# ============================================================

def _ocr_norm(text):
    """Normaliza um rótulo do OCR para comparação (ex.: Check-out/Checkout)."""
    return re.sub(r"[\s\-]+", "", (text or "").lower())


def _write_ocr_script(tmpdir):
    script = Path(tmpdir) / "ocr_windows.ps1"
    if not script.exists():
        # ASCII puro: o Windows PowerShell lê o ficheiro sem depender do BOM.
        script.write_text(_OCR_PS1, encoding="ascii")
    return script


def _ocr_page_words(page, tmpdir, scale):
    """Renderiza a página e devolve as palavras do OCR com coordenadas em px."""
    tmpdir = Path(tmpdir)
    script = _write_ocr_script(tmpdir)
    png = tmpdir / f"page_{page.number}_{scale:g}.png"
    out = tmpdir / f"page_{page.number}_{scale:g}.json"

    pix = page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False)
    pix.save(png)

    cmd = [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy", "Bypass",
        "-File", str(script),
        "-Path", str(png),
        "-OutFile", str(out),
    ]
    kwargs = {}
    if hasattr(subprocess, "CREATE_NO_WINDOW"):
        kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW

    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            timeout=OCR_TIMEOUT_SECONDS,
            **kwargs,
        )
    except FileNotFoundError as e:
        raise RuntimeError("PowerShell não encontrado.") from e
    except subprocess.TimeoutExpired as e:
        raise RuntimeError("OCR excedeu o tempo limite.") from e

    if proc.returncode != 0:
        detalhe = (proc.stderr or proc.stdout or b"").decode(
            "utf-8", "replace"
        ).strip()
        raise RuntimeError(
            f"OCR falhou (código {proc.returncode}): {detalhe[:300]}"
        )

    try:
        data = json.loads(out.read_text("utf-8"))
    except Exception as e:
        raise RuntimeError(f"Resposta do OCR inválida: {e}") from e

    words = []
    for line in data if isinstance(data, list) else []:
        for word in line.get("words", []) or []:
            text = str(word.get("text", "")).strip()
            if not text:
                continue
            try:
                words.append({
                    "text": text,
                    "x": float(word["x"]),
                    "y": float(word["y"]),
                    "w": float(word["w"]),
                    "h": float(word["h"]),
                })
            except (KeyError, TypeError, ValueError):
                continue

    if not words:
        raise RuntimeError("OCR não devolveu palavras.")
    return words


def _ocr_detect_rows(words, page, page_no, scale, inherited_date):
    """Deteta as linhas da tabela a partir das palavras do OCR.

    Devolve `(rows, inherited_date)`. Cada linha tem `uh`, `y_pt`,
    `date_page` e `date_y_pt` (coordenadas já em pontos do PDF).
    """
    width_px = page.rect.width * scale
    height_px = page.rect.height * scale

    def yc(word):
        return word["y"] + word["h"] / 2.0

    def xc(word):
        return word["x"] + word["w"] / 2.0

    header = next(
        (w for w in words if _ocr_norm(w["text"]) == "checkout"),
        None,
    )
    pax_header = next(
        (w for w in words if _ocr_norm(w["text"]) == "pax"),
        None,
    )
    if header is not None:
        header_bottom = header["y"] + header["h"]
    elif pax_header is not None:
        # Página de continuação sem o título "Check-out", mas com o
        # cabeçalho "PAX": usa-o como referência do topo da tabela.
        header_bottom = pax_header["y"] + pax_header["h"]
    else:
        return [], inherited_date

    total_ys = [
        w["y"] for w in words
        if _ocr_norm(w["text"]) == "totais" and w["y"] > header_bottom
    ]
    table_bottom = min(total_ys) if total_ys else height_px * 0.92

    pax = next(
        (w for w in words if _ocr_norm(w["text"]) == "pax" and w["y"] < table_bottom),
        pax_header,
    )
    uh_header = next(
        (w for w in words
         if w["text"].strip().upper() == "UH" and w["y"] < table_bottom),
        None,
    )

    body_words = [
        w for w in words
        if header_bottom < yc(w) < table_bottom
        and width_px * 0.03 < xc(w) < width_px * 0.97
    ]
    if not body_words:
        return [], inherited_date

    # Agrupa as palavras em linhas pela proximidade vertical. O passo entre
    # linhas do relatório é ~15 pt; a tolerância de 10*scale px separa bem
    # as linhas sem juntar palavras de linhas vizinhas.
    body_words.sort(key=yc)
    clusters = []
    tolerance = 10.0 * scale
    for word in body_words:
        cy = yc(word)
        if clusters and abs(cy - clusters[-1]["y"]) <= tolerance:
            cluster = clusters[-1]
            cluster["words"].append(word)
            cluster["ys"].append(cy)
            cluster["y"] = sum(cluster["ys"]) / len(cluster["ys"])
        else:
            clusters.append({"y": cy, "ys": [cy], "words": [word]})

    # Coluna UH: usa o cabeçalho "UH" quando o OCR o reconhece. Caso
    # contrário, escolhe a coluna numérica imediatamente à esquerda de "PAX".
    if uh_header is not None:
        uh_cx = xc(uh_header)
        uh_tol = width_px * 0.03
    elif pax is not None:
        pax_cx = xc(pax)
        candidates = [
            w for w in body_words
            if UH_NUMBER_RE.fullmatch(w["text"])
            and width_px * 0.5 < xc(w) < pax_cx - width_px * 0.03
        ]
        if not candidates:
            return [], inherited_date
        groups = {}
        for word in candidates:
            groups.setdefault(
                round(xc(word) / (width_px * 0.01)), []
            ).append(word)
        group = max(
            groups.values(),
            key=lambda items: sum(xc(w) for w in items) / len(items),
        )
        uh_cx = sum(xc(w) for w in group) / len(group)
        uh_tol = width_px * 0.015
    else:
        return [], inherited_date

    # Datas: ficam na primeira coluna, antes de "Check-in".
    checkin = next(
        (w for w in words if _ocr_norm(w["text"]) == "checkin"),
        None,
    )
    date_x1 = xc(checkin) * 0.75 if checkin is not None else width_px * 0.13
    dates = [
        w for w in body_words
        if OCR_DATE_RE.fullmatch(w["text"]) and xc(w) < date_x1
    ]
    dates.sort(key=yc)

    rows = []
    for cluster in clusters:
        uh_words = [
            w for w in cluster["words"]
            if UH_NUMBER_RE.fullmatch(w["text"])
            and abs(xc(w) - uh_cx) <= uh_tol
        ]
        if not uh_words:
            # Uma linha sem UH legível tornaria a ordenação ambígua; o
            # chamador tenta de novo noutra escala e, se falhar, mantém o
            # PDF original.
            return [], inherited_date
        uh_word = min(uh_words, key=lambda w: abs(xc(w) - uh_cx))
        rows.append({
            "uh": int(uh_word["text"]),
            "y": cluster["y"],
            "y_pt": cluster["y"] / scale + page.rect.y0,
            "date_page": None,
            "date_y_pt": None,
        })

    # A data pode aparecer só na primeira linha do grupo; herda-a para as
    # linhas seguintes (e para a página seguinte, se necessário).
    current = inherited_date
    date_index = 0
    for row in rows:
        while date_index < len(dates) and yc(dates[date_index]) <= row["y"] + 1:
            current = (
                page_no,
                yc(dates[date_index]) / scale + page.rect.y0,
            )
            date_index += 1
        if current is not None:
            row["date_page"] = current[0]
            row["date_y_pt"] = current[1]

    return rows, current


def _sort_checkout_pdf_ocr(input_path, output_path=None, descending=False):
    """Ordena visualmente um PDF-imagem usando as linhas localizadas por OCR."""
    input_path = Path(input_path)
    output_path = (
        Path(output_path)
        if output_path
        else input_path.with_name(input_path.stem + "_ordenado_por_UH.pdf")
    )
    if output_path == input_path:
        output_path = input_path.with_name(input_path.stem + "_ocr.pdf")

    source = fitz.open(input_path)
    target = None
    try:
        if source.is_encrypted:
            return input_path
        if any(page.rotation for page in source):
            print(
                "[checkout-order] OCR: PDF rodado; mantendo o original.",
                flush=True,
            )
            return input_path

        target = fitz.open(input_path)
        all_rows = []
        page_slots = {}
        inherited_date = None

        with tempfile.TemporaryDirectory(prefix="checkout_ocr_") as tmpdir:
            for page_no, page in enumerate(source):
                rows = None
                last_error = None
                for scale in (OCR_RENDER_SCALE, OCR_RENDER_SCALE_RETRY):
                    try:
                        words = _ocr_page_words(page, tmpdir, scale)
                        rows, inherited_date = _ocr_detect_rows(
                            words, page, page_no, scale, inherited_date
                        )
                        if rows:
                            break
                        last_error = "nenhuma linha com UH encontrada"
                    except Exception as e:
                        last_error = str(e)
                if not rows:
                    print(
                        f"[checkout-order] OCR página {page_no + 1}: "
                        f"{last_error}",
                        flush=True,
                    )
                    continue

                for row in rows:
                    row["page_no"] = page_no
                    row["original_order"] = len(all_rows)
                    all_rows.append(row)
                page_slots.setdefault(page_no, []).extend(rows)
                print(
                    f"[checkout-order] OCR página {page_no + 1}: "
                    f"{len(rows)} linha(s)",
                    flush=True,
                )

        if not all_rows:
            print(
                "[checkout-order] OCR não encontrou linhas; mantendo o original.",
                flush=True,
            )
            return input_path

        all_gaps = []
        for rows in page_slots.values():
            rows.sort(key=lambda r: r["y_pt"])
            ys = [r["y_pt"] for r in rows]
            all_gaps.extend(
                ys[i + 1] - ys[i]
                for i in range(len(ys) - 1)
                if 8 <= ys[i + 1] - ys[i] <= 30
            )
        global_pitch = median(all_gaps) if all_gaps else ROW_PITCH_FALLBACK

        slots = []
        for page_no, rows in page_slots.items():
            rows.sort(key=lambda r: r["y_pt"])
            for row in rows:
                slots.append((page_no, row["y_pt"], global_pitch))

        if descending:
            sorted_rows = sorted(
                all_rows, key=lambda r: (-r["uh"], r["original_order"])
            )
        else:
            sorted_rows = sorted(
                all_rows, key=lambda r: (r["uh"], r["original_order"])
            )

        if len(sorted_rows) != len(slots):
            raise RuntimeError(
                "Quantidade de linhas e espaços não corresponde."
            )

        # Apaga as faixas de dados; o cabeçalho, os totais e o rodapé ficam.
        for page_no, rows in page_slots.items():
            page = target[page_no]
            x0 = max(page.rect.x0 + ROW_CLIP_WIDTH_MARGIN, 10)
            x1 = page.rect.x1 - ROW_CLIP_WIDTH_MARGIN
            for row in rows:
                band = fitz.Rect(
                    x0,
                    row["y_pt"] - global_pitch / 2,
                    x1,
                    row["y_pt"] + global_pitch / 2,
                )
                page.draw_rect(
                    band, color=None, fill=(1, 1, 1), overlay=True
                )

        # Copia cada linha original para o espaço da UH ordenada.
        for sorted_row, (dest_page_no, dest_y, pitch) in zip(
            sorted_rows, slots
        ):
            src_page = source[sorted_row["page_no"]]
            dest_page = target[dest_page_no]
            sx0 = max(src_page.rect.x0 + ROW_CLIP_WIDTH_MARGIN, 10)
            sx1 = src_page.rect.x1 - ROW_CLIP_WIDTH_MARGIN
            dx0 = max(dest_page.rect.x0 + ROW_CLIP_WIDTH_MARGIN, 10)
            dx1 = dest_page.rect.x1 - ROW_CLIP_WIDTH_MARGIN

            source_clip = fitz.Rect(
                sx0,
                sorted_row["y_pt"] - pitch / 2,
                sx1,
                sorted_row["y_pt"] + pitch / 2,
            )
            destination_rect = fitz.Rect(
                dx0,
                dest_y - pitch / 2,
                dx1,
                dest_y + pitch / 2,
            )
            dest_page.show_pdf_page(
                destination_rect,
                source,
                sorted_row["page_no"],
                clip=source_clip,
                overlay=True,
                keep_proportion=False,
            )

        # Corrige a coluna Check-out: com uma só data, ela fica na primeira
        # linha (como no layout original); com várias, repete-se por linha.
        date_sources = {
            (row["date_page"], round(row["date_y_pt"], 1))
            for row in all_rows
            if row["date_page"] is not None and row["date_y_pt"] is not None
        }
        multiple_dates = len(date_sources) > 1

        if date_sources:
            for index, (sorted_row, (dest_page_no, dest_y, pitch)) in enumerate(
                zip(sorted_rows, slots)
            ):
                dest_page = target[dest_page_no]
                dx0 = max(
                    dest_page.rect.x0 + ROW_CLIP_WIDTH_MARGIN, 10
                )
                date_x1 = min(
                    dest_page.rect.x0 + 90,
                    dest_page.rect.x1 - 5,
                )
                date_band = fitz.Rect(
                    dx0,
                    dest_y - pitch / 2,
                    date_x1,
                    dest_y + pitch / 2,
                )
                dest_page.draw_rect(
                    date_band, color=None, fill=(1, 1, 1), overlay=True
                )

                should_print_date = multiple_dates or index == 0
                if (
                    should_print_date
                    and sorted_row["date_page"] is not None
                    and sorted_row["date_y_pt"] is not None
                ):
                    src_date_page = source[sorted_row["date_page"]]
                    sx0 = max(
                        src_date_page.rect.x0 + ROW_CLIP_WIDTH_MARGIN, 10
                    )
                    date_src_x1 = min(
                        src_date_page.rect.x0 + 90,
                        src_date_page.rect.x1 - 5,
                    )
                    source_date_clip = fitz.Rect(
                        sx0,
                        sorted_row["date_y_pt"] - pitch / 2,
                        date_src_x1,
                        sorted_row["date_y_pt"] + pitch / 2,
                    )
                    dest_page.show_pdf_page(
                        date_band,
                        source,
                        sorted_row["date_page"],
                        clip=source_date_clip,
                        overlay=True,
                        keep_proportion=False,
                    )

        target.save(output_path, garbage=4, deflate=True)
        ordem = "decrescente" if descending else "crescente"
        print(
            f"[checkout-order] OCR: {len(all_rows)} linha(s) em "
            f"{len(page_slots)} página(s), ordem {ordem}: "
            + ", ".join(str(r["uh"]) for r in sorted_rows),
            flush=True,
        )
        return output_path
    finally:
        if target is not None:
            target.close()
        source.close()


def sort_checkout_pdf(input_path, output_path=None, descending=False):
    """Ordena as linhas do relatório pela UH e devolve o PDF resultante.

    `descending=False` (por omissão) deixa a menor UH primeiro. Com
    `descending=True`, a maior fica primeiro e a menor por último.

    PDFs de texto são reordenados pelo método vetorial original. Quando o
    PDF não tem texto (a previsão de check-outs do Desbravador é gerada como
    imagem), as linhas são localizadas por OCR do Windows e as faixas são
    copiadas na nova ordem.

    Em caso de layout inesperado devolve `input_path` (o chamador imprime o
    original). Levanta exceção apenas em erros de ficheiro/PDF.
    """
    input_path = Path(input_path)
    if not input_path.is_file():
        raise FileNotFoundError(f"Arquivo não encontrado: {input_path}")

    output_path = (
        Path(output_path)
        if output_path
        else input_path.with_name(input_path.stem + "_ordenado_por_UH.pdf")
    )

    # O relatório do Desbravador pode vir como uma página de imagem (JPEGs),
    # sem nenhum span de texto. Nesse caso o método vetorial não encontra
    # linhas; usa-se o OCR como fallback.
    probe = fitz.open(input_path)
    try:
        if probe.is_encrypted:
            return input_path
        tem_texto = any(
            page.get_text("text").strip() for page in probe
        )
    finally:
        probe.close()

    if not tem_texto:
        print(
            "[checkout-order] PDF sem texto; a tentar OCR do Windows...",
            flush=True,
        )
        return _sort_checkout_pdf_ocr(
            input_path, output_path, descending=descending
        )

    source = fitz.open(input_path)
    try:
        if source.is_encrypted:
            return input_path

        target = fitz.open(input_path)
        try:
            all_rows: list[Row] = []
            page_slots: dict[int, list[Row]] = {}
            fallback_uh_x = None
            order = 0

            inherited_date_source = None
            for page_no, page in enumerate(source):
                rows, detected_x, inherited_date_source = detect_uh_rows(
                    page, page_no, fallback_uh_x, inherited_date_source
                )
                if detected_x is not None and fallback_uh_x is None:
                    fallback_uh_x = detected_x

                for row in rows:
                    row.original_order = order
                    order += 1
                    all_rows.append(row)
                    page_slots.setdefault(page_no, []).append(row)

            if not all_rows:
                print(
                    "[checkout-order] texto sem linhas UH; a tentar OCR...",
                    flush=True,
                )
                return _sort_checkout_pdf_ocr(
                    input_path, output_path, descending=descending
                )

            # Estima a altura/passo das linhas. Em páginas com apenas uma
            # linha, usa o passo mediano encontrado nas outras páginas.
            all_gaps = []
            for rows in page_slots.values():
                rows.sort(key=lambda r: r.y_center)
                ys = [r.y_center for r in rows]
                all_gaps.extend(
                    ys[i + 1] - ys[i]
                    for i in range(len(ys) - 1)
                    if 8 <= ys[i + 1] - ys[i] <= 30
                )

            if all_gaps:
                all_gaps.sort()
                global_pitch = all_gaps[len(all_gaps) // 2]
            else:
                global_pitch = ROW_PITCH_FALLBACK

            # Define os espaços de destino mantendo a posição das linhas
            # em cada página.
            slots = []
            for page_no, rows in page_slots.items():
                rows.sort(key=lambda r: r.y_center)
                for row in rows:
                    row.pitch = global_pitch
                    slots.append((page_no, row.y_center, global_pitch))

            # Ordem numérica; em caso de UH repetida, mantém a ordem
            # original. descending = maior primeiro, menor por último, para
            # a pilha da impressora ficar com o menor no topo.
            if descending:
                sorted_rows = sorted(
                    all_rows, key=lambda r: (-r.uh, r.original_order)
                )
            else:
                sorted_rows = sorted(
                    all_rows, key=lambda r: (r.uh, r.original_order)
                )

            if len(sorted_rows) != len(slots):
                raise RuntimeError("Quantidade de linhas e espaços não corresponde.")

            # Apaga apenas as faixas de dados; cabeçalhos, totais,
            # identificação do hotel e rodapé ficam intactos.
            for page_no, rows in page_slots.items():
                page = target[page_no]
                page_rect = page.rect
                x0 = max(page_rect.x0 + ROW_CLIP_WIDTH_MARGIN, 10)
                x1 = min(page_rect.x1 - ROW_CLIP_WIDTH_MARGIN, 585)

                for _, y_center, pitch in [s for s in slots if s[0] == page_no]:
                    band = fitz.Rect(
                        x0, y_center - pitch / 2,
                        x1, y_center + pitch / 2
                    )
                    page.draw_rect(
                        band, color=None, fill=(1, 1, 1), overlay=True
                    )

            # Copia cada linha original para o espaço da UH ordenada.
            for sorted_row, (dest_page_no, dest_y, pitch) in zip(sorted_rows, slots):
                src_page_no = sorted_row.page_no
                dest_page = target[dest_page_no]

                page_rect = source[src_page_no].rect
                x0 = max(page_rect.x0 + ROW_CLIP_WIDTH_MARGIN, 10)
                x1 = min(page_rect.x1 - ROW_CLIP_WIDTH_MARGIN, 585)

                source_clip = fitz.Rect(
                    x0, sorted_row.y_center - pitch / 2,
                    x1, sorted_row.y_center + pitch / 2
                )
                destination_rect = fitz.Rect(
                    x0, dest_y - pitch / 2,
                    x1, dest_y + pitch / 2
                )

                dest_page.show_pdf_page(
                    destination_rect,
                    source,
                    src_page_no,
                    clip=source_clip,
                    overlay=True,
                    keep_proportion=False,
                )

            # Corrige a coluna Check-out: quando o relatório tem mais do que
            # uma data, repete a data por linha; com uma única data, mantém a
            # data apenas na primeira linha, como no layout original.
            date_sources = {
                (r.checkout_date_page, r.checkout_date_y)
                for r in all_rows
                if r.checkout_date_page is not None and r.checkout_date_y is not None
            }
            multiple_dates = len(date_sources) > 1

            for index, (sorted_row, (dest_page_no, dest_y, pitch)) in enumerate(
                zip(sorted_rows, slots)
            ):
                dest_page = target[dest_page_no]
                page_rect = dest_page.rect
                x0 = max(page_rect.x0 + ROW_CLIP_WIDTH_MARGIN, 10)
                date_x1 = min(page_rect.x0 + 78, page_rect.x1 - 5)

                # Apaga qualquer data que tenha vindo na faixa copiada.
                date_band = fitz.Rect(
                    x0, dest_y - pitch / 2, date_x1, dest_y + pitch / 2
                )
                dest_page.draw_rect(
                    date_band, color=None, fill=(1, 1, 1), overlay=True
                )

                should_print_date = multiple_dates or index == 0
                if should_print_date and sorted_row.checkout_date_page is not None:
                    source_date_clip = fitz.Rect(
                        x0,
                        sorted_row.checkout_date_y - pitch / 2,
                        date_x1,
                        sorted_row.checkout_date_y + pitch / 2,
                    )
                    dest_page.show_pdf_page(
                        date_band,
                        source,
                        sorted_row.checkout_date_page,
                        clip=source_date_clip,
                        overlay=True,
                        keep_proportion=False,
                    )

            target.save(output_path, garbage=4, deflate=True)
        finally:
            target.close()
    finally:
        source.close()

    ordem = "decrescente" if descending else "crescente"
    print(
        f"[checkout-order] {len(all_rows)} linha(s) por UH ({ordem}) -> {output_path}",
        flush=True,
    )
    return output_path
