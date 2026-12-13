import ctypes
import os
import sys
import time
from pathlib import Path
from datetime import datetime, timezone
import requests
from flask import Flask, jsonify, render_template, request
from werkzeug.utils import secure_filename
import subprocess
from win32com.client import Dispatch
import fitz
import re
from html.parser import HTMLParser
import json
import pythoncom
import base64

try:
    from checkout_order import sort_checkout_pdf
except Exception as _checkout_order_err:
    sort_checkout_pdf = None
    print("[checkout-order] módulo indisponível:", _checkout_order_err)

RESOURCE_DIR = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
APP_DIR = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else RESOURCE_DIR
SUMATRA_PATH = RESOURCE_DIR / "tools" / "SumatraPDF.exe"

app=Flask(
    __name__,
    template_folder=str(RESOURCE_DIR / "templates"),
    static_folder=str(RESOURCE_DIR / "static"),
)
BASE_DIR=APP_DIR
DOWNLOADS_DIR=Path.home()/"Downloads"
TEMP_DIR=DOWNLOADS_DIR/"temp"
TEMP_DIR.mkdir(parents=True, exist_ok=True)


@app.after_request
def _aplicar_cors(resp):
    """O app escuta apenas em 127.0.0.1 (uso local). Liberar CORS em todas
    as respostas permite que a extensão do Desbravador (e a própria página)
    fale com a Central sem depender de proxy."""
    resp.headers.setdefault("Access-Control-Allow-Origin", "*")
    resp.headers.setdefault("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
    resp.headers.setdefault("Access-Control-Allow-Headers", "Content-Type")
    return resp


def get_temp_dir():
    return TEMP_DIR

def extrair_totais_relatorio(pdf_path):
    """
    Extrai os totais de UH e PAX de um relatório PDF
    do Desbravador.
    """

    documento = fitz.open(pdf_path)

    try:
        texto = "\n".join(
            pagina.get_text()
            for pagina in documento
        )

        return texto

    finally:
        documento.close()

def extrair_totais_checkin(texto):
    """
    Extrai os totais de UHs e PAX do relatório
    de previsão de Check-in.
    """

    match = re.search(
        r"Total\s+(\d+).*?"
        r"Total\s+(\d+)",
        texto,
        re.DOTALL
    )

    if not match:
        raise RuntimeError(
            "Não foi possível encontrar os totais "
            "de UH e PAX no relatório de Check-in."
        )

    uhs = int(match.group(1))
    pax = int(match.group(2))

    return {
        "uh": uhs,
        "pax": pax
    }

def extrair_totais_checkout(texto):
    """
    Extrai os totais de UHs e PAX do relatório
    de previsão de Check-out.

    O relatório apresenta os totais no final como:
        0
        10
        20
        Totais
        Totais do período 0
        10
        20

    Nesse formato:
        10 = UH
        20 = PAX
    """

    match = re.search(
        r"Totais do período\s+(\d+)\s+(\d+)\s+(\d+)",
        texto,
        re.DOTALL
    )

    if not match:
        raise RuntimeError(
            "Não foi possível encontrar os totais "
            "de UH e PAX no relatório de Check-out."
        )

    uhs = int(match.group(2))
    pax = int(match.group(3))

    return {
        "uh": uhs,
        "pax": pax
    }

def extrair_ocupacao_atual(texto):
    """
    Extrai as UHs ocupadas e o total de PAX
    do relatório de Café/Pensão.
    """

    match_pax = re.search(
        r"Total de PAX\s+(\d+)",
        texto,
        re.IGNORECASE
    )

    match_uh = re.search(
        r"Total de UHs Ocupadas\s+(\d+)",
        texto,
        re.IGNORECASE
    )

    if not match_pax:
        raise RuntimeError(
            "Não foi possível encontrar o Total de PAX "
            "no relatório de Café/Pensão."
        )

    if not match_uh:
        raise RuntimeError(
            "Não foi possível encontrar o Total de UHs "
            "Ocupadas no relatório de Café/Pensão."
        )

    return {
        "uh": int(match_uh.group(1)),
        "pax": int(match_pax.group(1))
    }

# Configure these optional files.
DESKTOP = Path(os.path.join(os.environ["USERPROFILE"], "Desktop"))
FICHA_HOSPEDES_PATH = DESKTOP / "Ficha_Hospedagem.docx"
INFORMATIVOS_PATH = DESKTOP / "Informativos_Hospedagem.docx"
INFORMATIVOS_ALL_UHS_PATH = DESKTOP / "Informativos_All_Uhs"
PRINT_CONFIRMATION=True
PRINT_FICHA_HOSPEDES=False
PRINT_INFORMATIVOS=False
PRINT_HOLD_SECONDS=5


def get_print_settings(overrides=None):
    overrides = overrides or {}
    return {
        "print_confirmation": overrides.get("print_confirmation", PRINT_CONFIRMATION),
        "print_ficha": overrides.get("print_ficha", PRINT_FICHA_HOSPEDES),
        "print_informativos": overrides.get("print_informativos", PRINT_INFORMATIVOS),
        "separar_grupo": overrides.get("separar_grupo", False),
    }

BASE_URL="https://desbravadorweb.com.br"
_desbravador_cookies=[]


# ============================================================
# RELATÓRIOS DO DESBRAVADOR
# ============================================================

RELATORIO_CHECKOUT_URL = (
    f"{BASE_URL}/relatorios/"
    "relatorioCheckoutPrevisao/imprimir"
)

RELATORIO_OCUPACAO_URL = (
    f"{BASE_URL}/relatorios/"
    "relatorioUhLiberadaOcupada/imprimir"
)

RELATORIO_CHECKIN_URL = (
    f"{BASE_URL}/relatorios/"
    "relatorioCheckinPrevisao/imprimir"
)

RELATORIO_GOVERNANCA_URL = (
    f"{BASE_URL}/relatorios/"
    "relatorioGovernanca/imprimir"
)

def build_session():
    session=requests.Session()
    for cookie in _desbravador_cookies:
        kwargs={}
        if cookie.get("domain"): kwargs["domain"]=cookie["domain"]
        if cookie.get("path"): kwargs["path"]=cookie["path"]
        session.cookies.set(cookie["name"],cookie["value"],**kwargs)
    return session

def baixar_relatorio(session, url, params, nome_arquivo):
    """
    Baixa um relatório do Desbravador e salva temporariamente como PDF.
    """

    headers = {
        "User-Agent": "Mozilla/5.0",
        "Accept": "application/pdf,*/*",
        "Referer": BASE_URL,
    }

    response = session.get(
        url,
        params=params,
        headers=headers,
        timeout=60
    )

    response.raise_for_status()

    # Verifica se o Desbravador realmente retornou PDF
    if not response.content.startswith(b"%PDF"):
        raise RuntimeError(
            "O Desbravador não retornou um PDF."
        )

    # Garante que a pasta temporária exista
    temp_dir = get_temp_dir()
    temp_dir.mkdir(parents=True, exist_ok=True)

    path = temp_dir / nome_arquivo

    # Salva o PDF
    path.write_bytes(response.content)

    # Confirma que o arquivo foi realmente criado
    if not path.exists():
        raise RuntimeError(
            f"O PDF não foi criado: {path}"
        )

    print(f"[relatório] PDF salvo em: {path}")
    print(f"[relatório] Tamanho: {path.stat().st_size} bytes")

    return path

def baixar_relatorio_pdf(session, url, params, nome_arquivo):
    """
    Baixa um relatório PDF do Desbravador.
    """

    headers = {
        "User-Agent": "Mozilla/5.0",
        "Accept": "application/pdf,*/*",
        "Referer": BASE_URL,
    }

    response = session.get(
        url,
        params=params,
        headers=headers,
        timeout=60
    )

    response.raise_for_status()

    if not response.content.startswith(b"%PDF"):
        raise RuntimeError(
            "O Desbravador não retornou um PDF."
        )

    path = get_temp_dir() / nome_arquivo

    path.write_bytes(response.content)

    if not path.exists():
        raise RuntimeError(
            f"PDF não foi criado: {path}"
        )

    return path

def baixar_relatorio_checkin_dia(session):
    """
    Gera o relatório detalhado de previsão de check-in
    para o dia atual.
    """

    data = datetime.now().strftime("%d/%m/%Y")

    params = [
        ("rel", "true"),
        ("tipoRelatorio", "DETALHADO"),
        ("pessoaTitular.id", ""),
        ("pessoaTitular.razaoNome", ""),
        ("dataInicio", data),
        ("dataFim", data),
        ("ordenacao", "UH"),
        ("exibirHospedeClassificacao", "on"),
        ("listarObservacaoDosHospedes", "on"),
        ("listarObservacaoPublicaDaHospedagem", "on"),
    ]

    return baixar_relatorio(
        session,
        RELATORIO_CHECKIN_URL,
        params,
        "relatorio_checkin_dia.pdf"
    )

def imprimir_relatorio_checkin_dia():
    """
    Gera e imprime o relatório de check-in do dia.
    """

    if not _desbravador_cookies:
        raise RuntimeError("Sessão não conectada.")


    session = build_session()
    pdf = None

    try:
        pdf = baixar_relatorio_checkin_dia(session)

        imprimir_pdf(pdf)

        return {
            "ok": True,
            "relatorio": "checkin",
            "data": datetime.now().strftime("%d/%m/%Y")
        }

    finally:
        if pdf and pdf.exists():
            try:
                time.sleep(PRINT_HOLD_SECONDS)
                pdf.unlink()
            except OSError:
                pass

def baixar_relatorio_governanca(session, andares, dias_entre_trocas=2):
    """
    Gera um relatório de Governança para os andares informados.
    """

    data = datetime.now().strftime("%d/%m/%Y")

    params = [
        ("rel", "true"),
        ("dataPesquisa", data),

        ("situacoes", "LIVRE"),
        ("situacoes", "OCUPADA"),
        ("situacoes", "MANUTENCAO"),
        ("situacoes", "LIMPEZA"),

        ("checkinPrevisto", "on"),

        ("observacaoHospedagemPublica", "on"),
        ("exibeHospedes", "on"),

        ("diasEntreTrocas", str(dias_entre_trocas)),
        ("tipoAgrupamento", "NENHUM"),
    ]

    # Adiciona os andares
    for andar in andares:
        params.append(("andares", str(andar)))

    nome = (
        "relatorio_governanca_"
        + "_".join(str(a) for a in andares)
        + ".pdf"
    )

    return baixar_relatorio(
        session,
        RELATORIO_GOVERNANCA_URL,
        params,
        nome
    )


def detectar_andares_governanca():
    """
    Detecta a estrutura dos andares a partir do MAPA de UHs.

    O MAPA de UHs lista todas as UHs do hotel, ocupadas ou não,
    então a estrutura fica estável (ao contrário das reservas, que
    só aparecem depois do check-in).

    Se alguma UH pertencer ao andar 0 (térreo):
        0, 1, 2, 3

    Caso contrário:
        1, 2, 3, 4
    """

    uhs = buscar_mapa_uhs().get("uhs") or []

    if not uhs:
        raise RuntimeError(
            "Não foi possível detectar os andares: "
            "o MAPA de UHs não retornou nenhuma UH."
        )

    if any(_uh_no_andar_zero(uh) for uh in uhs):
        return [0, 1, 2, 3]

    return [1, 2, 3, 4]

def _ler_dias_entre_trocas():
    """Lê o parâmetro comum aos dois relatórios de governança."""
    body = request.get_json(silent=True) or {}
    try:
        dias = int(body.get("dias_entre_trocas", 2))
    except (TypeError, ValueError):
        dias = 2
    return max(0, dias)


def _limpar_arquivos_governanca(arquivos):
    for arquivo in arquivos:
        if arquivo.exists():
            try:
                time.sleep(PRINT_HOLD_SECONDS)
                arquivo.unlink()
            except OSError:
                pass


def _preparar_governanca():
    """Sessão, andares e dias entre trocas usados pelos dois botões."""
    if not _desbravador_cookies:
        raise RuntimeError("Sessão não conectada.")

    dias_entre_trocas = _ler_dias_entre_trocas()
    session = build_session()
    andares = detectar_andares_governanca()

    print(f"[governança] Andares detectados: {andares}")
    return session, andares, dias_entre_trocas


def imprimir_relatorio_governanca():
    """Imprime apenas o relatório geral (todos os andares)."""
    session, andares, dias_entre_trocas = _preparar_governanca()

    arquivos = []
    try:
        pdf = baixar_relatorio_governanca(
            session,
            andares,
            dias_entre_trocas
        )
        arquivos.append(pdf)
        imprimir_pdf(pdf)

        return {
            "ok": True,
            "relatorio": "governanca",
            "andares": andares,
            "impressos": ["Governança - Todos os andares"]
        }
    finally:
        _limpar_arquivos_governanca(arquivos)


def imprimir_relatorio_camareiras():
    """Imprime um relatório individual por andar (camareiras)."""
    session, andares, dias_entre_trocas = _preparar_governanca()

    arquivos = []
    impressos = []
    try:
        for andar in andares:
            print(f"[camareiras] Imprimindo andar {andar}...")

            pdf = baixar_relatorio_governanca(
                session,
                [andar],
                dias_entre_trocas
            )

            arquivos.append(pdf)
            imprimir_pdf(pdf)
            impressos.append(f"Camareiras - Andar {andar}")

        return {
            "ok": True,
            "relatorio": "camareiras",
            "andares": andares,
            "impressos": impressos
        }
    finally:
        _limpar_arquivos_governanca(arquivos)


def get_reservas(session):
    url=f"{BASE_URL}/reserva/search"
    params={
        "length":70,"page":1,"valueSearch":"",
        "data.tipoPeriodo.value":"SELECIONE",
        "data.dataInicio.value":"","data.dataFim.value":"",
        "uh.tipoNomeUh.value":"SELECIONE","uh.nomeUh.value":"",
        "numeroReserva.value":"","titular.value":"",
        "situacao.value":"SELECIONE","localizador.value":"",
        "checkinsDoDia.value":"true","reservaOrigem.value":"",
        "channel.value":"true","simboloAdiantamento.value":"R$",
        "advancedFilterActive.value":"false","membership.value":""
    }
    headers={
        "User-Agent":"Mozilla/5.0",
        "Accept":"application/json, text/plain, */*",
        "X-Requested-With":"XMLHttpRequest",
        "Referer":f"{BASE_URL}/#/reserva/"
    }
    r=session.get(url,params=params,headers=headers,timeout=30)
    r.raise_for_status()
    return r.json()

def _numero_uh_reserva(quartos):
    """Menor número de UH da reserva; usado para ordenar os check-ins."""
    numeros=[]
    for uh in quartos or []:
        m=re.search(r"\d+", str(uh or ""))
        if m:
            numeros.append(int(m.group()))
    return min(numeros) if numeros else None


def _chave_ordem_reserva(reserva):
    numero = _numero_uh_reserva(reserva.get("quartos"))
    return (0, numero) if numero is not None else (1, 0)


def extrair_dados(data):
    reservas=[]
    for item in data.get("data",[]):
        hospedagens=item.get("details",{}).get("hospedagens",[])
        quartos=[h["abreviaturaUh"] for h in hospedagens if h.get("abreviaturaUh")]
        reservas.append({"id":item["id"],"quartos":quartos})
    # A lista de check-ins segue a UH crescente, como os relatórios.
    reservas.sort(key=_chave_ordem_reserva)
    return reservas

def listar_reservas_atuais():
    return extrair_dados(get_reservas(build_session()))

def baixar_pdf(session,reserva_id):
    url=f"{BASE_URL}/reserva/manter/gerarRelatorioConfirmacaoReserva/{reserva_id}"
    r=session.get(url,params={"rel":"true","mostraObservacao":"false"},timeout=60)
    r.raise_for_status()
    if "pdf" not in r.headers.get("Content-Type","").lower() and not r.content.startswith(b"%PDF"):
        raise RuntimeError("Resposta não parece ser um PDF.")
    path=get_temp_dir()/f"temp_{secure_filename(str(reserva_id))}.pdf"
    path.write_bytes(r.content)
    return path

def filtrar_pdf_confirmacao(pdf_path):
    pdf_path = Path(pdf_path)

    documento = fitz.open(pdf_path)

    for numero_pagina in range(len(documento)):

        pagina = documento[numero_pagina]

        ocorrencias = pagina.search_for("Informações importantes")

        if ocorrencias:

            inicio = ocorrencias[0]

            print(
                f'"Informações importantes" encontrada na página '
                f'{numero_pagina + 1}'
            )

            # Mantém a página no tamanho e orientação originais.
            # O corte é feito no sistema visual da página.
            area_remover = fitz.Rect(
                pagina.rect.x0,
                inicio.y0,
                pagina.rect.x1,
                pagina.rect.y1
            )

            pagina.add_redact_annot(
                area_remover,
                fill=(1, 1, 1)
            )

            pagina.apply_redactions()

            # Remove todas as páginas posteriores
            if numero_pagina + 1 < len(documento):
                documento.delete_pages(
                    from_page=numero_pagina + 1,
                    to_page=len(documento) - 1
                )

            break

    # Salva em um novo arquivo
    arquivo_filtrado = (
        pdf_path.parent /
        f"{pdf_path.stem}_filtrado.pdf"
    )

    documento.save(arquivo_filtrado)
    documento.close()

    return arquivo_filtrado


# ============================================================
# CONFIRMAÇÃO POR UH (reservas de grupo / múltiplas UHs)
# ============================================================

CONFIRMACAO_PAGE_W = 842.0
CONFIRMACAO_PAGE_H = 595.0
CONFIRMACAO_ESCALA = 2.5


def _brl_para_float(valor):
    if valor is None:
        return 0.0
    texto = re.sub(r"[^\d,.-]", "", str(valor))
    if not texto:
        return 0.0
    if "," in texto and "." in texto:
        texto = texto.replace(".", "").replace(",", ".")
    else:
        texto = texto.replace(",", ".")
    try:
        return float(texto)
    except ValueError:
        return 0.0


def _formatar_brl(valor):
    texto = f"{abs(float(valor)):,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")
    return ("-" if valor < 0 else "") + "R$ " + texto


def _parse_tabela_quarto_confirmacao(texto):
    """Lê as 10 linhas da tabela de uma UH no relatório de confirmação."""
    linhas = [linha.strip() for linha in texto.splitlines() if linha.strip()]
    if len(linhas) < 10:
        return None
    if not (re.match(r"^\d{2}/\d{2}/\d{2}$", linhas[0]) and re.match(r"^\d{2}/\d{2}/\d{2}$", linhas[1])):
        return None
    if not linhas[2].isdigit() or not linhas[3].isdigit():
        return None
    if not re.match(r"^[0-9A-Za-z-]{1,8}$", linhas[4]):
        return None
    return {
        "data_in": linhas[0],
        "data_out": linhas[1],
        "noites": int(linhas[2]),
        "qtd_uhs": int(linhas[3]),
        "uh": linhas[4],
        "tipo_uh": linhas[5],
        "total": _brl_para_float(linhas[6]),
        "diferenca": _brl_para_float(linhas[7]),
        "adiantamento": _brl_para_float(linhas[8]),
        "situacao": linhas[9],
    }


def _parse_pax_confirmacao(texto):
    m = re.search(
        r"PAX\s+(\d+)\s+Pax\s+Pagante\s+(\d+)\s+Pax\s+Free\s*-\s*Total:(\d+)",
        texto,
        re.I,
    )
    if m:
        return int(m.group(3))
    m = re.search(r"Total:(\d+)", texto)
    return int(m.group(1)) if m else 0


def _valor_apos_rotulo_confirmacao(texto, rotulo_regex, numero=False):
    m = re.search(rotulo_regex + r"\s*((?:R\$\s*)?[\d.,]+)", texto, re.I)
    if not m:
        return None
    valor = m.group(1).strip()
    if numero:
        try:
            return int(re.sub(r"\D", "", valor))
        except ValueError:
            return None
    return _brl_para_float(valor)


def _extrair_totais_confirmacao(texto):
    return {
        "uhs": _valor_apos_rotulo_confirmacao(texto, r"Total de UHs", numero=True),
        "pax": _valor_apos_rotulo_confirmacao(texto, r"Total de PAX", numero=True),
        "diarias": _valor_apos_rotulo_confirmacao(texto, r"Total em di.{1,4}rias"),
        "diferenca": _valor_apos_rotulo_confirmacao(texto, r"Total diferen.{1,4}a em di.{1,4}rias"),
        "adiantamento": _valor_apos_rotulo_confirmacao(texto, r"Total de adiantamentos confirmados"),
        "total_reserva": _valor_apos_rotulo_confirmacao(texto, r"Total da Reserva"),
        "restante": _valor_apos_rotulo_confirmacao(texto, r"Total Restante"),
    }


def _inicia_secao_confirmacao(texto):
    """Blocos que não pertencem à linha da UH (totais, termos, etc.)."""
    inicio = texto.strip()
    if not inicio:
        return False
    return inicio.startswith((
        "Total",
        "Informa",
        "*",
        "LOCALIZA",
        "RESERVAS",
        "FAÇA UM PIX",
        "FA�A UM PIX",
        "FACA UM PIX",
        "CNPJ",
        "POL",
        "Parcelamento",
        "BANCO",
        "AG:",
        "Cc:",
        "No ato",
        "Uso de m",
        "Check-in",
    ))


def _extrair_quartos_confirmacao(documento):
    """Encontra cada linha de UH e a faixa vertical ocupada por ela."""
    quartos = []
    for numero_pagina in range(documento.page_count):
        pagina = documento[numero_pagina]
        blocos = list(pagina.get_text("blocks"))
        tabelas = []
        for bloco in blocos:
            info = _parse_tabela_quarto_confirmacao(bloco[4])
            if info:
                tabelas.append({"bbox": bloco[:4], "info": info})
        tabelas.sort(key=lambda item: item["bbox"][0])

        # A faixa da UH pode terminar antes de um bloco de totais ou de
        # termos que fica na mesma página. O QR do FNRH é uma imagem e
        # também precisa entrar no recorte.
        imagens_pagina = []
        for imagem in pagina.get_images(full=True):
            try:
                imagens_pagina.extend(pagina.get_image_rects(imagem[0]))
            except Exception:
                pass

        for indice, tabela in enumerate(tabelas):
            inicio = max(0.0, tabela["bbox"][0] - 2.0)
            if indice + 1 < len(tabelas):
                limite = tabelas[indice + 1]["bbox"][0] - 2.0
            else:
                limite = 550.0
            if limite <= inicio:
                limite = inicio + 20.0

            # A confirmação é impressa com rotação de 90°: o x do bloco
            # vira a posição vertical na página exibida.
            blocos_coluna = sorted(
                [
                    bloco for bloco in blocos
                    if bloco[0] >= inicio and bloco[0] < limite and bloco[0] < 550.0
                ],
                key=lambda item: item[0],
            )
            blocos_quarto = []
            limite_secao = limite
            for bloco in blocos_coluna:
                if _inicia_secao_confirmacao(bloco[4]):
                    limite_secao = min(limite_secao, bloco[0] - 2.0)
                    break
                blocos_quarto.append(bloco)

            max_texto = max(
                [bloco[2] for bloco in blocos_quarto] + [tabela["bbox"][2]]
            )
            max_imagem = max(
                [
                    retangulo.x1 for retangulo in imagens_pagina
                    if retangulo.x0 >= inicio and retangulo.x0 < limite
                    and retangulo.x0 < 550.0
                ] + [0.0]
            )
            max_x1 = max(max_texto, max_imagem)
            fim = min(
                550.0,
                limite_secao,
                max(inicio + 30.0, max_x1 + 3.0),
            )
            texto_coluna = "\n".join(
                bloco[4] for bloco in sorted(blocos_quarto, key=lambda item: item[1])
            )
            quartos.append({
                "pagina": numero_pagina,
                "inicio": inicio,
                "fim": fim,
                "info": tabela["info"],
                "texto_coluna": texto_coluna,
                "pax": _parse_pax_confirmacao(texto_coluna),
                "ordem_relatorio": len(quartos),
            })
    return quartos


def _localizar_faixa_totais_confirmacao(documento):
    """Localiza o bloco oficial de totais do grupo no relatório."""
    melhor = None
    for numero_pagina in range(documento.page_count):
        pagina = documento[numero_pagina]
        blocos = []
        for bloco in pagina.get_text("blocks"):
            texto = bloco[4].strip()
            if texto.startswith((
                "Total de UHs",
                "Total de PAX",
                "Total em di",
                "Total diferen",
                "Total de adiantamentos",
                "Total Restante",
                "Total da Reserva",
            )):
                blocos.append(bloco)
        if not blocos:
            continue
        if melhor is None or len(blocos) > len(melhor["blocos"]):
            melhor = {
                "pagina": numero_pagina,
                "y0": max(0.0, min(bloco[0] for bloco in blocos) - 4.0),
                "y1": min(550.0, max(bloco[2] for bloco in blocos) + 4.0),
                "blocos": blocos,
            }
    return melhor


def _desenhar_totais_grupo_confirmacao(pagina, y, totais):
    """Fallback: desenha os totais do grupo se o bloco original não existir."""
    cor_rotulo = (0.44, 0.44, 0.44)
    cor_valor = (0.08, 0.08, 0.08)

    def formatar(valor, numero=False):
        if valor is None:
            return "—"
        if numero:
            return str(valor)
        return _formatar_brl(valor)

    linhas_esquerda = [
        ("Total de UHs", formatar(totais.get("uhs"), numero=True)),
        ("Total de PAX", formatar(totais.get("pax"), numero=True)),
        ("Total em diárias", formatar(totais.get("diarias"))),
        ("Total diferença em diárias", formatar(totais.get("diferenca"))),
    ]
    linhas_direita = [
        ("Total da Reserva", formatar(totais.get("total_reserva"))),
        ("Adiantamentos confirmados", formatar(totais.get("adiantamento"))),
        (None, None),
        ("Total Restante", formatar(totais.get("restante"))),
    ]

    for pos, (rotulo, valor) in enumerate(linhas_esquerda):
        y_linha = y + pos * 15
        pagina.insert_text(
            (160, y_linha), rotulo,
            fontname="heit", fontsize=8.0, color=cor_rotulo,
        )
        _texto_direita_confirmacao(
            pagina, 300, y_linha, valor, "hebo", 8.5, cor_valor
        )

    for pos, (rotulo, valor) in enumerate(linhas_direita):
        if rotulo is None:
            continue
        y_linha = y + (0 if pos == 0 else (15 if pos == 1 else 45))
        pagina.insert_text(
            (408, y_linha), rotulo,
            fontname="heit", fontsize=8.0, color=cor_rotulo,
        )
        _texto_direita_confirmacao(
            pagina, 600, y_linha, valor, "hebo", 8.5, cor_valor
        )


def _chave_uh_confirmacao(uh):
    partes = re.findall(r"\d+|\D+", str(uh))
    return tuple((0, int(parte)) if parte.isdigit() else (1, parte.upper()) for parte in partes)


def _quartos_ativos_confirmacao(quartos_todos):
    """Remove linhas sem UH e UHs canceladas; devolve a lista ordenada."""
    quartos_validos = [
        q for q in quartos_todos
        if str(q["info"]["uh"]).strip() not in ("", "-")
    ]
    sem_uh = len(quartos_todos) - len(quartos_validos)

    quartos = [
        q for q in quartos_validos
        if "cancel" not in str(q["info"]["situacao"]).lower()
    ]
    cancelados = len(quartos_validos) - len(quartos)

    quartos.sort(
        key=lambda q: (
            _chave_uh_confirmacao(q["info"]["uh"]),
            q["info"]["data_in"],
            q["ordem_relatorio"],
        )
    )
    return quartos, cancelados, sem_uh


def listar_uhs_ativas_confirmacao(pdf_path):
    """Lista as UHs ativas de uma confirmação já baixada, em ordem crescente."""
    documento = fitz.open(pdf_path)
    try:
        quartos_todos = _extrair_quartos_confirmacao(documento)
        if not quartos_todos:
            return []
        quartos, _, _ = _quartos_ativos_confirmacao(quartos_todos)
        return [q["info"]["uh"] for q in quartos]
    finally:
        documento.close()


def _texto_direita_confirmacao(pagina, x_direita, y, texto, fonte, tamanho, cor):
    largura = fitz.get_text_length(texto, fontname=fonte, fontsize=tamanho)
    pagina.insert_text(
        (x_direita - largura, y),
        texto,
        fontname=fonte,
        fontsize=tamanho,
        color=cor,
    )


def gerar_confirmacoes_por_quarto(pdf_path, reserva_id, quartos_esperados=None):
    """Gera um PDF de confirmação por UH, preservando cabeçalho e linha da UH.

    Para uma reserva de uma única UH sem grupo, devolve o filtro já existente,
    mantendo exatamente o documento que a recepção já conhece.
    """
    pdf_path = Path(pdf_path)
    documento = fitz.open(pdf_path)
    gerados = []

    try:
        pagina1 = documento[0]
        texto_pagina1 = pagina1.get_text("text")
        texto_completo = "\n".join(
            pagina.get_text("text") for pagina in documento
        )

        m_tipo = re.search(r"Tipo de faturamento\s+([^\n]+)", texto_pagina1, re.I)
        tipo_faturamento = (m_tipo.group(1).strip() if m_tipo else "")
        if not tipo_faturamento:
            m_tipo = re.search(r"Tipo de faturamento\s+([^\n]+)", texto_completo, re.I)
            tipo_faturamento = (m_tipo.group(1).strip() if m_tipo else "")
        eh_grupo = tipo_faturamento.upper().startswith("GRUPO")

        quartos_todos = _extrair_quartos_confirmacao(documento)
        if not quartos_todos:
            raise RuntimeError("Não foi possível encontrar as UHs no PDF de confirmação.")

        # Linhas sem UH e UHs canceladas não devem gerar via.
        quartos, cancelados, sem_uh = _quartos_ativos_confirmacao(quartos_todos)
        if sem_uh:
            print(f"[confirmacao] {sem_uh} linha(s) sem UH ignorada(s).")
        if cancelados:
            print(f"[confirmacao] {cancelados} UH(s) cancelada(s) ignorada(s).")
        if not quartos:
            raise RuntimeError("A confirmação não contém UHs ativas para imprimir.")

        if quartos_esperados is not None and len(quartos_todos) != len(quartos_esperados):
            print(
                f"[confirmacao] PDF contém {len(quartos_todos)} UH(s) no relatório "
                f"({len(quartos)} ativa(s)); API informa {len(quartos_esperados)}."
            )

        # Uma única UH fora de grupo continua no formato oficial já usado.
        if len(quartos_todos) == 1 and not eh_grupo:
            filtrado = filtrar_pdf_confirmacao(pdf_path)
            info = quartos[0]["info"]
            return [{
                "path": filtrado,
                "uh": info["uh"],
                "rotulo": f"UH {info['uh']}",
                "indice": 1,
                "total": 1,
            }]

        totais = _extrair_totais_confirmacao(texto_completo)

        # A altura do cabeçalho varia quando o titular ocupa duas linhas
        # (comum em grupos). Localiza a faixa real dos títulos da tabela
        # em vez de assumir sempre a posição 214/226.
        cabecalho_tabela_y0, cabecalho_tabela_y1 = 214.0, 226.0
        for bloco in pagina1.get_text("blocks"):
            texto_bloco = bloco[4]
            if (
                "Data In" in texto_bloco
                and "Data Out" in texto_bloco
                and "Qtde UHs" in texto_bloco
            ):
                y0_bloco = float(bloco[0])
                y1_bloco = float(bloco[2])
                if 150.0 <= y0_bloco <= 300.0 and y1_bloco > y0_bloco:
                    cabecalho_tabela_y0 = y0_bloco
                    cabecalho_tabela_y1 = y1_bloco
                break

        altura_cabecalho = max(100.0, cabecalho_tabela_y0)
        altura_cabecalho_tabela = max(8.0, cabecalho_tabela_y1 - cabecalho_tabela_y0)
        cabecalho = pagina1.get_pixmap(
            clip=fitz.Rect(0, 0, CONFIRMACAO_PAGE_W, altura_cabecalho),
            matrix=fitz.Matrix(CONFIRMACAO_ESCALA, CONFIRMACAO_ESCALA),
            alpha=False,
        )
        cabecalho_tabela = pagina1.get_pixmap(
            clip=fitz.Rect(0, cabecalho_tabela_y0, CONFIRMACAO_PAGE_W, cabecalho_tabela_y1),
            matrix=fitz.Matrix(CONFIRMACAO_ESCALA, CONFIRMACAO_ESCALA),
            alpha=False,
        )

        # O fim da confirmação (totais do grupo) é o mesmo em todas as vias.
        faixa_totais = _localizar_faixa_totais_confirmacao(documento)
        imagem_totais = None
        altura_totais = 68.0
        if faixa_totais:
            pagina_totais = documento[faixa_totais["pagina"]]
            imagem_totais = pagina_totais.get_pixmap(
                clip=fitz.Rect(0, faixa_totais["y0"], CONFIRMACAO_PAGE_W, faixa_totais["y1"]),
                matrix=fitz.Matrix(CONFIRMACAO_ESCALA, CONFIRMACAO_ESCALA),
                alpha=False,
            )
            altura_totais = faixa_totais["y1"] - faixa_totais["y0"]

        total_geral = len(quartos)
        contagem_uh = {}
        for quarto in quartos:
            uh_quarto = quarto["info"]["uh"]
            contagem_uh[uh_quarto] = contagem_uh.get(uh_quarto, 0) + 1

        for indice, quarto in enumerate(quartos, start=1):
            info = quarto["info"]
            periodo_uh = ""
            if contagem_uh.get(info["uh"], 0) > 1:
                periodo_uh = f" — {info['data_in']} a {info['data_out']}"
            pagina_origem = documento[quarto["pagina"]]
            imagem_quarto = pagina_origem.get_pixmap(
                clip=fitz.Rect(0, quarto["inicio"], CONFIRMACAO_PAGE_W, quarto["fim"]),
                matrix=fitz.Matrix(CONFIRMACAO_ESCALA, CONFIRMACAO_ESCALA),
                alpha=False,
            )

            novo = fitz.open()
            caminho = None
            try:
                pagina = novo.new_page(width=CONFIRMACAO_PAGE_W, height=CONFIRMACAO_PAGE_H)
                pagina.insert_image(
                    fitz.Rect(0, 0, CONFIRMACAO_PAGE_W, altura_cabecalho),
                    pixmap=cabecalho,
                )

                # Título simples no espaço em branco do topo, sem faixa.
                if eh_grupo or total_geral > 1:
                    titulo_topo = f"GRUPO ({indice}/{total_geral})"
                    cor_titulo = (0.70, 0.12, 0.10)
                else:
                    titulo_topo = f"CONFIRMAÇÃO INDIVIDUAL ({indice}/{total_geral})"
                    cor_titulo = (0.10, 0.30, 0.75)

                tamanho_titulo = 12.0
                while tamanho_titulo > 8.0 and fitz.get_text_length(
                    titulo_topo, fontname="hebo", fontsize=tamanho_titulo
                ) > 760:
                    tamanho_titulo -= 0.5
                largura_titulo = fitz.get_text_length(
                    titulo_topo, fontname="hebo", fontsize=tamanho_titulo
                )
                pagina.insert_text(
                    ((CONFIRMACAO_PAGE_W - largura_titulo) / 2, 16),
                    titulo_topo,
                    fontname="hebo",
                    fontsize=tamanho_titulo,
                    color=cor_titulo,
                )

                y_tabela = altura_cabecalho
                pagina.insert_image(
                    fitz.Rect(0, y_tabela, CONFIRMACAO_PAGE_W, y_tabela + altura_cabecalho_tabela),
                    pixmap=cabecalho_tabela,
                )
                y_quarto = y_tabela + altura_cabecalho_tabela + 2

                altura_max = max(100.0, 535.0 - y_quarto - 12.0 - altura_totais)
                altura_quarto = min(quarto["fim"] - quarto["inicio"], altura_max)
                pagina.insert_image(
                    fitz.Rect(0, y_quarto, CONFIRMACAO_PAGE_W, y_quarto + altura_quarto),
                    pixmap=imagem_quarto,
                )

                y_totais = y_quarto + altura_quarto + 12.0
                if imagem_totais is not None:
                    pagina.insert_image(
                        fitz.Rect(0, y_totais, CONFIRMACAO_PAGE_W, y_totais + altura_totais),
                        pixmap=imagem_totais,
                    )
                else:
                    _desenhar_totais_grupo_confirmacao(pagina, y_totais, totais)

                pagina.draw_line(
                    fitz.Point(20, 556),
                    fitz.Point(CONFIRMACAO_PAGE_W - 20, 556),
                    color=(0.78, 0.78, 0.78),
                    width=0.5,
                )
                rotulo_confirmacao = (
                    "Confirmação de grupo"
                    if (eh_grupo or total_geral > 1)
                    else "Confirmação individual"
                )
                pagina.insert_text(
                    (20, 570),
                    f"{rotulo_confirmacao} — Reserva #{reserva_id} — UH {info['uh']} "
                    f"({indice}/{total_geral}){periodo_uh}",
                    fontname="helv",
                    fontsize=7.4,
                    color=(0.45, 0.45, 0.45),
                )
                _texto_direita_confirmacao(
                    pagina, CONFIRMACAO_PAGE_W - 20, 570,
                    "Página 1 de 1", "helv", 7.4, (0.45, 0.45, 0.45),
                )

                nome = (
                    f"temp_confirmacao_{secure_filename(str(reserva_id))}_"
                    f"{secure_filename(str(info['uh']))}_{indice}.pdf"
                )
                caminho = get_temp_dir() / nome
                novo.save(caminho, garbage=3, deflate=True)
                gerados.append({
                    "path": caminho,
                    "uh": info["uh"],
                    "rotulo": f"UH {info['uh']} ({indice}/{total_geral}){periodo_uh}",
                    "indice": indice,
                    "total": total_geral,
                })
            except Exception:
                if caminho is not None:
                    try:
                        caminho.unlink()
                    except OSError:
                        pass
                raise
            finally:
                novo.close()

        return gerados
    except Exception:
        for item in gerados:
            try:
                item["path"].unlink()
            except OSError:
                pass
        raise
    finally:
        documento.close()

def _normalize_printer_name(item):
    if isinstance(item, (tuple, list)):
        for idx in (2, 1, 0):
            if idx < len(item) and isinstance(item[idx], str):
                candidate = item[idx].strip()
                if candidate:
                    if idx == 2 and "," in candidate:
                        candidate = candidate.split(",")[0].strip()
                    if candidate:
                        return candidate
    elif isinstance(item, str):
        return item.strip()
    return None


def get_printers():
    if os.name != "nt":
        return []
    try:
        import win32print
        printers=[]
        for item in win32print.EnumPrinters(2):
            name = _normalize_printer_name(item)
            if name:
                printers.append(name)
        return sorted(set(printers))
    except Exception as exc:
        print(f"[print] get_printers falhou: {exc}")
        return []


def imprimir_via_shell32(path, printer_name=None):
    if os.name != "nt":
        return None

    try:
        shell32 = getattr(ctypes.windll, "shell32", None)
        execute = getattr(shell32, "ShellExecuteW", None)
        if execute is None:
            return None

        if printer_name:
            printer_name = str(printer_name).strip()
            result = execute(None, "printto", str(path.resolve()), printer_name, str(path.parent), 0)
            print(f"[print] ShellExecuteW printer={printer_name} result={result}")
            return result

        return execute(None, "print", str(path.resolve()), None, str(path.parent), 1)
    except Exception as exc:
        print(f"[print] ShellExecuteW falhou: {exc}")
        return None


def set_default_printer(printer_name):
    if os.name != "nt" or not printer_name:
        return False

    try:
        import win32print
        if hasattr(win32print, "SetDefaultPrinter"):
            win32print.SetDefaultPrinter(printer_name)
            return True
    except Exception as exc:
        print(f"[print] Não foi possível definir a impressora padrão: {exc}")

    return False


def imprimir_arquivo(path, printer_name=None):
    path=Path(path)
    if not path.exists(): raise FileNotFoundError(f"Arquivo não encontrado: {path}")

    if os.name == "nt":
        try:
            if printer_name:
                result = imprimir_via_shell32(path, printer_name=printer_name)
                if result is not None and result > 32:
                    return
            os.startfile(str(path.resolve()), "print")
            return
        except Exception as exc:
            print(f"[print] fallback os.startfile falhou: {exc}")

    raise RuntimeError("Impressão não disponível neste ambiente.")


def imprimir_pdf(path):
    if not SUMATRA_PATH.exists():
        raise FileNotFoundError(
            f"SumatraPDF não encontrado: {SUMATRA_PATH}"
        )

    path = Path(path).resolve()

    if not path.exists():
        raise FileNotFoundError(
            f"PDF não encontrado: {path}"
        )

    comando = [
        str(SUMATRA_PATH),
        "-print-to-default",
        str(path)
    ]

    resultado = subprocess.run(
        comando,
        capture_output=True,
        text=True,
        timeout=60
    )

    if resultado.returncode != 0:
        raise RuntimeError(
            f"SumatraPDF retornou código {resultado.returncode}.\n"
            f"{resultado.stderr}"
        )

def imprimir_docx(path, printer_name=None):
    path = Path(path).resolve()

    if not path.exists():
        raise FileNotFoundError(
            f"Arquivo não encontrado: {path}"
        )
    pythoncom.CoInitialize()
    word = Dispatch("Word.Application")
    document = None

    try:
        word.Visible = False
        word.DisplayAlerts = False

        document = word.Documents.Open(
            str(path),
            ReadOnly=True,
            AddToRecentFiles=False,
            ConfirmConversions=False,
            NoEncodingDialog=True
        )

        document.PrintOut(
            Background=False
        )

    finally:
        if document is not None:
            try:
                document.Close(
                    SaveChanges=False
                )
            except Exception:
                pass

        try:
            word.Quit(
                SaveChanges=False
            )
        except Exception:
            pass
        pythoncom.CoUninitialize()

def opcional(path,nome):
    if not path: raise RuntimeError(f"{nome} está ativado, mas sem caminho configurado.")
    p=Path(path)
    if not p.exists(): raise FileNotFoundError(f"{nome} não encontrado: {p}")
    return p

def obter_informativo(quarto):
    """
    Procura o informativo pelo número do quarto,
    independentemente do restante do nome do arquivo.
    """

    if not INFORMATIVOS_ALL_UHS_PATH.exists():
        return INFORMATIVOS_PATH

    numero_quarto = re.sub(r"\D", "", str(quarto))

    if not numero_quarto:
        return INFORMATIVOS_PATH

    # Primeiro procura o número EXATO no nome
    for arquivo in INFORMATIVOS_ALL_UHS_PATH.glob("*.docx"):
        numeros_no_nome = re.findall(r"\d+", arquivo.stem)

        if numero_quarto in numeros_no_nome:
            return arquivo

    # Depois aceita diferença apenas de zeros à esquerda
    numero_sem_zeros = str(int(numero_quarto))

    for arquivo in INFORMATIVOS_ALL_UHS_PATH.glob("*.docx"):
        numeros_no_nome = re.findall(r"\d+", arquivo.stem)

        if numero_sem_zeros in numeros_no_nome:
            return arquivo

    return INFORMATIVOS_PATH

def imprimir_checkin(reserva, printer_name=None, print_settings=None):
    if not _desbravador_cookies: raise RuntimeError("Sessão não conectada.")
    settings = get_print_settings(print_settings)
    hold_seconds = int((print_settings or {}).get("print_hold_seconds", PRINT_HOLD_SECONDS))
    quartos=reserva["quartos"]
    session=build_session()
    quantidade=1 if len(quartos)>2 else max(len(quartos),1)
    impressos=[]

    if not settings["separar_grupo"]:
        # Modelo antigo: ficha/informativo como sempre e uma confirmação
        # completa do grupo. Com duas UHs, imprime o informativo da maior
        # para a menor para a pilha final ficar crescente.
        quartos_info = quartos
        if 1 < len(quartos) <= 2:
            quartos_info = sorted(quartos, key=_chave_uh_confirmacao, reverse=True)

        for _ in range(quantidade):
            if settings["print_ficha"]:
                imprimir_docx(opcional(FICHA_HOSPEDES_PATH,"Ficha_Hospedagem"), printer_name=printer_name)
                impressos.append("Ficha_Hospedagem")
            if settings["print_informativos"]:
                quarto = quartos_info[_] if _ < len(quartos_info) else quartos_info[0]
                informativo = obter_informativo(quarto)

                imprimir_docx(
                    opcional(informativo, "Informativo"),
                    printer_name=printer_name
                )

                impressos.append(f"Informativo - Quarto {quarto}")

        if settings["print_confirmation"]:
            pdf = None
            confirmacoes = []
            alguma_impressa = False

            try:
                pdf = baixar_pdf(session, reserva["id"])
                pdf_filtrado = filtrar_pdf_confirmacao(pdf)
                confirmacoes = [{"path": pdf_filtrado}]
                quantidade_confirmacao = 1 if len(quartos) > 2 else max(len(quartos), 1)

                for _ in range(quantidade_confirmacao):
                    imprimir_pdf(pdf_filtrado)
                    alguma_impressa = True
                    impressos.append(f"Confirmação #{reserva['id']}")

            finally:
                if alguma_impressa:
                    time.sleep(hold_seconds)
                for confirmacao in confirmacoes:
                    try:
                        confirmacao["path"].unlink()
                    except OSError:
                        pass
                if pdf and pdf.exists():
                    try:
                        pdf.unlink()
                    except OSError:
                        pass

        return {"reserva_id":reserva["id"],"quartos":quartos,"impressos":impressos}

    # Modelo novo: uma confirmação por UH ativa. Com informativos ligados,
    # imprime o informativo de cada UH junto da respetiva confirmação.
    pdf = None
    confirmacoes = []
    alguma_impressa = False

    try:
        for _ in range(quantidade):
            if settings["print_ficha"]:
                imprimir_docx(opcional(FICHA_HOSPEDES_PATH,"Ficha_Hospedagem"), printer_name=printer_name)
                impressos.append("Ficha_Hospedagem")

        if settings["print_confirmation"] or settings["print_informativos"]:
            pdf = baixar_pdf(session, reserva["id"])

        if settings["print_confirmation"]:
            confirmacoes = gerar_confirmacoes_por_quarto(
                pdf, reserva["id"], quartos
            )

            # A lista gerada está em UH crescente. Imprimir da maior para a
            # menor deixa a pilha final em ordem crescente.
            uhs_com_informativo = set()
            for confirmacao in reversed(confirmacoes):
                if settings["print_informativos"]:
                    uh = confirmacao["uh"]
                    if uh not in uhs_com_informativo:
                        uhs_com_informativo.add(uh)
                        imprimir_docx(
                            opcional(obter_informativo(uh), "Informativo"),
                            printer_name=printer_name
                        )
                        impressos.append(f"Informativo - Quarto {uh}")

                imprimir_pdf(confirmacao["path"])
                alguma_impressa = True
                impressos.append(
                    f"Confirmação #{reserva['id']} - {confirmacao['rotulo']}"
                )

        elif settings["print_informativos"]:
            # "Só informativo": usa as UHs ativas do PDF, não as canceladas.
            uhs_ativas = listar_uhs_ativas_confirmacao(pdf)
            uhs_com_informativo = set()
            for uh in reversed(uhs_ativas):
                if uh in uhs_com_informativo:
                    continue
                uhs_com_informativo.add(uh)
                imprimir_docx(
                    opcional(obter_informativo(uh), "Informativo"),
                    printer_name=printer_name
                )
                alguma_impressa = True
                impressos.append(f"Informativo - Quarto {uh}")

    finally:
        if alguma_impressa:
            time.sleep(hold_seconds)
        for confirmacao in confirmacoes:
            try:
                confirmacao["path"].unlink()
            except OSError:
                pass
        if pdf and pdf.exists():
            try:
                pdf.unlink()
            except OSError:
                pass

    return {"reserva_id":reserva["id"],"quartos":quartos,"impressos":impressos}

@app.get("/")
def index():
    return render_template("index.html",
        connected=bool(_desbravador_cookies),
        print_confirmation=PRINT_CONFIRMATION,
        print_ficha=PRINT_FICHA_HOSPEDES,
        print_informativos=PRINT_INFORMATIVOS)

@app.route("/api/session", methods=["POST", "OPTIONS"])
def receive_session():
    global _desbravador_cookies
    if request.method == "OPTIONS":
        return ("", 204, _cors_headers())

    body=request.get_json(silent=True) or {}
    cookies=body.get("cookies")
    if not isinstance(cookies,list) or not cookies:
        return jsonify(error="Lista de cookies ausente ou vazia."),400
    clean=[{"name":c["name"],"value":c["value"],
            "domain":c.get("domain"),"path":c.get("path","/")}
           for c in cookies if c.get("name") and "value" in c]
    if not clean: return jsonify(error="Nenhum cookie válido recebido."),400
    _desbravador_cookies=clean
    resposta = jsonify(ok=True,cookie_count=len(clean),
                       received_at=datetime.now(timezone.utc).isoformat())
    for chave, valor in _cors_headers().items():
        resposta.headers[chave] = valor
    return resposta

@app.route("/api/session/status", methods=["GET", "OPTIONS"])
def status():
    if request.method == "OPTIONS":
        return ("", 204, _cors_headers())
    resposta = jsonify(connected=bool(_desbravador_cookies),
                       cookie_count=len(_desbravador_cookies))
    for chave, valor in _cors_headers().items():
        resposta.headers[chave] = valor
    return resposta

@app.post("/api/reservas")
def reservas():
    try:
        rs=listar_reservas_atuais()
        return jsonify(ok=True,reservas=rs,count=len(rs))
    except Exception as e:
        return jsonify(ok=False,error=str(e)),500

@app.get("/api/printers")
def printers():
    return jsonify(ok=True,printers=get_printers())

@app.post("/api/imprimir/<reserva_id>")
def imprimir(reserva_id):
    try:
        rs=listar_reservas_atuais()
        reserva=next((r for r in rs if str(r["id"])==str(reserva_id)),None)
        if reserva is None: return jsonify(ok=False,error="Reserva não encontrada."),404
        payload=request.get_json(silent=True) or {}
        printer_name=payload.get("printer") or request.args.get("printer")
        return jsonify(ok=True,**imprimir_checkin(reserva, printer_name=printer_name, print_settings=payload))
    except Exception as e:
        return jsonify(ok=False,error=str(e)),500

@app.post("/api/imprimir-lote")
def imprimir_lote():
    try:
        body=request.get_json(silent=True) or {}
        ids=body.get("ids")
        if not isinstance(ids,list) or not ids:
            return jsonify(ok=False,error="Lista de reservas ausente ou vazia."),400

        rs=listar_reservas_atuais()
        mapa={str(r["id"]):r for r in rs}
        impressos=[]
        erros=[]

        # A impressora empilha o último trabalho no topo. Imprime a maior UH
        # primeiro para que a pilha final fique em ordem crescente, como nos
        # extratos.
        def chave_impressao(reserva_id):
            reserva = mapa.get(str(reserva_id))
            numero = _numero_uh_reserva(reserva.get("quartos") if reserva else None)
            return (0, -numero) if numero is not None else (1, 0)

        for reserva_id in sorted(ids, key=chave_impressao):
            chave=str(reserva_id)
            reserva=mapa.get(chave)
            if reserva is None:
                erros.append({"id":chave,"error":"Reserva não encontrada."})
                continue
            try:
                printer_name=body.get("printer")
                impressos.append(imprimir_checkin(reserva, printer_name=printer_name, print_settings=body))
            except Exception as e:
                erros.append({"id":chave,"error":str(e)})

        # A resposta fica em UH crescente, ainda que os trabalhos tenham sido
        # enviados da maior para a menor para a pilha final ficar crescente.
        impressos.sort(key=_chave_ordem_reserva)

        return jsonify(ok=not erros,printed=impressos,errors=erros,count=len(impressos))
    except Exception as e:
        return jsonify(ok=False,error=str(e)),500


@app.post("/api/imprimir-informativos")
def imprimir_informativos():
    """Imprime apenas os informativos das UHs indicadas.

    Usado pelo bloco "Informativos separados" da Central de Impressões.
    Aceita {"uhs": "101, 102"} ou {"uhs": ["101", "102"]} e imprime um
    informativo por UH, com as mesmas regras de `obter_informativo`
    (procura pelo número do quarto; sem confirmação nem ficha).
    Não exige sessão do Desbravador: os informativos são ficheiros locais.
    """
    body = request.get_json(silent=True) or {}
    uhs = body.get("uhs")
    if isinstance(uhs, str):
        uhs = re.split(r"[,;\s]+", uhs)
    if not isinstance(uhs, list):
        uhs = []
    printer_name = body.get("printer") or request.args.get("printer")

    vistos = set()
    limpos = []
    erros = []
    for item in uhs:
        bruto = str(item or "").strip()
        if not bruto:
            continue
        numero = re.sub(r"\D", "", bruto)
        if not numero:
            erros.append({"uh": bruto, "error": "UH inválida."})
            continue
        chave = numero.lstrip("0") or "0"
        if chave in vistos:
            continue
        vistos.add(chave)
        limpos.append(numero)

    if not limpos:
        return jsonify(
            ok=False,
            error="Informe ao menos uma UH válida.",
            printed=[],
            errors=erros,
            count=0,
        ), 400

    # Imprime a maior UH primeiro; a pilha final fica em ordem crescente.
    limpos = _ordenar_por_uh(limpos)

    impressos = []
    for numero in limpos:
        try:
            informativo = obter_informativo(numero)
            imprimir_docx(opcional(informativo, "Informativo"), printer_name=printer_name)
            impressos.append(numero)
        except Exception as e:
            erros.append({"uh": numero, "error": str(e)})

    impressos = _ordenar_por_uh(impressos, descending=False)

    return jsonify(
        ok=not erros,
        printed=impressos,
        errors=erros,
        count=len(impressos),
    )


def imprimir_relatorio_checkout(data_br):
    """Gera, ordena (UH crescente) e imprime a previsão de check-outs."""
    if not _desbravador_cookies:
        raise RuntimeError("Sessão não conectada.")

    session = build_session()
    pdf = None
    para_limpar = []
    try:
        params = [
            ("rel", "true"),
            ("dataInicial", data_br),
            ("dataFinal", data_br),
        ]
        pdf = baixar_relatorio_pdf(
            session,
            RELATORIO_CHECKOUT_URL,
            params,
            "previsao_checkout.pdf",
        )
        para_limpar.append(pdf)

        # Ordena as linhas pela UH em ordem crescente (a menor primeiro).
        # O PDF do Desbravador é uma imagem; nesse caso a ordenação é feita
        # por OCR a partir do ficheiro descarregado para a pasta temporária.
        if sort_checkout_pdf:
            try:
                ordenado = Path(sort_checkout_pdf(
                    pdf,
                    get_temp_dir() / "previsao_checkout_ordenado.pdf",
                    descending=False,
                ))
                if ordenado != pdf:
                    para_limpar.append(ordenado)
                    pdf = ordenado
            except Exception as e:
                print(
                    "[checkout] não foi possível ordenar o PDF; "
                    "a imprimir o original:",
                    e,
                    flush=True,
                )

        imprimir_pdf(pdf)
        return {
            "ok": True,
            "relatorio": "checkout",
            "data": data_br,
        }
    finally:
        # O PDF original e o ordenado só podem ser apagados depois de a
        # impressão os libertar.
        if para_limpar:
            try:
                time.sleep(PRINT_HOLD_SECONDS)
            except Exception:
                pass
        for caminho in para_limpar:
            try:
                if caminho and Path(caminho).exists():
                    Path(caminho).unlink()
            except OSError:
                pass


@app.post("/api/relatorio/checkout")
def relatorio_checkout():
    """Imprime a previsão de check-outs da data enviada (ISO ou BR)."""
    try:
        body = request.get_json(silent=True) or {}
        data = str(body.get("data") or "").strip()

        if not data:
            data_br = datetime.now().strftime("%d/%m/%Y")
        else:
            m = re.match(r"^(\d{4})-(\d{2})-(\d{2})$", data)
            if m:
                data_br = f"{m.group(3)}/{m.group(2)}/{m.group(1)}"
            elif re.match(r"^\d{2}/\d{2}/\d{4}$", data):
                data_br = data
            else:
                return jsonify(
                    ok=False,
                    error="Data inválida. Use AAAA-MM-DD."
                ), 400

        try:
            datetime.strptime(data_br, "%d/%m/%Y")
        except ValueError:
            return jsonify(ok=False, error="Data inválida."), 400

        return jsonify(imprimir_relatorio_checkout(data_br))

    except Exception as e:
        return jsonify(
            ok=False,
            error=str(e)
        ), 500


@app.post("/api/relatorio/checkin")
def relatorio_checkin():
    try:
        resultado = imprimir_relatorio_checkin_dia()

        return jsonify(resultado)

    except Exception as e:
        return jsonify(
            ok=False,
            error=str(e)
        ), 500

@app.post("/api/relatorio/governanca")
def relatorio_governanca():
    try:
        resultado = imprimir_relatorio_governanca()

        return jsonify(resultado)

    except Exception as e:
        return jsonify(
            ok=False,
            error=str(e)
        ), 500


@app.post("/api/relatorio/camareiras")
def relatorio_camareiras():
    try:
        resultado = imprimir_relatorio_camareiras()

        return jsonify(resultado)

    except Exception as e:
        return jsonify(
            ok=False,
            error=str(e)
        ), 500


@app.get("/api/teste-relatorio-checkin")
def teste_relatorio_checkin():

    if not _desbravador_cookies:
        return jsonify(
            ok=False,
            error="Sessão não conectada."
        ), 400

    pdf = None

    try:

        session = build_session()

        data = datetime.now().strftime("%d/%m/%Y")

        params = [
            ("rel", "true"),
            ("tipoRelatorio", "DETALHADO"),
            ("pessoaTitular.id", ""),
            ("pessoaTitular.razaoNome", ""),
            ("dataInicio", data),
            ("dataFim", data),
            ("ordenacao", "RESERVA"),
            ("exibirHospedeClassificacao", "on"),
            ("listarObservacaoDosHospedes", "on"),
            ("listarObservacaoPublicaDaHospedagem", "on"),
        ]

        pdf = baixar_relatorio_pdf(
            session,
            RELATORIO_CHECKIN_URL,
            params,
            "teste_checkin.pdf"
        )

        texto = extrair_totais_relatorio(pdf)

        print("=" * 60)
        print("RELATÓRIO CHECK-IN")
        print("=" * 60)
        print(texto)
        print("=" * 60)

        return jsonify(
            ok=True,
            texto=texto
        )

    except Exception as e:

        return jsonify(
            ok=False,
            error=str(e)
        ), 500

    finally:

        if pdf and pdf.exists():
            try:
                pdf.unlink()
            except OSError:
                pass

@app.get("/api/teste-relatorio-checkout")
def teste_relatorio_checkout():

    if not _desbravador_cookies:
        return jsonify(
            ok=False,
            error="Sessão não conectada."
        ), 400

    pdf = None

    try:

        session = build_session()

        data = datetime.now().strftime("%d/%m/%Y")

        params = [
            ("rel", "true"),
            ("dataInicial", data),
            ("dataFinal", data),
        ]

        pdf = baixar_relatorio_pdf(
            session,
            RELATORIO_CHECKOUT_URL,
            params,
            "teste_checkout.pdf"
        )

        texto = extrair_totais_relatorio(pdf)

        totais = extrair_totais_checkout(texto)

        print("=" * 60)
        print("RELATÓRIO CHECK-OUT")
        print("=" * 60)
        print(texto)
        print("=" * 60)
        print("TOTAIS:", totais)
        print("=" * 60)

        return jsonify(
            ok=True,
            totais=totais,
            texto=texto
        )

    except Exception as e:

        return jsonify(
            ok=False,
            error=str(e)
        ), 500

    finally:

        if pdf and pdf.exists():
            try:
                pdf.unlink()
            except OSError:
                pass

@app.get("/api/teste-ocupacao-atual")
def teste_ocupacao_atual():

    if not _desbravador_cookies:
        return jsonify(
            ok=False,
            error="Sessão não conectada."
        ), 400

    pdf = None

    try:

        session = build_session()

        data = datetime.now().strftime("%d/%m/%Y")

        params = [
            ("rel", "true"),
            ("tipoListagem", "CAFE_PENSAO"),
            ("titular.id", ""),
            ("tipoDataAConsiderar", data),
            ("data", data),
            ("uhTipo.id", ""),
        ]

        pdf = baixar_relatorio_pdf(
            session,
            RELATORIO_OCUPACAO_URL,
            params,
            "teste_ocupacao.pdf"
        )

        texto = extrair_totais_relatorio(pdf)
      # VOLTAR AQUI
        totais = extrair_ocupacao_atual(texto)

        print("=" * 60)
        print("OCUPAÇÃO ATUAL")
        print("=" * 60)
        print("TOTAIS:", totais)
        print("=" * 60)

        return jsonify(
            ok=True,
            totais=totais,
            texto=texto
        )

    except Exception as e:

        return jsonify(
            ok=False,
            error=str(e)
        ), 500

    finally:

        if pdf and pdf.exists():
            try:
                pdf.unlink()
            except OSError:
                pass


@app.get("/api/previsao-cafe")
def previsao_cafe():

    if not _desbravador_cookies:
        return jsonify(
            ok=False,
            error="Sessão não conectada."
        ), 400

    pdfs = []

    try:
        session = build_session()

        hoje = datetime.now()
        data_hoje = hoje.strftime("%d/%m/%Y")

        # =====================================================
        # 1. OCUPAÇÃO ATUAL
        # =====================================================

        params_ocupacao = [
            ("rel", "true"),
            ("tipoListagem", "CAFE_PENSAO"),
            ("titular.id", ""),
            ("tipoDataAConsiderar", data_hoje),
            ("data", data_hoje),
            ("uhTipo.id", ""),
        ]

        pdf_ocupacao = baixar_relatorio_pdf(
            session,
            RELATORIO_OCUPACAO_URL,
            params_ocupacao,
            "previsao_ocupacao.pdf"
        )

        pdfs.append(pdf_ocupacao)

        texto_ocupacao = extrair_totais_relatorio(
            pdf_ocupacao
        )

        ocupacao = extrair_ocupacao_atual(
            texto_ocupacao
        )

        # =====================================================
        # 2. CHECK-IN
        # =====================================================

        params_checkin = [
            ("rel", "true"),
            ("tipoRelatorio", "DETALHADO"),
            ("pessoaTitular.id", ""),
            ("pessoaTitular.razaoNome", ""),
            ("dataInicio", data_hoje),
            ("dataFim", data_hoje),
            ("ordenacao", "RESERVA"),
            ("exibirHospedeClassificacao", "on"),
            ("listarObservacaoDosHospedes", "on"),
            ("listarObservacaoPublicaDaHospedagem", "on"),
        ]

        pdf_checkin = baixar_relatorio_pdf(
            session,
            RELATORIO_CHECKIN_URL,
            params_checkin,
            "previsao_checkin.pdf"
        )

        pdfs.append(pdf_checkin)

        texto_checkin = extrair_totais_relatorio(
            pdf_checkin
        )

        checkin = extrair_totais_checkin(
            texto_checkin
        )

        # =====================================================
        # 3. CHECK-OUT
        # =====================================================

        params_checkout = [
            ("rel", "true"),
            ("dataInicial", data_hoje),
            ("dataFinal", data_hoje),
        ]

        pdf_checkout = baixar_relatorio_pdf(
            session,
            RELATORIO_CHECKOUT_URL,
            params_checkout,
            "previsao_checkout.pdf"
        )

        pdfs.append(pdf_checkout)

        texto_checkout = extrair_totais_relatorio(
            pdf_checkout
        )

        checkout = extrair_totais_checkout(
            texto_checkout
        )

        # =====================================================
        # 4. CÁLCULO
        # =====================================================

        uh_amanha = (
            ocupacao["uh"]
            + checkin["uh"]
            - checkout["uh"]
        )

        pax_amanha = (
            ocupacao["pax"]
            + checkin["pax"]
            - checkout["pax"]
        )

        # =====================================================
        # 5. RESULTADO
        # =====================================================

        return jsonify({
            "ok": True,

            "data": data_hoje,

            "uh_atual": ocupacao["uh"],
            "pax_atual": ocupacao["pax"],

            "checkin_uh": checkin["uh"],
            "checkin_pax": checkin["pax"],

            "checkout_uh": checkout["uh"],
            "checkout_pax": checkout["pax"],

            "uh_amanha": uh_amanha,
            "pax_amanha": pax_amanha
        })

    except Exception as e:

        return jsonify({
            "ok": False,
            "error": str(e)
        }), 500

    finally:

        for pdf in pdfs:
            try:
                if pdf.exists():
                    pdf.unlink()
            except OSError:
                pass


@app.get("/health")
def health(): return jsonify(ok=True)

def _exige_sessao():
    if not _desbravador_cookies:
        return jsonify(ok=False, error="Sessão não conectada."), 400
    return None

# ============================================================
# MAPA DE UHs + EXTRATO + CONFERÊNCIA DE COMANDAS
# ============================================================

URL_MAPA_UH_JSON = f"{BASE_URL}/mapaUh/contentMapaUh"
URL_EXTRATO      = f"{BASE_URL}/extratoContaHospedagem"
URL_INFO         = f"{BASE_URL}/extratoContaHospedagem/informacoes"

CONFERENCIA_FILE = APP_DIR / "conferencia.json"


# ---------------------- persistência ------------------------
def carregar_conferencia():
    if not CONFERENCIA_FILE.exists():
        return {}
    try:
        return json.loads(CONFERENCIA_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def salvar_conferencia(dados):
    CONFERENCIA_FILE.write_text(
        json.dumps(dados, ensure_ascii=False, indent=2),
        encoding="utf-8"
    )

# ---------------------- helpers -----------------------------
def _parse_moeda(txt):
    if txt is None:
        return 0.0
    if isinstance(txt, (int, float)):
        return float(txt)
    s = re.sub(r"[^\d,.-]", "", str(txt))
    if not s or s in ("-", ".", ","):
        return 0.0
    if "," in s and "." in s:
        s = s.replace(".", "").replace(",", ".")
    elif "," in s:
        s = s.replace(",", ".")
    try:
        return float(s)
    except ValueError:
        return 0.0


def _extrair_andar(numero_uh):
    digits = re.sub(r"\D", "", str(numero_uh))
    if not digits:
        return 0
    if digits.startswith("0"):
        digits = digits.lstrip("0") or "0"
    if len(digits) >= 3:
        return int(digits[:-2]) or 0
    return int(digits[0])


# ============================================================
# MAPA DE UHs — /mapaUh/contentMapaUh
# ============================================================

def _headers_mapa_uh():
    return {
        "User-Agent":       "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                            "AppleWebKit/537.36 (KHTML, like Gecko) "
                            "Chrome/153.0.0.0 Safari/537.36",
        "Accept":           "*/*",
        "Accept-Language":  "pt-BR,pt;q=0.6",
        "Cache-Control":    "no-cache",
        "Pragma":           "no-cache",
        "X-Requested-With": "XMLHttpRequest",
        "Referer":          f"{BASE_URL}/",
    }


SITUACOES_CONHECIDAS = (
    "CHECKIN_OCUPADA_CHECKOUT",
    "OCUPADA_CHECKOUT",
    "CHECKIN_OCUPADA",
    "CHECKIN_CHECKOUT",
    "CHECK_OUT",
    "CHECKIN",
    "CHECKOUT",
    "OCUPADA",
    "LIMPEZA",
    "LIVRE",
    "MANUTENCAO",
)


def _normalizar_situacao(raw):
    """Normaliza a situacao vinda do Desbravador.

    O Desbravador pode devolver variacoes como 'Check-in/Check-out',
    'CHECKIN_OCUPADA_CHECKOUT', 'Ocupada - Saida Hoje', etc.
    Aqui transformamos tudo numa chave canonica em MAIUSCULAS com '_'.
    """
    if not raw:
        return "OCUPADA"
    s = str(raw).upper().strip()
    s = re.sub(r"[\s\-/]+", "_", s)
    s = re.sub(r"_+", "_", s).strip("_")
    # tenta casar com a lista conhecida (prefixo mais longo)
    for conhecida in sorted(SITUACOES_CONHECIDAS, key=len, reverse=True):
        if conhecida in s:
            return conhecida
    return s


def _normalizar_uh_mapa(item):
    pop = item.get("popover") or {}
    try:
        andar = int(str(pop.get("andar") or 0).strip() or 0)
    except (TypeError, ValueError):
        andar = 0

    return {
        "id":           item.get("id"),
        "numero":       item.get("descricao") or pop.get("identificacaoUh") or "",
        "tipo":         item.get("descricaoUhTipo") or "",
        "tipoNome":     pop.get("identificacaoUhTipo") or "",
        "situacao":     _normalizar_situacao(item.get("situacao")),
        "cor":          item.get("cor"),
        "modoOcupacao": item.get("modoOcupacao"),
        "andar":        andar,
        "hospede":      pop.get("titular"),
        "reserva":      pop.get("idReserva"),
        "reserva_id":   pop.get("idHospedagem"),
        "saida":        pop.get("dataOut"),
        "dataIn":       pop.get("dataIn"),
        "hospedagemId": pop.get("idHospedagem"),
        "qtdHospede":   item.get("quantidadeHospede"),
        "horaIn":       item.get("horaIn"),
        "horaOut":      item.get("horaOut"),
        "idManutencao": item.get("idManutencao"),
        "observacao":   pop.get("observacaoManutencao") or "",
        "tem_extrato":  bool(pop.get("idHospedagem")),
    }

# ============================================================
# MAPA DE UHs — /mapaUh/contentMapaUh?json={...}
# ============================================================

# URL_MAPA_UH_JSON já definida acima (seção "MAPA DE UHs")

# Filtro vazio — exatamente como o SPA manda
FILTRO_MAPA_UH_VAZIO = {
    "modos":         [],
    "generos":       [],
    "situacoes":     [],
    "uhsTipo":       [],
    "andares":       [],
    "caracteristicas": [],
    "conjugadas":    [],
    "cama":          False,
    "quarto":        False,
}


def _url_mapa_uh(filtro=None):
    """
    Monta a URL com o query param `json=` igual ao que o SPA manda.
    """
    f = filtro or FILTRO_MAPA_UH_VAZIO
    json_str = json.dumps(f, separators=(",", ":"), ensure_ascii=False)
    # requests cuida do encode; basta passar como params
    return URL_MAPA_UH_JSON, {"json": json_str}


def buscar_mapa_uhs(session=None):
    """
    Baixa o MAPA de UHs do Desbravador e devolve o JSON cru.

    O MAPA lista todas as UHs do hotel, independente de estarem
    ocupadas, por isso é a base para descobrir a estrutura de
    andares da pousada.
    """
    session = session or build_session()
    url, params = _url_mapa_uh()

    r = session.get(url, params=params,
                    headers=_headers_mapa_uh(), timeout=30)
    r.raise_for_status()

    return r.json()


def _uh_no_andar_zero(uh):
    """Indica se a UH do MAPA pertence ao andar 0 (térreo)."""
    pop = uh.get("popover") or {}

    andar = pop.get("andar")

    if andar is not None and str(andar).strip() != "":
        try:
            return int(str(andar).strip()) == 0
        except (TypeError, ValueError):
            pass

    # Sem o andar no MAPA, cai para o primeiro dígito do número da UH
    numero = re.sub(
        r"\D", "",
        str(uh.get("descricao") or pop.get("identificacaoUh") or "")
    )

    return bool(numero) and numero.startswith("0")


@app.get("/api/mapa-uhs")
def api_mapa_uhs():
    erro = _exige_sessao()
    if erro:
        return erro

    session = build_session()
    url, params = _url_mapa_uh()

    r = session.get(url, params=params,
                    headers=_headers_mapa_uh(), timeout=30)

    if r.status_code != 200:
        try:
            (get_temp_dir() / "mapaUh_erro.html").write_bytes(r.content)
        except Exception:
            pass
        return jsonify(
            ok=False,
            error=f"HTTP {r.status_code} em /mapaUh/contentMapaUh",
            status=r.status_code,
            ctype=r.headers.get("Content-Type", ""),
            amostra=r.text[:800],
            url_chamada=r.url,
        ), 502

    try:
        dados = r.json()
    except Exception:
        return jsonify(ok=False, error="Resposta 200 mas não é JSON",
                       amostra=r.text[:400]), 502

    uhs_raw = dados.get("uhs") or []
    uhs = sorted(
        [_normalizar_uh_mapa(u) for u in uhs_raw],
        key=lambda u: (u["andar"], u["numero"])
    )

    return jsonify(
        ok=True,
        uhs=uhs,
        total=len(uhs),
        dataCaixa=dados.get("dataCaixa"),
        simboloMoeda=dados.get("simboloMoedaPadrao", "R$"),
        habilitaEmprestimo=dados.get("habilitaEmprestimoItems", False),
    )

# ============================================================
# EXTRATO — parser de comandas
# ============================================================
class _DivLancamentoParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.itens = []
        self._atual = None
        self._stack_div = []
        self._buf = []
        self._capturando = False
        self._div_depths = 0

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "div":
            classes = (a.get("class") or "").split()
            id_ = a.get("id") or ""
            if id_.startswith("div-lancamento-") and "extrato-div-comandas" in classes:
                self._atual = {
                    "idLancamento": a.get("data-idlancamento"),
                    "data": {k[5:]: v for k, v in a.items() if k.startswith("data-")},
                    "textos": {},
                    "inputs": {},
                    "hidden": {},
                }
                self._stack_div = [classes]
                self._capturando = True
                self._div_depths = 1
                self._buf = []
                return
            if self._capturando:
                self._stack_div.append(classes or [""])
                self._div_depths += 1
                self._buf = []
            return

        if self._capturando and tag == "input":
            val = a.get("value", "")
            id_ = a.get("id") or ""
            name = a.get("name") or ""
            classes = (a.get("class") or "").split()
            if a.get("type") == "hidden":
                key = name or id_
                if key:
                    self._atual["hidden"][key] = val
            else:
                if id_:
                    self._atual["inputs"][id_] = val
                for cls in ("ext-lancamento-quantidade",
                            "ext-lancamento-valor-unitario"):
                    if cls in classes and val:
                        self._atual["inputs"][cls] = val
            return

        if self._capturando and tag == "a":
            sigla = a.get("data-sigla-pdv")
            if sigla:
                self._atual["data"]["sigla_pdv"] = sigla

    def handle_data(self, data):
        if self._capturando and self._buf is not None:
            self._buf.append(data)

    def handle_endtag(self, tag):
        if not self._capturando:
            return
        if tag == "div":
            if self._stack_div:
                classes = self._stack_div.pop()
                txt = " ".join("".join(self._buf).split())
                if txt:
                    for cls in ("label-item", "label-data", "label-pdv",
                                "label-comanda", "ext-lancamento-valor-taxas",
                                "extrato-valorTotalReal", "ext-lancamento-valor-iva"):
                        if cls in classes and cls not in self._atual["textos"]:
                            self._atual["textos"][cls] = txt
                            break
                self._buf = []
            self._div_depths -= 1
            if self._div_depths <= 0:
                self.itens.append(self._atual)
                self._atual = None
                self._capturando = False
                self._stack_div = []
                self._div_depths = 0


def _descricao_limpa(descricao):
    """Remove o prefixo de codigo do item: '9900 - DIARIA' -> 'DIARIA'."""
    if not descricao:
        return ""
    return re.sub(r"^\s*\d+\s*-\s*", "", descricao).strip()


def _eh_diaria(descricao):
    """Diaria = descricao contem DIARIA/DIÁRIA/HOSPEDAGEM (sem acento)."""
    if not descricao:
        return False
    s = descricao.upper()
    # remove acentos comuns
    s = (s.replace("Á", "A").replace("À", "A").replace("Â", "A")
           .replace("Ã", "A").replace("É", "E").replace("Ê", "E")
           .replace("Í", "I").replace("Ó", "O").replace("Ô", "O")
           .replace("Õ", "O").replace("Ú", "U"))
    return ("DIARIA" in s) or ("HOSPEDAGEM" in s)


def parsear_extrato_html(html, numero_uh):
    parser = _DivLancamentoParser()
    parser.feed(html)
    diarias, comandas = [], []
    for raw in parser.itens:
        d = raw["data"]
        textos = raw["textos"]
        inputs = raw["inputs"]
        id_lanc = raw["idLancamento"] or d.get("idlancamento") or ""
        descricao = (textos.get("label-item") or "").strip()
        comanda_num = (textos.get("label-comanda") or "").strip()
        pdv = (d.get("sigla_pdv") or textos.get("label-pdv") or "").strip()
        data_str = (textos.get("label-data") or "").strip()
        qtd = _parse_moeda(d.get("quantidade") or inputs.get("ext-lancamento-quantidade") or 1)
        valor = _parse_moeda(d.get("valor") or inputs.get("ext-lancamento-valor-unitario") or 0)
        total = _parse_moeda(d.get("total") or textos.get("extrato-valorTotalReal") or valor)
        categoria = (d.get("categoria") or "").upper()
        cortesia = (d.get("item-cortesia") or "").lower() == "true"
        item = {
            "id": id_lanc,
            "descricao": _descricao_limpa(descricao),
            "descricao_original": descricao,
            "comanda": comanda_num,
            "qtd": int(qtd) or 1,
            "valor": round(valor, 2),
            "total": round(total, 2),
            "data": data_str,
            "pdv": pdv,
            "categoria": categoria,
            "cortesia": cortesia,
            "uh": numero_uh,
        }
        if _eh_diaria(descricao):
            diarias.append(item)
        else:
            comandas.append(item)

    ocupacao = None
    if re.search(r"particular", html, re.IGNORECASE):
        ocupacao = "PARTICULAR"
    elif re.search(r"empresa|cnpj", html, re.IGNORECASE):
        ocupacao = "EMPRESA"

    return {"uh": numero_uh, "ocupacao": ocupacao,
            "diarias": diarias, "comandas": comandas}


def _headers_extrato(reserva_id):
    return {
        "User-Agent":       "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
        "Accept":           "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
        "Accept-Language":  "pt-BR,pt;q=0.9,en;q=0.8",
        "X-Requested-With": "XMLHttpRequest",
        "Referer":          f"{BASE_URL}/#/extratoContaHospedagem/{reserva_id}",
        "Origin":           BASE_URL,
    }


@app.get("/api/uh/<int:reserva_id>/<numero_uh>/extrato")
def api_extrato_uh(reserva_id, numero_uh):
    erro = _exige_sessao()
    if erro:
        return erro

    session = build_session()
    headers = _headers_extrato(reserva_id)

    out = {"uh": numero_uh, "reserva": reserva_id, "ocupacao": None,
           "diarias": [], "comandas": [], "totais": {}, "info": {}, "debug": {}}

    try:
        r = session.get(f"{URL_INFO}/{reserva_id}", headers=headers, timeout=30)
        out["debug"]["info_status"] = r.status_code
        if r.status_code == 200:
            try:
                info = r.json()
            except Exception:
                info = []
            out["info"] = info
            for campo in info:
                k = (campo.get("key") or "").lower()
                v = (campo.get("value") or "")
                if "particular" in v.lower():
                    out["ocupacao"] = "PARTICULAR"
                elif "empresa" in v.lower() or "cnpj" in v.lower():
                    out["ocupacao"] = "EMPRESA"
    except Exception as e:
        out["debug"]["info_erro"] = str(e)

    try:
        r = session.get(f"{URL_EXTRATO}/{reserva_id}", headers=headers, timeout=30)
        out["debug"]["extrato_status"] = r.status_code
        r.raise_for_status()
        html = r.text
        try:
            (get_temp_dir() / f"extrato_{reserva_id}_{numero_uh}.html").write_text(html, encoding="utf-8")
        except Exception:
            pass
        parsed = parsear_extrato_html(html, numero_uh)
        out["diarias"] = parsed["diarias"]
        out["comandas"] = parsed["comandas"]
        if parsed["ocupacao"] and not out["ocupacao"]:
            out["ocupacao"] = parsed["ocupacao"]
        out["totais"] = {
            "diarias_total":  round(sum(d["valor"] for d in out["diarias"]), 2),
            "comandas_total": round(sum(c["valor"] for c in out["comandas"]), 2),
            "geral_total":    round(sum(d["valor"] for d in out["diarias"])
                                    + sum(c["valor"] for c in out["comandas"]), 2),
            "qtd_diarias":    len(out["diarias"]),
            "qtd_comandas":   len(out["comandas"]),
        }
        return jsonify(ok=True, **out)
    except Exception as e:
        return jsonify(ok=False, error=str(e), debug=out["debug"]), 500


# ============================================================
# CONFERÊNCIA — persistência
# ============================================================
@app.post("/api/conferencia")
def api_salvar_conferencia():
    body = request.get_json(silent=True) or {}
    if "uh_id" not in body:
        return jsonify(ok=False, error="uh_id é obrigatório."), 400
    estado = carregar_conferencia()
    estado[str(body["uh_id"])] = {
        "status":   body.get("status", "pendente"),
        "comandas": body.get("comandas", {}),
        "obs":      body.get("obs", ""),
        "total":    body.get("total", 0),
        "ts":       datetime.now(timezone.utc).isoformat(),
    }
    salvar_conferencia(estado)
    return jsonify(ok=True, total=len(estado))


@app.get("/api/conferencia")
def api_ler_conferencia():
    return jsonify(ok=True, dados=carregar_conferencia())


@app.post("/api/conferencia/limpar")
def api_limpar_conferencia():
    salvar_conferencia({})
    return jsonify(ok=True, msg="Conferência zerada.")


# ============================================================
# IMPRESSÃO DOS EXTRATOS — enviada pelo "Modo conferência" (extensão)
# ============================================================
EXTRATO_PDF_CSS = """
h1 { font-size: 14pt; margin: 0 0 2pt 0; }
.doc { font-size: 8pt; color: #555555; margin: 0 0 8pt 0; }
.meta { font-size: 9pt; margin: 0 0 2pt 0; }
.sec { font-size: 10pt; font-weight: bold; margin: 10pt 0 3pt 0; }
table { width: 100%; border-collapse: collapse; font-size: 8.5pt; }
th { background-color: #eeeeee; text-align: left; font-size: 8pt;
     border-bottom: 1pt solid #999999; padding: 2pt 3pt; }
td { border-bottom: 0.5pt solid #dddddd; padding: 2pt 3pt; }
td.n, th.n { text-align: right; }
tr.tot td { font-weight: bold; border-top: 0.5pt solid #999999; }
.vazio { color: #666666; font-style: italic; }
.assin { margin-top: 24pt; font-size: 8pt; }
"""


def _cors_headers():
    return {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400",
    }


def _esc(v):
    return (str("" if v is None else v)
            .replace("&", "&amp;").replace("<", "&lt;")
            .replace(">", "&gt;").replace('"', "&quot;"))


def _moeda_br(v):
    try:
        n = float(v or 0)
    except (TypeError, ValueError):
        n = 0.0
    inteiro, _, dec = f"{n:,.2f}".partition(".")
    inteiro = inteiro.replace(",", ".")
    return f"R$ {inteiro},{dec}"


def _html_extrato_uh(u):
    comandas = u.get("comandas") or []
    diarias = u.get("diarias") or []

    def linhas(itens, da_diaria):
        if not itens:
            return ('<tr><td colspan="7" class="vazio">'
                    + ("Nenhuma diária faturada." if da_diaria else "Nenhuma comanda lançada.")
                    + "</td></tr>")
        out = []
        for it in itens:
            valor = it.get("valor") or 0
            total = it.get("total") or valor
            cortesia = ' <b>[CORTESIA]</b>' if it.get("cortesia") else ""
            out.append(
                "<tr>"
                f"<td>{_esc(it.get('comanda') or '—')}</td>"
                f"<td>{_esc(it.get('descricao'))}{cortesia}</td>"
                f"<td class='n'>{int(it.get('qtd') or 1)}</td>"
                f"<td>{_esc(it.get('pdv') or '—')}</td>"
                f"<td class='n'>{_moeda_br(valor)}</td>"
                f"<td class='n'>{_moeda_br(total)}</td>"
                f"<td>{_esc(it.get('data') or '—')}</td>"
                "</tr>"
            )
        return "".join(out)

    soma_com = sum(float(c.get("total") or c.get("valor") or 0) for c in comandas)
    soma_dia = sum(float(d.get("total") or d.get("valor") or 0) for d in diarias)

    cabecalho = (
        "<thead><tr>"
        "<th style='width:60pt'>N° Comanda</th><th>Descrição</th>"
        "<th class='n' style='width:28pt'>Qtd</th><th style='width:40pt'>PDV</th>"
        "<th class='n' style='width:62pt'>Valor</th><th class='n' style='width:62pt'>Total</th>"
        "<th style='width:70pt'>Data</th>"
        "</tr></thead>"
    )

    return (
        f"<h1>Extrato de Conta — UH {_esc(u.get('numero'))}</h1>"
        f"<div class='doc'>Conferência de comandas · emitido em "
        f"{_esc(datetime.now().strftime('%d/%m/%Y %H:%M'))}</div>"
        "<div class='meta'>"
        f"<b>Tipo:</b> {_esc(u.get('tipo') or '—')} &nbsp;&nbsp; "
        f"<b>Reserva:</b> {_esc(u.get('reserva') or '—')} &nbsp;&nbsp; "
        f"<b>Conta:</b> {_esc(u.get('conta') or '—')} &nbsp;&nbsp; "
        f"<b>Saída:</b> {_esc(u.get('saida') or '—')} &nbsp;&nbsp; "
        f"<b>Ocupação:</b> {_esc(u.get('ocupacao') or '—')}"
        "</div>"
        f"<div class='meta'><b>Hóspede:</b> {_esc(u.get('hospede') or '—')}</div>"
        f"<div class='sec'>Comandas ({len(comandas)})</div>"
        f"<table>{cabecalho}<tbody>{linhas(comandas, False)}</tbody>"
        f"<tbody><tr class='tot'><td colspan='5' class='n'>Total das comandas</td>"
        f"<td class='n'>{_moeda_br(soma_com)}</td><td></td></tr></tbody></table>"
        f"<div class='sec'>Diárias / Hospedagem ({len(diarias)})</div>"
        f"<table>{cabecalho}<tbody>{linhas(diarias, True)}</tbody>"
        f"<tbody><tr class='tot'><td colspan='5' class='n'>Total das diárias</td>"
        f"<td class='n'>{_moeda_br(soma_dia)}</td><td></td></tr></tbody></table>"
        "<div class='assin'>Conferido por: ______________________________</div>"
    )


def _pdf_extratos(uhs, destino):
    """Gera um PDF com UMA página por UH (PyMuPDF Story)."""
    writer = fitz.DocumentWriter(str(destino))
    mediabox = fitz.paper_rect("a4")
    where = mediabox + (36, 36, -36, -36)   # margens

    for u in uhs:
        story = fitz.Story(html=_html_extrato_uh(u), user_css=EXTRATO_PDF_CSS)
        while True:
            pagina = writer.begin_page(mediabox)
            mais, _ = story.place(where)
            story.draw(pagina)
            writer.end_page()
            if not mais:
                break

    writer.close()
    return destino


def _ordenar_por_uh(itens, chave="numero", descending=True):
    """Ordena itens pelo número da UH.

    A impressão é feita do maior para o menor: a impressora empilha de
    baixo para cima, por isso o último item impresso (o menor) fica no topo
    e a pilha final sai em ordem crescente.
    """
    def numero_uh(valor):
        m = re.search(r"\d+", str(valor or ""))
        return int(m.group()) if m else None

    def chave_ord(item):
        valor = item.get(chave) if isinstance(item, dict) else item
        n = numero_uh(valor)
        if n is None:
            return (1, 0)
        return (0, -n) if descending else (0, n)

    return sorted(itens or [], key=chave_ord)


@app.route("/api/imprimir-pdfs", methods=["POST", "OPTIONS"])
def api_imprimir_pdfs():
    """Recebe os extratos já em PDF (base64) gerados pelo Desbravador,
    junta tudo num único documento e imprime.

    Espera JSON: { "pdfs": [ {"numero": "208", "base64": "..."} ], "printer": "opcional" }
    """
    if request.method == "OPTIONS":
        return ("", 204, _cors_headers())

    payload = request.get_json(silent=True) or {}
    pdfs = payload.get("pdfs") or []
    if not isinstance(pdfs, list) or not pdfs:
        return jsonify(ok=False, error="Nenhum PDF recebido para impressão."), 400

    # Maior UH primeiro, menor por último: a pilha da impressora fica
    # crescente, com o menor no topo.
    pdfs = _ordenar_por_uh(pdfs)

    try:
        juntado = fitz.open()
        numeros = []
        for item in pdfs:
            dados = base64.b64decode(item.get("base64") or "")
            if not dados:
                continue
            parcial = fitz.open(stream=dados, filetype="pdf")
            juntado.insert_pdf(parcial)
            parcial.close()
            numeros.append(item.get("numero"))

        if not juntado.page_count:
            juntado.close()
            return jsonify(ok=False, error="Os PDFs recebidos estão vazios."), 400

        destino = get_temp_dir() / (
            "extratos_conferencia_" + datetime.now().strftime("%Y%m%d_%H%M%S") + ".pdf"
        )
        juntado.save(str(destino))
        total_paginas = juntado.page_count
        juntado.close()
        print(f"[extratos] PDF unido: {destino} ({len(numeros)} UH(s), {total_paginas} página(s))")

        printer = payload.get("printer") or request.args.get("printer")
        if printer:
            imprimir_arquivo(destino, printer_name=printer)
        else:
            imprimir_pdf(destino)

        resposta = jsonify(
            ok=True,
            impressos=len(numeros),
            uhs=numeros,
            paginas=total_paginas,
            pdf=str(destino)
        )
        for chave, valor in _cors_headers().items():
            resposta.headers[chave] = valor
        return resposta

    except Exception as exc:
        resposta = jsonify(ok=False, error=str(exc))
        for chave, valor in _cors_headers().items():
            resposta.headers[chave] = valor
        return resposta, 500


@app.route("/api/imprimir-extratos", methods=["POST", "OPTIONS"])
def api_imprimir_extratos():
    """Recebe os extratos do 'Modo conferência' e imprime.

    Espera JSON: { "uhs": [ { numero, tipo, reserva, conta, hospede, saida,
                              comandas: [...], diarias: [...] } ], "printer": "opcional" }
    """
    if request.method == "OPTIONS":
        return ("", 204, _cors_headers())

    payload = request.get_json(silent=True) or {}
    uhs = payload.get("uhs") or []
    if not isinstance(uhs, list) or not uhs:
        return jsonify(ok=False, error="Nenhuma UH enviada para impressão."), 400

    # Maior UH primeiro, menor por último (pilha da impressora crescente).
    uhs = _ordenar_por_uh(uhs)

    try:
        destino = get_temp_dir() / (
            "extratos_conferencia_" + datetime.now().strftime("%Y%m%d_%H%M%S") + ".pdf"
        )
        _pdf_extratos(uhs, destino)
        print(f"[extratos] PDF gerado: {destino} ({len(uhs)} UH(s))")

        printer = payload.get("printer") or request.args.get("printer")
        if printer:
            imprimir_arquivo(destino, printer_name=printer)
        else:
            imprimir_pdf(destino)

        resposta = jsonify(
            ok=True,
            impressos=len(uhs),
            uhs=[u.get("numero") for u in uhs],
            pdf=str(destino),
        )
        for chave, valor in _cors_headers().items():
            resposta.headers[chave] = valor
        return resposta

    except Exception as exc:
        resposta = jsonify(ok=False, error=str(exc))
        for chave, valor in _cors_headers().items():
            resposta.headers[chave] = valor
        return resposta, 500


# ============================================================
# TELA
# ============================================================
@app.get("/conferencia")
def pagina_conferencia():
    return render_template(
        "conferencia.html",
        cores_tipo={
            "DVM":   "#4986e7",
            "AFMEC": "#f691b2",
            "AFML":  "#a47ae2",
            "PNE":   "#16a765",
            "STD":   "#f83a22",
            "STDEC": "#d06b64",
        },
        data_caixa=datetime.now().strftime("%d/%m/%Y"),
        connected=bool(_desbravador_cookies),
    )


# ============================================================
# DEBUG
# ============================================================
@app.get("/api/debug/mapa-uh-raw")
def api_debug_mapa_uh_raw():
    """Baixa /mapaUh/contentMapaUh e mostra o que veio."""
    erro = _exige_sessao()
    if erro:
        return erro
    session = build_session()
    r = session.get(URL_MAPA_UH_JSON, headers=_headers_mapa_uh(), timeout=30)
    return jsonify(
        ok=True,
        status=r.status_code,
        ctype=r.headers.get("Content-Type", ""),
        tamanho=len(r.content),
        amostra=r.text[:1500],
        cookies=len(session.cookies),
    )

if __name__=="__main__":
    app.run(host="127.0.0.1",port=8000,debug=False)
