/* ============================================================
   Conferência de Comandas — Desbravador
   Content script: apenas ADICIONA botões ao popover nativo.
   Não altera layout, cores ou comportamento existente.
   ============================================================ */

(() => {
  "use strict";

  const STORAGE_KEY = "desbravador_conferencia_v1";
  const SCAN_KEY = "desbravador_scan_uhs_v1";
  const UI_PREFS_KEY = "desbravador_ui_prefs_v1";
  const UI_PREFS_PADRAO = { mostrarCentral: true, mostrarModoConferencia: true };
  const SCAN_COOLDOWN_MS = 30 * 60 * 1000;
  const DEBUG = false;

  const log = (...a) => DEBUG && console.log("[Conferência]", ...a);

  /* ------------------------------------------------------------
     Novidades da versão (ícone "!" no topo da barra lateral).
     A versão vem do manifest; o fallback só serve para o harness
     de testes, onde chrome.runtime.getManifest não existe.
     ------------------------------------------------------------ */
  const NOVIDADES = [
    "Conferência: o número da UH aparece em destaque roxo abaixo da pesquisa, com o botão “Extrato de conta” logo em seguida.",
    "Lançamento de Comandas: a alavanca “Pesquisa aprimorada” mostra apenas contas de Hospedagem com número de UH, ocultando contas antigas sem UH e ordenando os resultados pelo número da UH.",
    "Ocupação: a janela de conferência agora mostra o tipo de faturamento da UH; Particular aparece destacado.",
    "Central de Impressões: cada reserva ganhou o link “Ver confirmação”, que abre a confirmação em uma nova guia.",
    "Relatório de check-ins em ordem crescente de UH.",
    "Lista e impressão dos check-ins em ordem crescente, como os check-outs e os extratos.",
    "Conferência: os itens da conta Extra agora aparecem junto das comandas; os de hospedagem vêm com a etiqueta vermelha “⚠ VERIFICAR!”.",
    "Se houver item fora de diária na conta Faturada, a aba “Diárias faturadas” fica vermelha com ⚠ e o item ganha checkbox próprio para confirmação.",
    "“Marcar todas OK” marca apenas as comandas/extra; os itens da conta Faturada continuam exigindo verificação individual.",
    "Novo scan das UHs: o ícone roxo ao lado do Modo conferência atualiza as conferências em segundo plano, respeitando um intervalo de 30 minutos.",
    "O filtro de check-outs não esconde mais o mapa inteiro; se não houver UHs na data escolhida, ele é desligado automaticamente.",
    "Proteção do mapa: se o Desbravador ficar sem UHs ou sem ícones, a extensão se desativa sozinha para o site continuar funcionando.",
    "Nova opção “Limpar cache do Desbravador” na barra lateral, com recarga da página; se o problema continuar, feche e abra o navegador.",
    "Atualizações automáticas sem pedir administrador a cada atualização (a conta do Windows precisa ser administrador).",
    "Barra lateral com botões mais claros: “Imprimir extratos” e “Previsão de check-outs”.",
    "Navegação e pesquisa por UH no extrato, na conferência e no lançamento de comandas.",
    "Conferência salva automaticamente ao abrir e ao fechar a janela.",
    "Previsão de check-outs em ordem crescente, da menor UH para a maior.",
    "Novidades em painel compacto, com prints e detalhes."
  ];
  const NOVIDADES_EXEMPLO =
    "A conferência mostra a Ocupação da UH — Faturado, Particular, Grupo ou Uso da casa.\n" +
    "Na Central, o link “Ver confirmação” abre a confirmação da reserva em uma nova guia.";

  function versaoExtensao() {
    try {
      const m = chrome.runtime.getManifest && chrome.runtime.getManifest();
      if (m && m.version) return m.version;
    } catch (_) {}
    return "2.4.3";
  }

  function urlNovidade(arquivo) {
    try {
      if (chrome.runtime && typeof chrome.runtime.getURL === "function") {
        return chrome.runtime.getURL("novidades/" + arquivo);
      }
    } catch (_) {}
    return "";
  }

  /* ------------------------------------------------------------
     Todo o código que tem de correr no MAIN world vive em
     `main-world.js`, declarado no manifest com "world": "MAIN":
       - hook que suprime o diálogo automático "Informação";
       - bridge do modal de lançamento de comandas (ext-lancar);
       - bridge da navegação entre UHs (ext-nav).
     Porquê: daqui só o conseguiríamos injetar com um <script> inline,
     e esse script NÃO executa em todos os ambientes (o listener do
     main world nunca chegava a existir e o modal de lançamento não
     aparecia). O content script com world:"MAIN" é injetado pelo
     próprio Chrome e corre sempre. A comunicação é feita com
     `emitirParaMainWorld` (evento + atributo do DOM com o JSON).
     ------------------------------------------------------------ */

  /* ------------------------------------------------------------
     Persistência via chrome.storage.local
     ------------------------------------------------------------ */
  async function carregarConferencia() {
    return new Promise(res => {
      chrome.storage.local.get([STORAGE_KEY], r => {
        res(r[STORAGE_KEY] || {});
      });
    });
  }
  async function salvarConferencia(dados) {
    return new Promise(res => {
      chrome.storage.local.set({ [STORAGE_KEY]: dados }, res);
    });
  }

  /* ------------------------------------------------------------
     Extrato — a extensão é autossuficiente: busca o extrato
     direto no Desbravador (mesma origem + cookies da página) e
     parseia o HTML localmente. Não depende da Central local.
     ------------------------------------------------------------ */
  const URL_EXTRATO = "/extratoContaHospedagem";

  function parseMoeda(txt) {
    if (txt == null) return 0;
    const s = String(txt).replace(/[^\d,.-]/g, "");
    if (!s || s === "-" || s === "." || s === ",") return 0;
    const norm = s.includes(",") && s.includes(".")
      ? s.replace(/\./g, "").replace(",", ".")
      : s.replace(",", ".");
    const n = parseFloat(norm);
    return isNaN(n) ? 0 : n;
  }

  function escaparHtml(txt) {
    return String(txt == null ? "" : txt).replace(/[&<>"']/g, c => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }

  /* Lê o extrato (HTML) e separa comandas de diárias.
     Cada item é um <div id=div-lancamento-... class="extrato-div-comandas">
     com data-idlancamento, data-valor, data-quantidade, etc.
     data-faturado="true" é a conta Faturado; "false" é a conta Extra.
     Diária = descrição contém DIÁRIA/HOSPEDAGEM. */
  function parsearExtrato(html) {
    const doc = new DOMParser().parseFromString(html, "text/html");

    // Uma página de login/manutenção também pode chegar com HTTP 200.
    // Sem o formulário do extrato (ou sem nenhuma linha), o conteúdo não é
    // um extrato confiável: abortar evita gravar uma conferência vazia e
    // apagar as marcações anteriores.
    if (!doc.querySelector("#extrato-contas") &&
        !doc.querySelector(".extrato-div-comandas")) {
      throw new Error("O Desbravador não retornou um extrato válido. A sessão pode ter expirado.");
    }

    const comandas = [], diarias = [];

    doc.querySelectorAll(".extrato-div-comandas[id^='div-lancamento-']").forEach(el => {
      const data = el.dataset;
      const get = sel => el.querySelector(sel)?.textContent.trim() || "";

      const descricao = get(".label-item");
      const item = {
        id:        data.idlancamento || (el.id || "").replace(/^div-lancamento-/, "") || "",
        descricao: descricao.replace(/^\s*\d+\s*-\s*/, ""),
        comanda:   get(".label-comanda"),
        data:      get(".label-data"),
        pdv:       el.querySelector("[data-sigla-pdv]")?.dataset.siglaPdv || get(".label-pdv"),
        qtd:       parseInt(data.quantidade || "1", 10) || 1,
        valor:     parseMoeda(data.valor),
        total:     parseMoeda(data.total || data.valor),
        categoria: (data.categoria || "").toUpperCase(),
        cortesia:  (data.itemCortesia || "").toLowerCase() === "true",
        faturado:  data.faturado == null ? null : String(data.faturado).toLowerCase() === "true",
        ordem:     parseInt(data.index || "0", 10) || 0
      };

      const up = descricao.toUpperCase()
        .replace(/Á/g, "A").replace(/À/g, "A").replace(/Â/g, "A").replace(/Ã/g, "A")
        .replace(/É/g, "E").replace(/Ê/g, "E")
        .replace(/Í/g, "I")
        .replace(/Ó/g, "O").replace(/Ô/g, "O").replace(/Õ/g, "O")
        .replace(/Ú/g, "U");

      item.diaria = up.includes("DIARIA") || up.includes("HOSPEDAGEM");
      if (item.diaria) {
        diarias.push(item);
      } else {
        comandas.push(item);
      }
    });

    // Ocupação = tipo de faturamento da conta. O extrato traz o valor
    // confiável no input #ext-tipoFaturamento (FATURADO, PARTICULAR,
    // GRUPO, USODACASA). O texto visível fica como fallback.
    const rotulosFaturamento = {
      FATURADO: "Faturado",
      PARTICULAR: "Particular",
      GRUPO: "Grupo",
      USODACASA: "Uso da casa",
      EMPRESA: "Empresa"
    };
    const tipoFaturamento = (doc.querySelector("#ext-tipoFaturamento")?.value || "")
      .trim().toUpperCase();
    let ocupacao = rotulosFaturamento[tipoFaturamento] || null;

    if (!ocupacao) {
      const rotulo = [...doc.querySelectorAll("h5")]
        .find(h => /Tipo de Faturamento/i.test(h.textContent || ""));
      const valor = (rotulo?.nextElementSibling?.textContent || "")
        .replace(/\s+/g, " ").trim();
      if (valor) ocupacao = valor;
    }

    return { comandas, diarias, ocupacao, tipoFaturamento };
  }

  async function buscarExtrato(reservaId, timeoutMs) {
    if (!reservaId) throw new Error("Reserva não identificada nesta UH.");

    const headers = {
      "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
      "X-Requested-With": "XMLHttpRequest"
    };

    // O scan em lote passa um limite de tempo para uma UH lenta não travar
    // o resto da fila. A abertura manual do modal continua sem limite.
    const opcoes = { credentials: "include", headers };
    let timer = null;
    if (timeoutMs) {
      const ctrl = new AbortController();
      opcoes.signal = ctrl.signal;
      timer = setTimeout(() => ctrl.abort(), timeoutMs);
    }

    try {
      const r = await fetch(`${URL_EXTRATO}/${reservaId}`, opcoes);
      if (!r.ok) {
        throw new Error(`Falha ao buscar extrato (HTTP ${r.status}).`);
      }
      // Redirecionamento para login/erro não é um extrato válido.
      if (r.redirected) {
        throw new Error("A sessão do Desbravador expirou. Entre novamente para conferir.");
      }
      return parsearExtrato(await r.text());
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /* ------------------------------------------------------------
     Compatibilidade: estados salvos antes da unificação usavam
     a chave "div-lancamento-<id>"; agora usamos apenas "<id>".
     ------------------------------------------------------------ */
  function estaConferida(estado, id) {
    const c = (estado && estado.comandas) || {};
    return Boolean(c[id] || c["div-lancamento-" + id]);
  }

  /* O estado está guardado por UH (um grupo tem várias UHs), mas só vale para
     a reserva/conta em que foi feito. Quando o hóspede muda, o registo antigo
     deixa de contar nos indicadores e é substituído ao abrir o modal. */
  function conferenciaPertence(c, info) {
    if (!c || !info) return false;
    if (String(c.reserva || "") !== String(info.reserva || "")) return false;
    if (c.conta && info.conta && String(c.conta) !== String(info.conta)) return false;
    return true;
  }

  function conferenciaDaUh(conf, info) {
    const c = conf && conf[info.numero];
    return conferenciaPertence(c, info) ? c : null;
  }

  /* Lista principal da conferência: comandas da conta Extra e itens de
     diária/hospedagem da conta Extra (data-faturado="false"). A conta
     Faturada não se mistura com as comandas. */
  function comandasExtrasDaConferencia(dados) {
    const lista = (dados.comandas || []).filter(c => c.faturado !== true);
    (dados.diarias || []).forEach(d => {
      if (d.faturado === false) lista.push(d);
    });
    return lista.sort((a, b) => (a.ordem || 0) - (b.ordem || 0));
  }

  /* Itens da conta Faturada que precisam de conferência: qualquer comanda
     (não diária) lançada nessa conta. Ficam na aba "Diárias faturadas",
     mas entram no estado/total da conferência por causa do checkbox. */
  function itensVerificaveisFaturados(dados) {
    return (dados.comandas || []).filter(c => c.faturado === true);
  }

  /* Todos os itens conferíveis (checkboxes e total): a lista principal mais
     os itens fora de diária da conta Faturada. */
  function itensDaConferencia(dados) {
    return [...comandasExtrasDaConferencia(dados), ...itensVerificaveisFaturados(dados)]
      .sort((a, b) => (a.ordem || 0) - (b.ordem || 0));
  }

  /* Aba "Diárias faturadas": diárias faturadas e eventuais itens fora de
     diária lançados nessa conta. */
  function itensFaturados(dados) {
    const lista = [
      ...(dados.diarias || []).filter(d => d.faturado !== false),
      ...itensVerificaveisFaturados(dados)
    ];
    return lista.sort((a, b) => (a.ordem || 0) - (b.ordem || 0));
  }

  /* Itens que exigem verificação manual na conferência:
     - na conta Extra, só os itens de PDV HOSP (hospedagem);
     - na conta Faturada, qualquer item que não seja diária/hospedagem. */
  function itemPrecisaVerificar(item) {
    if (!item) return false;
    if (item.faturado === false) {
      return String(item.pdv || "").trim().toUpperCase() === "HOSP";
    }
    return item.faturado === true && !item.diaria;
  }

  /* Reconcilia o extrato com o estado guardado da UH. É usado tanto ao abrir
     o modal como pelo scan em segundo plano, para os dois caminhos darem
     exatamente o mesmo resultado. */
  function montarEstadoConferencia(anterior, info, dados) {
    const valida = conferenciaPertence(anterior, info);
    const itens = itensDaConferencia(dados);
    const comandas = {};
    itens.forEach(c => {
      const id = String(c.id);
      comandas[id] = valida ? estaConferida(anterior, id) : false;
    });
    const total = itens.length;
    const okCount = Object.values(comandas).filter(Boolean).length;
    const status = total === 0 ? "ok"
                 : okCount === total ? "ok"
                 : okCount === 0 ? "pendente" : "divergente";
    return {
      status, comandas,
      obs: valida ? (anterior.obs || "") : "",
      total,
      reserva: info.reserva,
      conta: info.conta,
      uh: info.numero,
      ts: new Date().toISOString()
    };
  }

  /* Grava a conferência de uma UH a partir de um extrato já carregado.
     Devolve o estado mesmo quando a gravação falha, para o modal ainda
     conseguir renderizar as marcações. */
  async function registrarConferenciaDaUh(uhEl, info, dados) {
    const conf = await carregarConferencia();
    const estado = montarEstadoConferencia(conf[info.numero], info, dados);
    conf[info.numero] = estado;

    let erroSalvar = null;
    try {
      await salvarConferencia(conf);
      const footer = uhEl.querySelector(".mapauh-popover-footer");
      if (footer) await atualizarBadge(footer, uhEl);
      atualizarEstatisticasSidebar();
      notificarResumo(conf);
    } catch (e) {
      erroSalvar = e;
    }
    return { estado, erroSalvar };
  }

  /* ------------------------------------------------------------
     A UH pode ser conferida?
     Somente as OCUPADAS: o card traz o atributo `state`
     (OCUPADA, LIVRE, LIMPEZA, MANUTENCAO...). Basta conter "OCUPADA".
     ------------------------------------------------------------ */
  function estaOcupada(uhEl) {
    const state = String(uhEl.getAttribute("state") || "").toUpperCase().trim();
    if (state) return state.includes("OCUPADA");
    // Fallback: o ícone carrega a classe icone-uh-<SITUACAO>
    const iconCls = uhEl.querySelector(".uh-icon")?.className || "";
    return /icone-uh-ocupada/i.test(iconCls);
  }

  /* ------------------------------------------------------------
     Extrai informações da UH a partir do DOM do card
     ------------------------------------------------------------ */
  function extrairInfoDaUH(uhEl) {
    const numero = uhEl.querySelector(".uh-footer span")?.textContent.replace(/\D/g, "") || "";
    const pop = uhEl.querySelector(".mapauh-main-popover");
    const reserva = pop?.querySelector("label[title^='Reserva']")?.textContent.match(/\d+/)?.[0] || "";
    const hospede = pop?.querySelector("label[title]:not([title^='Reserva']):not([title^='Saída'])")?.textContent.trim() || "";
    const saida   = pop?.querySelector("label[title^='Saída']")?.textContent.replace(/^Saída\s*/i, "").trim() || "";
    const tipo    = pop?.querySelector(".mapauh-popover-header b")?.textContent.match(/[A-Z]+/)?.[0] || "";
    // A conta de hospedagem (ID usado no extrato) fica no onclick do botão
    // nativo "Extrato de conta" (ex.: /extratoContaHospedagem/11601), NÃO no
    // label "Reserva" — reservas de grupo compartilham o mesmo número.
    const conta   = uhEl.querySelector("[id^='btn-extratoConta-']")?.getAttribute("onclick")?.match(/extratoContaHospedagem\/(\d+)/)?.[1] || "";
    return { uhId: uhEl.id, numero, reserva, hospede, saida, tipo, conta };
  }

  /* ------------------------------------------------------------
     Remove os botões/badges da extensão de uma UH.
     Usado quando a UH deixa de estar ocupada.
     ------------------------------------------------------------ */
  function removerBotoes(uhEl) {
    const footer = uhEl.querySelector(".mapauh-popover-footer");
    if (footer) {
      footer.querySelectorAll(".ext-conferir-wrap, .ext-lancar-wrap, .ext-sep")
        .forEach(el => el.remove());
    }
    const badgeCard = uhEl.querySelector(".ext-card-badge");
    if (badgeCard) badgeCard.remove();
  }

  /* ------------------------------------------------------------
     Injeta os 2 botões no popover nativo.
     Idempotente: se já injetado, apenas atualiza o badge.
     ------------------------------------------------------------ */
  async function injetarBotoes(uhEl) {
    if (!extAtiva) { removerBotoes(uhEl); return; }
    const footer = uhEl.querySelector(".mapauh-popover-footer");
    if (!footer) return;

    // Só injeta em UH ocupada. Livre, limpeza e manutenção ficam de fora.
    if (!estaOcupada(uhEl)) {
      console.log("[Conferência] UH", extrairInfoDaUH(uhEl).numero,
                  "state =", JSON.stringify(uhEl.getAttribute("state")),
                  "— não é OCUPADA, botões não injetados.");
      removerBotoes(uhEl);
      return;
    }
    console.log("[Conferência] UH", extrairInfoDaUH(uhEl).numero,
                "state =", JSON.stringify(uhEl.getAttribute("state")),
                "— ocupada, injetando botões.");

    // Já injetado? Só atualiza badge e sai
    if (footer.querySelector(".ext-conferir-wrap")) {
      await atualizarBadge(footer, uhEl);
      return;
    }

    // -------- Botão "Conferir comandas" --------
    const wrapConf = document.createElement("div");
    wrapConf.className = "div-btn-popover-grande ext-conferir-wrap";
    wrapConf.innerHTML = `
      <a class="btn btn-popover-grande ext-conferir no-padding" href="javascript:void(0)"
         title="Conferir comandas">
        <i class="ace-icon fa fa-check-square-o"></i>
        <span>Conferir comandas</span>
        <span class="ext-badge" data-badge></span>
      </a>`;
    wrapConf.querySelector("a").addEventListener("click", (e) => {
      e.preventDefault(); e.stopPropagation();
      abrirModalConferencia(uhEl);
    });

    // -------- Botão "Lançar comandas" --------
    const wrapLanc = document.createElement("div");
    wrapLanc.className = "div-btn-popover-grande ext-lancar-wrap";
    wrapLanc.innerHTML = `
      <a class="btn btn-popover-grande ext-lancar no-padding" href="javascript:void(0)"
         title="Lançar comandas">
        <i class="ace-icon fa icon-popup_uh_lancar_comanda"></i>
        <span>Lançar comandas</span>
      </a>`;
    wrapLanc.querySelector("a").addEventListener("click", (e) => {
      e.preventDefault(); e.stopPropagation();
      abrirModalLancamento(uhEl);
    });

    // Insere ANTES do botão nativo "Extrato de conta".
    // Usa .before() (no lugar de footer.insertBefore) porque o botão
    // nativo pode estar aninhado num <div> intermediário, e .before()
    // insere no pai correto independentemente da profundidade.
    const btnNativo = footer.querySelector(".div-btn-popover-grande:not(.ext-conferir-wrap):not(.ext-lancar-wrap)");
    if (btnNativo) {
      const sep = document.createElement("div");
      sep.className = "space-btns-border ext-sep";
      btnNativo.before(wrapLanc, wrapConf, sep);
    } else {
      footer.appendChild(wrapLanc);
      footer.appendChild(wrapConf);
    }

    await atualizarBadge(footer, uhEl);
  }

  /* ------------------------------------------------------------
     Atualiza o badge no botão (e opcionalmente no card)
     ------------------------------------------------------------ */
  async function atualizarBadge(footer, uhEl) {
    const conf = await carregarConferencia();
    const info = extrairInfoDaUH(uhEl);
    const c = conferenciaDaUh(conf, info);
    const badge = footer.querySelector("[data-badge]");
    if (!badge) return;

    if (!c) {
      badge.textContent = "";
      badge.className = "ext-badge";
      atualizarBadgeNoCard(uhEl, null, 0, 0);
      return;
    }

    const total = c.total || 0;
    const ok = Object.values(c.comandas || {}).filter(Boolean).length;
    const pend = total - ok;

    if (c.status === "ok") {
      badge.className = "ext-badge ok"; badge.textContent = "✓";
    } else if (c.status === "divergente") {
      badge.className = "ext-badge div"; badge.textContent = `⚠ ${pend}`;
    } else if (pend > 0) {
      badge.className = "ext-badge pend"; badge.textContent = pend;
    } else {
      badge.className = "ext-badge"; badge.textContent = "";
    }

    atualizarBadgeNoCard(uhEl, c.status, total, ok);
  }

  /* ------------------------------------------------------------
     Badge no card da UH (canto do ícone)
     ------------------------------------------------------------ */
  function atualizarBadgeNoCard(uhEl, status, total, okCount) {
    const icon = uhEl.querySelector(".uh-icon") || uhEl.querySelector(".conteudo-draggeable");
    if (!icon) return;
    if (getComputedStyle(icon).position === "static") {
      icon.style.position = "relative";
    }

    let badge = icon.querySelector(".ext-card-badge");
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "ext-card-badge";
      icon.appendChild(badge);
    }

    if (!status) {
      badge.textContent = "";
      badge.className = "ext-card-badge";
      return;
    }

    const pend = total - okCount;
    if (status === "ok") {
      badge.className = "ext-card-badge ok"; badge.textContent = "✓";
    } else if (status === "divergente") {
      badge.className = "ext-card-badge div"; badge.textContent = `⚠ ${pend}`;
    } else if (pend > 0) {
      badge.className = "ext-card-badge pend"; badge.textContent = pend;
    } else {
      badge.textContent = ""; badge.className = "ext-card-badge";
    }
  }

  /* ------------------------------------------------------------
     Modal (Shadow DOM — CSS isolado)
     ------------------------------------------------------------ */
  const MODAL_CSS = `
    *{box-sizing:border-box;font-family:Roboto,"Open Sans",sans-serif}
    .backdrop{position:fixed;inset:0;background:rgba(0,0,0,.5);
      display:flex;align-items:center;justify-content:center;z-index:2147483647}
    .modal{background:#fff;border-radius:8px;width:min(900px,90vw);
      max-height:92vh;overflow:auto;box-shadow:0 10px 40px rgba(0,0,0,.3);
      font-size:13px;color:#393939}
    .header{display:flex;justify-content:space-between;align-items:center;gap:10px;
      padding:14px 18px;border-bottom:1px solid #e9ecef;position:sticky;top:0;
      background:#fff;z-index:2}
    .header h2{margin:0;font-size:16px;color:#0684c6;flex:1 1 auto;min-width:0;
      overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .uh-destaque-col{grid-column:3;grid-row:1 / span 2;align-self:center;width:220px;
      display:flex;flex-direction:column;gap:6px}
    .uh-destaque{width:100%;padding:8px 12px;border-radius:8px;background:#6f42c1;color:#fff;
      display:flex;align-items:center;justify-content:center;gap:10px;line-height:1;
      box-shadow:0 2px 8px rgba(111,66,193,.28)}
    .uh-destaque-prefixo{font-size:14px;font-weight:700;letter-spacing:1.5px;opacity:.92}
    .uh-destaque-num{font-size:34px;font-weight:800;letter-spacing:.5px}
    .uh-extrato-btn{width:100%;display:flex;align-items:center;justify-content:center;gap:6px;
      padding:8px 10px;border:0;border-radius:8px;background:#e96b6b;color:#fff;
      font:600 13px/1.2 Roboto,"Open Sans",sans-serif;cursor:pointer;
      box-shadow:0 2px 6px rgba(233,107,107,.25);transition:background .15s}
    .uh-extrato-btn:hover{background:#d9534f}
    .uh-extrato-btn:focus-visible{outline:2px solid rgba(233,107,107,.42);outline-offset:2px}
    .uh-extrato-btn .fa{font-family:FontAwesome;font-size:16px;font-style:normal;line-height:1}
    .uh-extrato-btn .fa::before{content:"M"}
    .close{border:0;background:transparent;font-size:24px;cursor:pointer;color:#868e96;line-height:1;flex:0 0 auto}
    /* Pesquisa por UH no modal de conferência. */
    .nav-search{position:relative;flex:0 0 auto}
    .nav-search input{width:132px;height:28px;border:1px solid #ced4da;border-radius:4px;
      padding:0 8px;font-size:12px;color:#393939;background:#fff}
    .nav-search input:focus{outline:2px solid rgba(6,132,198,.22);border-color:#0684c6}
    .nav-search-dd{display:none;position:absolute;top:33px;right:0;min-width:168px;
      max-height:240px;overflow:auto;background:#fff;border:1px solid #ddd;border-radius:4px;
      box-shadow:0 3px 10px rgba(0,0,0,.15);z-index:10}
    .nav-search-dd .opt{padding:6px 10px;font-size:12px;cursor:pointer;white-space:nowrap}
    .nav-search-dd .opt:hover{background:#f1f5f9}
    @media (max-width:620px){.nav-search input{width:96px}}
    .info{display:grid;grid-template-columns:1fr 1fr auto;gap:10px 18px;
      align-items:center;padding:12px 18px;background:#f8f9fa;font-size:13px}
    @media (max-width:620px){
      .info{grid-template-columns:1fr 1fr}
      .uh-destaque-col{grid-column:1 / -1;grid-row:auto;justify-self:center;width:200px}
      .uh-destaque-num{font-size:30px}
    }
    .abas{display:flex;gap:4px;padding:8px 18px 0;border-bottom:1px solid #e9ecef}
    .aba{border:0;background:transparent;padding:8px 14px;font-size:13px;cursor:pointer;
      color:#868e96;border-bottom:2px solid transparent}
    .aba.ativa{color:#0684c6;border-bottom-color:#0684c6;font-weight:600}
    .aba.aba-alerta{color:#dc2626;font-weight:600}
    .aba.aba-alerta.ativa{color:#dc2626;border-bottom-color:#dc2626}
    .aba-icone{margin-right:4px}
    table{width:100%;border-collapse:collapse;font-size:13px}
    th,td{padding:8px 10px;border-bottom:1px solid #f1f3f5;text-align:left}
    th{background:#f8f9fa;font-weight:600;color:#495057;position:sticky;top:58px;z-index:1}
    tr.ok td{background:#f1fdf4}
    tr.div td{background:#fff5f5}
    input[type=checkbox]{transform:scale(1.2);cursor:pointer}
    .tag{background:#fff3bf;color:#946200;font-size:10px;padding:2px 6px;
      border-radius:4px;margin-left:6px;font-weight:700}
    .tag.tag-verificar{background:#dc2626;color:#fff;border:1px solid #b91c1c;
      box-shadow:0 1px 2px rgba(185,28,28,.28)}
    .tag.tag-particular{background:#e0f2fe;color:#075985;border:1px solid #7dd3fc;
      box-shadow:0 1px 2px rgba(7,89,133,.18)}
    tr.ext-item-verificar td{background:#fff1f2}
    tr.ext-item-verificar td:first-child{box-shadow:inset 5px 0 0 #dc2626}
    tr.ext-item-verificar td.desc{color:#991b1b;font-weight:600}
    .pdv{display:inline-block;background:#e9ecef;color:#495057;font-size:10px;
      padding:2px 6px;border-radius:4px;font-weight:700}
    .vazio{text-align:center;color:#adb5bd;padding:24px}
    .obs{padding:12px 18px}
    .obs label{display:block;font-size:12px;color:#868e96;margin-bottom:4px}
    .obs textarea{width:100%;border:1px solid #ced4da;border-radius:4px;
      padding:6px;font-size:13px;resize:vertical}
    .footer{padding:12px 18px;display:flex;gap:8px;justify-content:flex-end;
      border-top:1px solid #e9ecef;position:sticky;bottom:0;background:#fff}
    .prim{padding:8px 14px;border-radius:5px;font-size:13px;cursor:pointer;
      background:#0684c6;color:#fff;border:1px solid #0684c6;font-weight:500}
    .prim:hover{background:#00679d}
    .sec{padding:8px 14px;border-radius:5px;font-size:13px;cursor:pointer;
      background:#f8f9fa;color:#495057;border:1px solid #ced4da;font-weight:500}
    .sec:hover{background:#e9ecef}
    .loading{padding:40px;text-align:center;color:#868e96}
    /* Navegação lateral entre UHs no modal de conferência. */
    .nav-arrow{position:fixed;top:50%;transform:translateY(-50%);z-index:2147483647;
      width:38px;height:64px;border:1px solid #d8dee5;border-radius:10px;
      background:rgba(255,255,255,.96);color:#495057;font-size:30px;line-height:1;
      cursor:pointer;display:flex;align-items:center;justify-content:center;
      box-shadow:0 4px 16px rgba(0,0,0,.25);
      transition:background .15s,color .15s,opacity .15s}
    .nav-arrow:hover:not(:disabled){background:#0684c6;color:#fff;border-color:#0684c6}
    .nav-arrow:disabled{opacity:.25;cursor:not-allowed}
    /* Coladas ao modal em ecrãs largos; nas bordas quando não há espaço. */
    .nav-arrow.prev{left:max(8px, calc(50% - min(450px,45vw) - 48px))}
    .nav-arrow.next{right:max(8px, calc(50% - min(450px,45vw) - 48px))}
    .nav-pos{font-size:12px;font-weight:400;color:#868e96;margin-left:8px;white-space:nowrap}
    @media (max-width:900px){
      .nav-arrow{width:34px;height:56px;font-size:26px}
    }
  `;

  /* Lista de UHs ocupadas para navegar no modal de conferência.
     Respeita o filtro de check-out quando o UH atual está visível. */
  function listaUHsConferencia(uhElAtual) {
    const todas = [...document.querySelectorAll(".uh-main")].filter(estaOcupada);
    const visiveis = todas.filter(c => !c.classList.contains("ext-uh-oculta"));
    const base = visiveis.includes(uhElAtual) ? visiveis : todas;
    return base
      .map(el => ({ el, info: extrairInfoDaUH(el) }))
      .filter(x => x.info.numero && (x.info.conta || x.info.reserva));
  }

  async function abrirModalConferencia(uhEl) {
    if (!extAtiva) return;
    const info = extrairInfoDaUH(uhEl);

    // Cria host + shadow
    const host = document.createElement("div");
    host.id = "ext-conferencia-host";
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: "open" });

    // Estado inicial: carregando
    shadow.innerHTML = `
      <style>${MODAL_CSS}</style>
      <div class="backdrop">
        <div class="modal">
          <div class="loading">Buscando extrato da UH ${info.numero}…</div>
        </div>
      </div>`;

    let aoTeclar = null;
    let dirty = false;
    let salvarAtual = null;
    let fechando = false;
    const fechar = async () => {
      if (fechando) return;
      fechando = true;
      // Fechar (×, clique fora ou Esc) também guarda a conferência quando
      // houve alterações, para um fecho acidental não perder o trabalho.
      if (dirty && salvarAtual) {
        try {
          await salvarAtual(true);
        } catch (e) {
          console.error("[Conferência] falha ao salvar ao fechar:", e);
          toastExt("Não foi possível salvar a conferência da UH " + info.numero + ".");
        }
      }
      if (aoTeclar) window.removeEventListener("keydown", aoTeclar, true);
      host.remove();
    };
    shadow.querySelector(".backdrop").addEventListener("click", e => {
      if (e.target.classList.contains("backdrop")) fechar();
    });

    // Busca extrato
    let dados;
    try {
      dados = await buscarExtrato(info.conta || info.reserva);
    } catch (err) {
      shadow.querySelector(".loading").innerHTML =
        `<span style="color:#CA0806">Erro: ${err.message}</span><br><br>
         <button class="sec" id="fechar-erro">Fechar</button>`;
      shadow.querySelector("#fechar-erro").addEventListener("click", fechar);
      return;
    }

    // Carrega o estado persistido e reconcilia-o com a reserva/conta atuais.
    // - Se a reserva mudou (novo hóspede), a conferência antiga é descartada.
    // - Mantêm-se as marcações das comandas que ainda existem, acrescentam-se
    //   as novas por conferir e removem-se as que já desapareceram.
    // - Grava-se logo ao abrir, para os indicadores (badges/estatísticas)
    //   refletirem o estado real desta reserva.
    const { estado, erroSalvar } = await registrarConferenciaDaUh(uhEl, info, dados);
    if (erroSalvar) {
      console.error("[Conferência] falha ao registar a conferência ao abrir:", erroSalvar);
      dirty = true;   // tenta novamente ao fechar
    }

    // Renderiza o modal completo
    const listaItens = comandasExtrasDaConferencia(dados);
    const listaDiarias = itensFaturados(dados);
    const totalConferencia = itensDaConferencia(dados).length;
    const temVerificacaoFaturada = itensVerificaveisFaturados(dados).length > 0;

    // Particular é o único tipo que precisa ficar explícito na conferência:
    // é cobrança direta do hóspede, não uma conta faturada.
    const ocupacao = String(dados.ocupacao || "").trim();
    const ehParticular = /^particular$/i.test(ocupacao) ||
                         String(dados.tipoFaturamento || "").toUpperCase() === "PARTICULAR";
    const ocupacaoHtml = ehParticular
      ? '<span class="tag tag-particular" title="Faturamento particular — cobrança direta do hóspede">PARTICULAR</span>'
      : (ocupacao ? escaparHtml(ocupacao) : "—");

    const linhasDiarias = listaDiarias.map(d => {
      const verificavel = itemPrecisaVerificar(d);
      return `
        <tr${verificavel ? ` data-cid="${d.id}" class="ext-item-verificar"` : ""}>
          <td>${verificavel ? `<input type="checkbox" class="chk" data-cid="${d.id}" ${estaConferida(estado, d.id) ? "checked" : ""} title="Marque para confirmar que verificou este item" aria-label="Verificar item">` : ""}</td>
          <td class="desc">${d.descricao}${verificavel ? ' <span class="tag tag-verificar" title="Item fora de diária na conta Faturada — confira antes de concluir">⚠ VERIFICAR!</span>' : ""}</td>
          <td>${d.qtd}</td>
          <td>R$ ${d.valor.toFixed(2)}</td>
          <td>${d.data}</td>
        </tr>`;
    }).join("");

    shadow.innerHTML = `
      <style>${MODAL_CSS}</style>
      <div class="backdrop">
        <button type="button" class="nav-arrow prev" data-nav="-1"
                title="UH anterior (←)" aria-label="UH anterior">‹</button>
        <div class="modal">
          <header class="header">
            <h2>Conferência UH ${info.numero}${info.tipo ? " · " + info.tipo : ""}${info.hospede ? " · " + info.hospede : ""}<span class="nav-pos" data-nav-pos></span></h2>
            <div class="nav-search">
              <input type="text" class="nav-search-input" placeholder="Ir para UH…"
                     autocomplete="off" aria-label="Ir para UH">
              <div class="nav-search-dd" role="listbox"></div>
            </div>
            <button class="close">×</button>
          </header>
          <div class="info">
            <div><b>Reserva:</b> ${info.reserva || "—"}</div>
            <div><b>Saída:</b> ${info.saida || "—"}</div>
            <div><b>Ocupação:</b> ${ocupacaoHtml}</div>
            <div><b>Total de itens:</b> ${totalConferencia}</div>
            <div class="uh-destaque-col">
              <div class="uh-destaque" aria-label="Apartamento ${escaparHtml(info.numero)}">
                <span class="uh-destaque-prefixo">UH</span>
                <span class="uh-destaque-num">${escaparHtml(info.numero)}</span>
              </div>
              ${info.conta ? `
              <button type="button" class="uh-extrato-btn" title="Abrir o extrato de conta da UH ${escaparHtml(info.numero)}">
                <i class="ace-icon fa icon-extrato_de_conta" aria-hidden="true"></i>
                <span>Extrato de conta</span>
              </button>` : ""}
            </div>
          </div>
          <div class="abas">
            <button class="aba ativa" data-aba="comandas">Comandas e extras (${listaItens.length})</button>
            <button class="aba${temVerificacaoFaturada ? " aba-alerta" : ""}" data-aba="diarias">${temVerificacaoFaturada ? '<span class="aba-icone">⚠</span> ' : ""}Diárias faturadas (${listaDiarias.length})</button>
          </div>
          <div class="painel" data-painel="comandas">
            <table>
              <thead><tr>
                <th style="width:40px">✓</th>
                <th style="width:90px">N° Comanda</th>
                <th>Descrição</th>
                <th style="width:50px">Qtd</th>
                <th style="width:70px">PDV</th>
                <th style="width:100px">Valor</th>
                <th style="width:110px">Data</th>
                <th style="width:110px">Status</th>
              </tr></thead>
              <tbody>
                ${listaItens.length ? listaItens.map(c => `
                  <tr data-cid="${c.id}"${itemPrecisaVerificar(c) ? ' class="ext-item-verificar"' : ""}>
                    <td><input type="checkbox" class="chk" data-cid="${c.id}" ${estaConferida(estado, c.id) ? "checked" : ""}></td>
                    <td>${c.comanda || "—"}</td>
                    <td class="desc">${c.descricao}${itemPrecisaVerificar(c) ? ' <span class="tag tag-verificar" title="Item que exige conferência manual — confira antes de concluir">⚠ VERIFICAR!</span>' : ""}${c.cortesia ? ' <span class="tag">CORTESIA</span>' : ""}</td>
                    <td>${c.qtd}</td>
                    <td><span class="pdv">${c.pdv || "—"}</span></td>
                    <td>R$ ${c.valor.toFixed(2)}</td>
                    <td>${c.data}</td>
                    <td class="cel-status"></td>
                  </tr>`).join("")
                  : `<tr><td colspan="8" class="vazio">Nenhum item lançado.</td></tr>`}
              </tbody>
            </table>
          </div>
          <div class="painel" data-painel="diarias" style="display:none">
            <table>
              <thead><tr><th style="width:40px">✓</th><th>Descrição</th><th style="width:60px">Qtd</th>
                <th style="width:100px">Valor</th><th style="width:150px">Data</th></tr></thead>
              <tbody>
                ${linhasDiarias || `<tr><td colspan="5" class="vazio">Nenhuma diária faturada.</td></tr>`}
              </tbody>
            </table>
          </div>
          <div class="obs">
            <label>Observações</label>
            <textarea rows="2" placeholder="Ex: comanda X não localizada...">${estado.obs || ""}</textarea>
          </div>
          <footer class="footer">
            <button class="sec" data-acao="marcar-todas">Marcar todas OK</button>
            <button class="sec" data-acao="desmarcar">Desmarcar</button>
            <button class="prim" data-acao="salvar">Salvar conferência</button>
          </footer>
        </div>
        <button type="button" class="nav-arrow next" data-nav="1"
                title="Próxima UH (→)" aria-label="Próxima UH">›</button>
      </div>`;

    // ----- Navegação lateral entre UHs -----
    const lista = listaUHsConferencia(uhEl);
    const idx = lista.findIndex(x => x.el === uhEl || x.info.numero === info.numero);
    let navegando = false;

    const salvar = async (silencioso) => {
      const comandas = {};
      shadow.querySelectorAll(".chk").forEach(c => comandas[c.dataset.cid] = c.checked);

      const total = totalConferencia;
      const okCount = Object.values(comandas).filter(Boolean).length;
      const status = total === 0 ? "ok"
                   : okCount === total ? "ok"
                   : okCount === 0 ? "pendente" : "divergente";

      const todas = await carregarConferencia();
      todas[info.numero] = {
        status, comandas,
        obs: shadow.querySelector("textarea").value,
        total,
        reserva: info.reserva,
        conta: info.conta,
        uh: info.numero,
        ts: new Date().toISOString()
      };
      await salvarConferencia(todas);

      const footer = uhEl.querySelector(".mapauh-popover-footer");
      if (footer) await atualizarBadge(footer, uhEl);
      atualizarEstatisticasSidebar();
      notificarResumo(todas);

      dirty = false;
      if (silencioso) toastExt("Conferência da UH " + info.numero + " salva.");
    };
    salvarAtual = salvar;

    const irPara = async (alvo) => {
      if (navegando || !alvo) return;
      if (alvo.el === uhEl || String(alvo.info.numero) === String(info.numero)) return;
      navegando = true;
      try {
        // Guarda o progresso antes de trocar de UH (só se houve alterações),
        // para o utilizador não perder as marcações feitas.
        if (dirty) await salvar(true);
        fechar();
        abrirModalConferencia(alvo.el);
      } catch (e) {
        console.error("[Conferência] falha ao navegar:", e);
        toastExt("Não foi possível salvar a conferência da UH " + info.numero + ".");
        navegando = false;
      }
    };
    const navegar = (delta) => {
      const alvo = idx >= 0 ? lista[idx + delta] : null;
      return irPara(alvo);
    };

    // Setas visuais + posição (ex.: 3/26).
    const pos = shadow.querySelector("[data-nav-pos]");
    if (pos) pos.textContent = idx >= 0 ? " · " + (idx + 1) + "/" + lista.length : "";
    shadow.querySelectorAll("[data-nav]").forEach(btn => {
      const delta = parseInt(btn.dataset.nav, 10) || 0;
      btn.disabled = idx < 0 || !lista[idx + delta];
      btn.addEventListener("click", () => navegar(delta));
    });

    // Pesquisa por UH (mesma lista das setas).
    const busca = shadow.querySelector(".nav-search");
    const buscaInput = shadow.querySelector(".nav-search-input");
    const buscaDD = shadow.querySelector(".nav-search-dd");
    const fecharBusca = () => { buscaDD.style.display = "none"; };
    const escolherBusca = (alvo) => {
      if (!alvo) return;
      buscaInput.value = "";
      fecharBusca();
      irPara(alvo);
    };
    const renderBusca = (termo) => {
      const v = String(termo || "").trim();
      buscaDD.innerHTML = "";
      if (!v) { fecharBusca(); return; }
      const achados = lista
        .filter(x => String(x.info.numero).includes(v))
        .slice(0, 8);
      if (!achados.length) { fecharBusca(); return; }
      achados.forEach(alvo => {
        const opt = document.createElement("div");
        opt.className = "opt";
        opt.textContent = "UH " + alvo.info.numero;
        opt.addEventListener("mousedown", e => e.preventDefault());
        opt.addEventListener("click", () => escolherBusca(alvo));
        buscaDD.appendChild(opt);
      });
      buscaDD.style.display = "block";
    };
    buscaInput.addEventListener("input", () => renderBusca(buscaInput.value));
    buscaInput.addEventListener("focus", () => {
      if (buscaInput.value) renderBusca(buscaInput.value);
    });
    buscaInput.addEventListener("keydown", e => {
      const v = buscaInput.value.trim();
      if (e.key === "Enter") {
        if (!v) return;
        const alvo = lista.find(x => String(x.info.numero) === v)
                  || lista.find(x => String(x.info.numero).includes(v));
        if (alvo) {
          e.preventDefault();
          e.stopPropagation();
          escolherBusca(alvo);
        }
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        buscaInput.value = "";
        fecharBusca();
        buscaInput.blur();
      }
    });
    shadow.addEventListener("click", e => {
      if (!busca.contains(e.target)) fecharBusca();
    });

    // Teclado: ←/→ navegam, Esc fecha. Ignora campos de texto (mas não
    // checkboxes), para o utilizador poder escrever nas observações.
    aoTeclar = (e) => {
      if (!document.getElementById("ext-conferencia-host")) return;
      // O evento atravessa o Shadow DOM com `target` retargetizado para o
      // host; o foco real está em shadow.activeElement.
      const ativo = shadow.activeElement || e.target;
      // Esc fecha sempre — inclusive com o cursor nas observações. A
      // exceção é a lista de pesquisa aberta: aí o Esc fecha só a lista.
      if (e.key === "Escape") {
        if (shadow.activeElement === buscaInput && buscaDD.style.display === "block") return;
        e.preventDefault();
        e.stopPropagation();
        fechar();
        return;
      }
      const digitando = ativo && (
        ativo.tagName === "TEXTAREA" ||
        ativo.isContentEditable ||
        (ativo.tagName === "INPUT" && /^(text|number|search|email|url|tel|password)$/i.test(ativo.type || "text"))
      );
      if (digitando) return;
      if (e.key === "ArrowLeft") { e.preventDefault(); e.stopPropagation(); navegar(-1); }
      else if (e.key === "ArrowRight") { e.preventDefault(); e.stopPropagation(); navegar(1); }
    };
    window.addEventListener("keydown", aoTeclar, true);

    // ----- Handlers -----
    shadow.querySelector(".close").addEventListener("click", fechar);

    // Abre o extrato de conta pela mesma ação do botão nativo do mapa.
    const btnExtrato = shadow.querySelector(".uh-extrato-btn");
    if (btnExtrato) {
      btnExtrato.addEventListener("click", async (e) => {
        e.preventDefault();
        e.stopPropagation();
        await fechar();
        const btnNativo = uhEl.querySelector("[id^='btn-extratoConta-']");
        if (btnNativo) {
          btnNativo.click();
        } else if (info.conta) {
          location.hash = "#/extratoContaHospedagem/" + encodeURIComponent(info.conta);
        }
      });
    }
    shadow.querySelector(".backdrop").addEventListener("click", e => {
      if (e.target.classList.contains("backdrop")) fechar();
    });

    shadow.querySelectorAll(".aba").forEach(btn => {
      btn.addEventListener("click", () => {
        shadow.querySelectorAll(".aba").forEach(b => b.classList.remove("ativa"));
        btn.classList.add("ativa");
        shadow.querySelectorAll(".painel").forEach(p => {
          p.style.display = p.dataset.painel === btn.dataset.aba ? "" : "none";
        });
      });
    });

    const atualizarLinha = tr => {
      const chk = tr.querySelector(".chk");
      if (!chk) return;
      tr.classList.toggle("ok", chk.checked);
      tr.classList.toggle("div", !chk.checked);
      const cel = tr.querySelector(".cel-status");
      if (cel) cel.textContent = chk.checked ? "✅ OK" : "⚠️ pendente";
    };
    shadow.querySelectorAll("tr[data-cid]").forEach(atualizarLinha);
    shadow.querySelectorAll(".chk").forEach(chk => {
      chk.addEventListener("change", () => {
        dirty = true;
        atualizarLinha(chk.closest("tr"));
      });
    });

    shadow.querySelector("[data-acao='marcar-todas']").addEventListener("click", () => {
      dirty = true;
      // Só a lista principal de comandas/extra. Os itens da conta Faturada
      // exigem verificação manual e não podem ser marcados em lote.
      const painel = shadow.querySelector('[data-painel="comandas"]');
      painel.querySelectorAll(".chk").forEach(c => c.checked = true);
      painel.querySelectorAll("tr[data-cid]").forEach(atualizarLinha);
    });
    shadow.querySelector("[data-acao='desmarcar']").addEventListener("click", () => {
      dirty = true;
      shadow.querySelectorAll(".chk").forEach(c => c.checked = false);
      shadow.querySelectorAll("tr[data-cid]").forEach(atualizarLinha);
    });
    shadow.querySelector("textarea").addEventListener("input", () => { dirty = true; });

    shadow.querySelector("[data-acao='salvar']").addEventListener("click", async () => {
      try {
        await salvar(false);
        fechar();
      } catch (e) {
        console.error("[Conferência] falha ao salvar:", e);
        toastExt("Não foi possível salvar a conferência da UH " + info.numero + ".");
      }
    });
  }

  /* ------------------------------------------------------------
     Modal de Lançamento de Comandas
     Overlay no documento principal (SEM Shadow DOM) para reutilizar
     o form nativo do Desbravador — assim o usuário não sai do Mapa de UHs.
     ------------------------------------------------------------ */
  const LANCAMENTO_CSS = `
    .ext-lanc-overlay{position:fixed;inset:0;background:rgba(0,0,0,.55);
      z-index:1045;display:flex;align-items:center;justify-content:center}
    .ext-lanc-panel{background:#fff;width:min(1240px,96vw);max-height:94vh;
      display:flex;flex-direction:column;border-radius:6px;overflow:hidden;
      box-shadow:0 12px 44px rgba(0,0,0,.35)}
    .ext-lanc-header{display:flex;justify-content:space-between;align-items:center;gap:12px;
      padding:12px 18px;border-bottom:1px solid #e9ecef;background:#fff;flex:0 0 auto}
    .ext-lanc-nav{display:flex;align-items:center;gap:7px;min-width:0;flex:1 1 auto}
    .ext-lanc-nav h3{margin:0;font-size:16px;color:#393939;font-weight:600;
      white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .ext-lanc-nav-btn{width:30px;height:30px;border:1px solid #ced4da;border-radius:5px;
      background:#f8f9fa;color:#495057;font-size:20px;line-height:1;cursor:pointer;
      display:flex;align-items:center;justify-content:center;padding:0;flex:0 0 auto}
    .ext-lanc-nav-btn:hover:not(:disabled){background:#0684c6;border-color:#0684c6;color:#fff}
    .ext-lanc-nav-btn:disabled{opacity:.35;cursor:not-allowed}
    .ext-lanc-tools{display:flex;align-items:center;gap:10px;flex:0 0 auto}
    .ext-lanc-search{position:relative}
    .ext-lanc-search input{width:150px;height:30px;border:1px solid #ced4da;border-radius:4px;
      padding:0 8px;font-size:12px;color:#393939;background:#fff}
    .ext-lanc-search input:focus{outline:2px solid rgba(6,132,198,.22);border-color:#0684c6}
    .ext-lanc-search-dd{display:none;position:absolute;top:34px;right:0;min-width:170px;
      max-height:240px;overflow:auto;background:#fff;border:1px solid #ddd;border-radius:4px;
      box-shadow:0 3px 10px rgba(0,0,0,.15);z-index:20}
    .ext-lanc-opt{padding:6px 10px;font-size:12px;cursor:pointer;white-space:nowrap}
    .ext-lanc-opt:hover{background:#f1f5f9}
    .ext-lanc-close{border:0;background:transparent;font-size:24px;line-height:1;
      cursor:pointer;color:#868e96;flex:0 0 auto}
    @media (max-width:760px){.ext-lanc-search input{width:105px}}
    @media (max-width:600px){.ext-lanc-search{display:none}}
    .ext-lanc-body{flex:1 1 auto;overflow-y:auto;overflow-x:hidden;background:#fff;padding:0}
    .ext-lanc-loading{padding:40px;text-align:center;color:#868e96}
    .ext-lanc-error{margin:12px 18px;padding:10px 14px;background:#fff5f5;
      border:1px solid #f5c6cb;color:#721c24;border-radius:4px;font-size:13px}
    .ext-lanc-toast{position:fixed;bottom:24px;right:24px;background:#40C057;color:#fff;
      padding:10px 16px;border-radius:6px;z-index:9999;box-shadow:0 2px 10px rgba(0,0,0,.25);
      font-size:14px}
    .ext-lanc-toast.erro{background:#CA0806}
    .ext-lanc-context{display:flex;flex-wrap:wrap;gap:4px 22px;padding:9px 18px;
      background:#f8f9fa;border-bottom:1px solid #e9ecef;font-size:12px;color:#2c3e50}
    .ext-lanc-context .ext-lanc-ctx-item{white-space:nowrap;max-width:420px;overflow:hidden;
      text-overflow:ellipsis}
    .ext-lanc-context b{color:#868e96;font-weight:600;text-transform:uppercase;font-size:10px;
      letter-spacing:.4px;margin-right:5px}
    .ext-lanc-aviso{margin:0;padding:9px 18px;background:#fff3bf;border-bottom:1px solid #ffe08a;
      color:#8a6d1b;font-size:12px;font-weight:600}
  `;

  let _lancCssInjetado = false;
  function garantirCssLancamento() {
    if (_lancCssInjetado || document.getElementById("ext-lanc-css")) return;
    const st = document.createElement("style");
    st.id = "ext-lanc-css";
    st.textContent = LANCAMENTO_CSS;
    document.head.appendChild(st);
    _lancCssInjetado = true;
  }

  /* ------------------------------------------------------------
     PONTE isolated world -> main world.
     O `detail` de um CustomEvent NÃO é fiável entre worlds: um objeto criado
     no isolated world pode ser ilegível (ou lançar exceção) quando o main
     world o lê — foi o que fez o modal de lançamento deixar de aparecer no
     navegador real, apesar de funcionar no harness (que corre tudo no MESMO
     world). Por isso o payload viaja em JSON num ATRIBUTO do DOM (o DOM é
     partilhado pelos dois worlds) e também no `detail` como string, que é um
     primitivo e por isso sempre legível. O evento serve apenas de sinal.
     ------------------------------------------------------------ */
  /* Cada pedido leva um id único (`_req`) no payload: sem isso, dois pedidos
     iguais (ex.: clicar duas vezes em "Lançar comandas" na mesma UH) seriam
     tratados como o mesmo e o segundo era ignorado pelo dedupe do canal. */
  let _ponteSeq = 0;
  function emitirParaMainWorld(nome, payload) {
    let json = "{}";
    try {
      const dados = Object.assign({}, payload || {});
      dados._req = ++_ponteSeq + "@" + Date.now();
      json = JSON.stringify(dados);
    } catch (_) { json = "{}"; }
    try { document.documentElement.setAttribute("data-ext-ponte-" + nome, json); } catch (_) {}
    document.dispatchEvent(new CustomEvent(nome, { detail: json }));
  }

  /* ⚠️ OBSOLETO (não usado, não injetado): o modal de lançamento passou a
     correr em `main-world.js`, declarado no manifest com world:"MAIN" — um
     <script> inline injetado a partir daqui não executa em todos os
     ambientes e deixava o modal por abrir. Fica só até ser removido.
     ------------------------------------------------------------ */
  const LANCAMENTO_MAIN_WORLD_OBSOLETO = [
    "(() => {",
    "  'use strict';",
    "  if (window.__extLancamentoInjetado) return;",
    "  window.__extLancamentoInjetado = true;",
    "  console.log('[CONF/main] bridge de lancamento instalado no main world');",
    "",
    "  /* Payload vindo do content script (isolated world). O `detail` pode ser",
    "     ilegível entre worlds, por isso tentamos: detail em JSON (string) ->",
    "     atributo data-ext-ponte-* no <html> -> detail cru (modo mesmo world). */",
    "  function extPayload(e) {",
    "    try { if (e && typeof e.detail === 'string' && e.detail) return JSON.parse(e.detail); } catch (_) {}",
    "    try { var raw = document.documentElement.getAttribute('data-ext-ponte-ext-lancar'); if (raw) return JSON.parse(raw); } catch (_) {}",
    "    try { return (e && e.detail) || {}; } catch (_) { return {}; }",
    "  }",
    "",
    "  function toast(msg, erro) {",,
    "    var t = document.createElement('div');",
    "    t.className = 'ext-lanc-toast' + (erro ? ' erro' : '');",
    "    t.textContent = msg;",
    "    document.body.appendChild(t);",
    "    setTimeout(function(){ t.remove(); }, 3500);",
    "  }",
    "",
    "  function mostrarErro(overlay, raw) {",
    "    try { if (typeof window.toDesmarcarCamposErroValidacaoComanda === 'function') window.toDesmarcarCamposErroValidacaoComanda(); } catch(e){}",
    "    try { if (typeof window.toMarcarCamposErrosValidacaoComanda === 'function') window.toMarcarCamposErrosValidacaoComanda({ responseText: raw }); } catch(e){}",
    "    var body = overlay.querySelector('.ext-lanc-body');",
    "    if (!body) return;",
    "    var banner = body.querySelector('.ext-lanc-error');",
    "    if (!banner) { banner = document.createElement('div'); banner.className = 'ext-lanc-error'; body.insertBefore(banner, body.firstChild); }",
    "    banner.innerHTML = '<b>Não foi possível salvar o lançamento.</b>';",
    "  }",
    "",
    "  function salvar(overlay) {",
    "    var form = overlay.querySelector('#lancamento-form');",
    "    if (!form) return;",
    "    try { if (typeof window.toAntesDeSalvar === 'function') window.toAntesDeSalvar(); } catch(e){}",
    "    var btn = overlay.querySelector('#lancamento-btnSalvar');",
    "    if (btn) { btn.style.pointerEvents = 'none'; btn.style.opacity = '0.6'; }",
    "    var body = (window.$ && typeof window.$.param === 'function')",
    "      ? window.$(form).serialize()",
    "      : new URLSearchParams(new FormData(form)).toString();",
    "    fetch('/lancamento/salvarLancamentos', {",
    "      method: 'POST',",
    "      credentials: 'include',",
    "      headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },",
    "      body: body",
    "    })",
    "      .then(function(r){ return r.text().then(function(t){ return { ok: r.ok, text: t }; }); })",
    "      .then(function(res){",
    "        if (res.ok) { overlay.remove(); toast('Lançamento salvo com sucesso.'); }",
    "        else { mostrarErro(overlay, res.text); }",
    "      })",
    "      .catch(function(){ mostrarErro(overlay, 'Falha de conexão.'); })",
    "      .finally(function(){ if (btn && document.body.contains(btn)) { btn.style.pointerEvents=''; btn.style.opacity=''; } });",
    "  }",
    "",
    "  function aplicarContextoEtravarConta(body, d, conta) {",
    "    var form = body.querySelector('#lancamento-form');",
    "    if (!form) return;",
    "    var item = function (label, val) { return val ? '<span class=\"ext-lanc-ctx-item\"><b>' + label + '</b>' + val + '</span>' : ''; };",
    "    var ctx = document.createElement('div');",
    "    ctx.className = 'ext-lanc-context';",
    "    ctx.innerHTML = item('UH', d.numero) + item('Tipo', d.tipo) + item('Reserva', d.reserva) + item('Saída', d.saida) + item('Hóspede', d.hospede);",
    "    form.parentNode.insertBefore(ctx, form);",
    "    var cab = body.querySelector('#div-lancamento-comanda-cabecalho');",
    "    var row = cab && cab.querySelector('.row');",
    "    if (row) {",
    "      [].slice.call(row.children).forEach(function (ch) {",
    "        if (ch.querySelector && ch.querySelector('#lancamento-tipoLancamento')) ch.style.display = 'none';",
    "        if (ch.id === 'div-lancamento-hospedagem') ch.className = 'col-sm-12';",
    "      });",
    "    }",
    "    var inp = body.querySelector('#lancamento-hospedagem');",
    "    if (inp) { inp.readOnly = true; inp.style.pointerEvents = 'none'; inp.style.background = '#fff'; inp.style.cursor = 'default'; }",
    "    [].slice.call(body.querySelectorAll('.autocomplete[data-autocomplete-ref=\"lancamento-hospedagem\"]')).forEach(function (b) { b.style.display = 'none'; });",
    "    var idInput = body.querySelector('#lancamento-hospedagem_input');",
    "    if (idInput && String(idInput.value) !== String(conta)) {",
    "      var aviso = document.createElement('div');",
    "      aviso.className = 'ext-lanc-aviso';",
    "      aviso.textContent = 'Atenção: a conta do formulário (' + idInput.value + ') difere da UH selecionada (' + conta + ').';",
    "      form.parentNode.insertBefore(aviso, form);",
    "    }",
    "  }",
    "",
    "  function abrir(d) {",
    "    d = d || {};",
    "    var conta = d.conta, numero = d.numero;",
    "    if (!conta) { alert('Não foi possível identificar a conta de hospedagem desta UH.'); return; }",
    "    var overlay = document.createElement('div');",
    "    overlay.className = 'ext-lanc-overlay';",    "    overlay.innerHTML = '<div class=\"ext-lanc-panel\"><header class=\"ext-lanc-header\"><h3>Lançamento de Comandas — UH ' + numero + '</h3><button class=\"ext-lanc-close\" title=\"Fechar\">×</button></header><div class=\"ext-lanc-body\"><div class=\"ext-lanc-loading\">Carregando…</div></div></div>';",
    "    document.body.appendChild(overlay);",
    "    var fechar = function(){ overlay.remove(); };",
    "    overlay.querySelector('.ext-lanc-close').addEventListener('click', fechar);",
    "    overlay.addEventListener('click', function(e){ if (e.target === overlay) fechar(); });",
    "    var body = overlay.querySelector('.ext-lanc-body');",
    "    console.log('[CONF/main] overlay criado; a buscar /lancamento/hospedagem/' + conta);",
    "    fetch('/lancamento/hospedagem/' + conta, { credentials: 'include', headers: { 'X-Requested-With': 'XMLHttpRequest' } })",
    "      .then(function(r){ if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })",
    "      .then(function(html){",
    "        body.innerHTML = html;",
    "        var mId = html.match(/const\\s+hospedagemId\\s*=\\s*(\\d+)/);",
    "        var mInd = html.match(/const\\s+isIndividualizaLancamento\\s*=\\s*(true|false)/);",
    "        var hospedagemId = mId ? mId[1] : conta;",
    "        var individualiza = mInd ? mInd[1] === 'true' : false;",
    "        try { if (typeof window.toLoadComandas === 'function') window.toLoadComandas(hospedagemId, individualiza); } catch(e){ console.error('[Conferência] Falha ao inicializar lançamento:', e); }",
    "        aplicarContextoEtravarConta(body, d, conta);",
    "        var btnSalvar = body.querySelector('#lancamento-btnSalvar');",
    "        if (btnSalvar && window.$) { window.$(btnSalvar).off('click').on('click', function(e){ e.preventDefault(); e.stopPropagation(); salvar(overlay); }); }",
    "      })",
    "      .catch(function(err){ console.error('[CONF/main] fetch do lancamento falhou:', err); body.innerHTML = '<div class=\"ext-lanc-loading\" style=\"color:#CA0806\">Erro ao carregar o lançamento: ' + err.message + '</div>'; });",
    "  }",
    "",
    "  document.addEventListener('ext-lancar', function(e){",
    "    var d = extPayload(e);",
    "    console.log('[CONF/main] ext-lancar recebido: UH ' + d.numero + ' / conta ' + d.conta);",
    "    abrir(d);",
    "  });",
    "})();"
  ].join("\n");

  /* (o array acima é OBSOLETO e já não é usado nem injetado: a implementação
     canónica do modal de lançamento está em `main-world.js`.) */

  async function abrirModalLancamento(uhEl) {
    if (!extAtiva) return;
    const info = extrairInfoDaUH(uhEl);
    console.log("[CONF] abrirModalLancamento — UH", info.numero, "conta", info.conta, "reserva", info.reserva);
    if (!info.conta) {
      alert("Não foi possível identificar a conta de hospedagem desta UH.");
      return;
    }
    garantirCssLancamento();
    // Lista de UHs para a navegação/pesquisa dentro do modal de lançamento.
    // Só entram UHs com conta de hospedagem (as mesmas que conseguem abrir
    // o formulário nativo).
    const lista = listaUHsConferencia(uhEl)
      .filter(x => x.info.conta)
      .map(x => ({
        conta: x.info.conta,
        numero: x.info.numero,
        reserva: x.info.reserva,
        hospede: x.info.hospede,
        saida: x.info.saida,
        tipo: x.info.tipo
      }));
    let idx = lista.findIndex(x => String(x.numero) === String(info.numero));
    if (idx < 0) {
      idx = lista.findIndex(x => String(x.conta) === String(info.conta));
    }
    if (idx < 0) {
      lista.unshift({
        conta: info.conta,
        numero: info.numero,
        reserva: info.reserva,
        hospede: info.hospede,
        saida: info.saida,
        tipo: info.tipo
      });
      idx = 0;
    }
    // O modal em si roda no MAIN world (`main-world.js`, world "MAIN"):
    // precisa de toLoadComandas/jQuery/globals do Desbravador. O payload
    // vai em JSON (ver emitirParaMainWorld) — não passar objetos no
    // `detail`, que não são legíveis entre worlds.
    emitirParaMainWorld("ext-lancar", {
      conta: info.conta,
      numero: info.numero,
      reserva: info.reserva,
      hospede: info.hospede,
      saida: info.saida,
      tipo: info.tipo,
      lista,
      idx
    });
    // Confirmação do outro lado (o main world marca data-ext-ack-*)
    setTimeout(() => {
      const ack = document.documentElement.getAttribute("data-ext-ack-ext-lancar");
      console.log("[CONF] main world respondeu:", ack ? "OK" : "SEM RESPOSTA");
    }, 1500);
  }

  /* ------------------------------------------------------------
     Navegação entre UHs no Extrato de Conta Hospedagem
     (inspirado no userscript "Desbravador Helper", porém)
     - sem polling (hashchange + MutationObserver)
     - lista de UHs persistida em chrome.storage.local
     - UI nativa integrada ao cabeçalho da página
     ------------------------------------------------------------ */
  const UH_KEY = "desbravador_uhs_v1";
  let uhs = [];

  function estaNoExtrato() {
    return (window.location.hash || "").includes("extratoContaHospedagem");
  }
  function estaNoMapa() {
    return (window.location.hash || "").includes("/mapaUh/");
  }
  function estaNoLancamento() {
    return (window.location.hash || "").toLowerCase().startsWith("#/lancamento");
  }
  function contaAtualExtrato() {
    const m = (window.location.hash || "").match(/extratoContaHospedagem\/(\d+)/);
    return m ? m[1] : null;
  }
  function indexUHAtual() {
    const conta = contaAtualExtrato();
    if (!conta || !uhs.length) return -1;
    return uhs.findIndex(u => u.conta === conta);
  }

  function coletarUHs() {
    if (!(window.location.hash || "").includes("/mapaUh/")) return;
    const lista = [];
    document.querySelectorAll(".uh-main[id^='uh-main-']").forEach(uhEl => {
      const info = extrairInfoDaUH(uhEl);
      if (info.numero && info.conta) {
        lista.push({
          numero: info.numero,
          conta: info.conta,
          reserva: info.reserva,
          ocupada: estaOcupada(uhEl)
        });
      }
    });
    if (lista.length) {
      uhs = lista;
      try { chrome.storage.local.set({ [UH_KEY]: lista }); } catch (_) {}
      log("UHs coletadas:", lista.length);
    }
    injetarCheckboxesUH();
    atualizarNavUH();
    atualizarEstatisticasSidebar();
  }

  async function carregarUHsStorage() {
    try {
      const r = await new Promise(res => chrome.storage.local.get([UH_KEY], res));
      if (Array.isArray(r[UH_KEY]) && r[UH_KEY].length && !uhs.length) {
        uhs = r[UH_KEY];
      }
    } catch (_) {}
  }

  /* ------------------------------------------------------------
     Main world: navegação nativa via AjaxController.loadUrl.
     O código corre em `main-world.js` (world: "MAIN") e é acionado
     pelo evento `ext-nav` (JSON via emitirParaMainWorld).
     ------------------------------------------------------------ */
  function irParaConta(conta) {
    if (!conta) return;
    console.log("[CONF] ext-nav enviado para conta", conta);
    emitirParaMainWorld("ext-nav", { conta });
  }
  function uhProxima() {
    const i = indexUHAtual();
    if (i >= 0 && i < uhs.length - 1) irParaConta(uhs[i + 1].conta);
  }
  function uhAnterior() {
    const i = indexUHAtual();
    if (i > 0) irParaConta(uhs[i - 1].conta);
  }

  /* ------------------------------------------------------------
     UI nativa no cabeçalho (.div-titulo-conteudo)
     Barra única: [toggle da extensão] [navegação de UHs]
     ------------------------------------------------------------ */
  function garantirHeaderBar() {
    const header = document.querySelector(".div-titulo-conteudo");
    if (!header) return null;
    let bar = document.getElementById("ext-header-bar");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "ext-header-bar";
      bar.style.cssText = "position:absolute; right:calc(60% + 12px); top:50%;" +
        " transform:translateY(-50%); display:flex; align-items:center;" +
        " gap:8px; z-index:1031; line-height:normal;";
      header.appendChild(bar);
    }
    return bar;
  }

  /* ------------------------------------------------------------
     Toggle mestre da extensão (ativa/desativa toda a UI injetada)

     O "Modo conferência" começa SEMPRE DESATIVADO ao abrir a página —
     o utilizador ativa-o deliberadamente no Mapa de UHs. Por isso o
     estado NÃO é persistido em chrome.storage.
     ------------------------------------------------------------ */
  let extAtiva = false;
  let uiPrefs = { ...UI_PREFS_PADRAO };

  function atualizarBotaoToggle() {
    const btn = document.getElementById("ext-toggle");
    if (!btn) return;
    if (extAtiva) {
      btn.className = "btn btn-xs btn-white btn-info";
      btn.title = "Modo conferência ativo — clique para desativar";
      btn.innerHTML = '<i class="ace-icon fa fa-toggle-on"></i><span>Modo conferência</span>';
    } else {
      btn.className = "btn btn-xs btn-white";
      btn.title = "Modo conferência desativado — clique para ativar";
      btn.innerHTML = '<i class="ace-icon fa fa-toggle-off grey"></i><span class="grey">Modo conferência</span>';
    }
  }

  /* O toggle só é exibido/utilizável no Mapa de UHs e se a preferência
     "Modo conferência" estiver ligada no popup do ícone da extensão. */
  function atualizarVisibilidadeToggle() {
    const btn = document.getElementById("ext-toggle");
    if (!btn) return;
    const mostrar = estaNoMapa() && uiPrefs.mostrarModoConferencia;
    btn.style.display = mostrar ? "inline-flex" : "none";
    btn.disabled = !mostrar;
    atualizarBotaoScan();
  }

  function carregarUIPrefs() {
    return new Promise(res => {
      try {
        chrome.storage.local.get([UI_PREFS_KEY], r => {
          uiPrefs = { ...UI_PREFS_PADRAO, ...((r && r[UI_PREFS_KEY]) || {}) };
          res(uiPrefs);
        });
      } catch (_) { res(uiPrefs); }
    });
  }

  function aplicarUIPrefsConferencia() {
    atualizarVisibilidadeToggle();
    // Se a alavanca foi escondida com o modo ligado, desliga-o para não
    // deixar a conferência "presa" sem um controle visível. Se houver uma
    // janela de conferência aberta, fecha-a pelo caminho normal (que salva)
    // antes de remover a UI.
    if (!uiPrefs.mostrarModoConferencia && extAtiva) {
      const host = document.getElementById("ext-conferencia-host");
      const encerrar = () => {
        if (extAtiva) {
          extAtiva = false;
          atualizarBotaoToggle();
          atualizarBotaoScan();
          aplicarEstadoExtensao();
        }
      };
      if (!host) { encerrar(); return; }
      try { host.shadowRoot?.querySelector("button.close")?.click(); } catch (_) {}
      let tentativas = 0;
      const aguardarFechar = () => {
        if (document.getElementById("ext-conferencia-host") && tentativas++ < 20) {
          setTimeout(aguardarFechar, 100);
          return;
        }
        encerrar();
      };
      aguardarFechar();
    }
  }

  function configurarPreferenciasUI() {
    carregarUIPrefs().then(aplicarUIPrefsConferencia);
    try {
      chrome.storage.onChanged?.addListener?.((changes, area) => {
        if (area !== "local" || !changes[UI_PREFS_KEY]) return;
        uiPrefs = { ...UI_PREFS_PADRAO, ...(changes[UI_PREFS_KEY].newValue || {}) };
        aplicarUIPrefsConferencia();
      });
    } catch (_) {}
  }

  /* ------------------------------------------------------------
     Scan das conferências (ícone roxo ao lado do Modo conferência)

     Percorre as UHs ocupadas em ordem crescente e regista cada uma
     como se a janela de conferência tivesse sido aberta. É feito sem
     abrir o modal, para continuar em segundo plano mesmo que o
     utilizador mude de janela ou entre no extrato de uma conta.
     ------------------------------------------------------------ */
  let scanRodando = false;
  let scanIniciando = false;
  let scanProgresso = null;
  let scanEstadoCache = null;

  function carregarScanEstado() {
    return new Promise(res => {
      chrome.storage.local.get([SCAN_KEY], r => res(r[SCAN_KEY] || {}));
    });
  }
  function salvarScanEstado(dados) {
    return new Promise(res => {
      chrome.storage.local.set({ [SCAN_KEY]: dados }, res);
    });
  }
  function minutosRestantesScan(estado) {
    const ultimo = Number(estado && estado.lastScanAt) || 0;
    const restante = SCAN_COOLDOWN_MS - (Date.now() - ultimo);
    return restante > 0 ? Math.ceil(restante / 60000) : 0;
  }

  /* UHs ocupadas, sem duplicar números e em ordem crescente (101, 102, …). */
  function listarUHsScan() {
    const porNumero = new Map();
    document.querySelectorAll(".uh-main").forEach(el => {
      if (!estaOcupada(el)) return;
      const info = extrairInfoDaUH(el);
      if (!info.numero || !(info.conta || info.reserva)) return;
      if (!porNumero.has(info.numero)) porNumero.set(info.numero, { el, info });
    });
    return [...porNumero.values()].sort((a, b) => {
      const na = parseInt(a.info.numero, 10);
      const nb = parseInt(b.info.numero, 10);
      if (!isNaN(na) && !isNaN(nb) && na !== nb) return na - nb;
      return String(a.info.numero).localeCompare(String(b.info.numero), "pt-BR", { numeric: true });
    });
  }

  function atualizarBotaoScan() {
    const btn = document.getElementById("ext-scan-uhs");
    if (!btn) return;
    btn.style.display = (extAtiva && estaNoMapa() && uiPrefs.mostrarModoConferencia)
      ? "inline-flex" : "none";

    const ico = btn.querySelector("i");
    if (scanRodando) {
      btn.disabled = true;
      btn.classList.add("ext-scan-spin");
      btn.classList.remove("ext-scan-cooldown");
      if (ico) ico.className = "ace-icon fa fa-refresh";
      btn.title = scanProgresso
        ? "Mapeando conferências: UH " + scanProgresso.uh +
          " (" + scanProgresso.atual + "/" + scanProgresso.total + ")"
        : "Mapeando conferências…";
      btn.setAttribute("aria-label", scanProgresso
        ? "Scanear UH's — UH " + scanProgresso.uh +
          " (" + scanProgresso.atual + "/" + scanProgresso.total + ")"
        : "Scanear UH's");
      return;
    }

    btn.disabled = false;
    btn.classList.remove("ext-scan-spin");
    if (ico) ico.className = "ace-icon fa fa-refresh";
    const restante = minutosRestantesScan(scanEstadoCache);
    btn.classList.toggle("ext-scan-cooldown", restante > 0);
    if (restante > 0) {
      btn.title = "Scan recente. Disponível novamente em " + restante + " min.";
      btn.setAttribute("aria-label", "Scanear UH's — disponível em " + restante + " min");
    } else {
      btn.title = "Mapear as conferências de todas as UHs ocupadas (a cada 30 min)";
      btn.setAttribute("aria-label", "Scanear UH's");
    }
  }

  async function scanearUHs() {
    if (!extAtiva || scanRodando || scanIniciando) return;

    // Marca já na entrada, antes do primeiro await, para um duplo clique
    // não disparar dois scans em paralelo.
    scanIniciando = true;
    let estadoSalvo;
    try {
      estadoSalvo = await carregarScanEstado();
    } finally {
      scanIniciando = false;
    }
    scanEstadoCache = estadoSalvo;
    const restante = minutosRestantesScan(estadoSalvo);
    if (restante > 0) {
      toastExt("Scan já realizado recentemente. Aguarde " + restante + " min.");
      atualizarBotaoScan();
      return;
    }

    const lista = listarUHsScan();
    if (!lista.length) {
      toastExt("Nenhuma UH ocupada para scanear.");
      return;
    }

    scanRodando = true;
    scanProgresso = { atual: 0, total: lista.length, uh: "" };
    const inicio = Date.now();
    const emCurso = { lastScanAt: inicio, status: "running", total: lista.length };
    await salvarScanEstado(emCurso);
    scanEstadoCache = emCurso;
    atualizarBotaoScan();
    toastExt("Scan iniciado: " + lista.length + " UHs.");

    let ok = 0, falhas = 0, interrompido = false;
    try {
      for (let i = 0; i < lista.length; i++) {
        if (!extAtiva) { interrompido = true; break; }
        const item = lista[i];
        scanProgresso = { atual: i + 1, total: lista.length, uh: item.info.numero };
        atualizarBotaoScan();
        try {
          const dados = await buscarExtrato(item.info.conta || item.info.reserva, 20000);
          const r = await registrarConferenciaDaUh(item.el, item.info, dados);
          if (r.erroSalvar) throw r.erroSalvar;
          ok++;
        } catch (e) {
          falhas++;
          console.warn("[Conferência] scan falhou na UH " + item.info.numero + ":", e);
        }
        // Intervalo entre UHs para não enviar pedidos em rajada.
        if (i < lista.length - 1) await new Promise(r => setTimeout(r, 450));
      }
    } finally {
      scanRodando = false;
      scanProgresso = null;
      const fim = Date.now();
      const resumo = {
        lastScanAt: fim,
        finishedAt: fim,
        status: interrompido ? "interrompido" : "concluido",
        total: lista.length,
        ok, falhas
      };
      await salvarScanEstado(resumo);
      scanEstadoCache = resumo;
      atualizarBotaoScan();
    }

    if (interrompido) {
      toastExt("Scan interrompido: " + ok + "/" + lista.length + " UHs.");
    } else if (falhas) {
      toastExt("Scan concluído: " + ok + "/" + lista.length + " UHs (" + falhas + " falha(s)).");
    } else {
      toastExt("Scan concluído: " + ok + " UHs mapeadas.");
    }
  }

  /* ------------------------------------------------------------
     Recuperação do Desbravador

     - Limpa o cache HTTP do domínio e recarrega (sem apagar cookies nem
       conferências).
     - Watchdog: se o mapa ficar sem cards/ícones por tempo demais, desliga
       o Modo conferência para devolver o site ao funcionamento normal.
     ------------------------------------------------------------ */
  const WATCHDOG_INTERVALO_MS = 4000;
  const WATCHDOG_LIMITE_MS = 20000;
  let watchdogVazioDesde = 0;
  let watchdogDesativou = false;
  let limpandoCache = false;

  function enviarLimparCache() {
    return new Promise(resolve => {
      let terminado = false;
      const timer = setTimeout(() => {
        if (terminado) return;
        terminado = true;
        resolve({ ok: false, erro: "tempo esgotado" });
      }, 8000);

      try {
        chrome.runtime.sendMessage({ type: "central:limpar-cache" }, r => {
          if (terminado) return;
          terminado = true;
          clearTimeout(timer);
          if (chrome.runtime.lastError) {
            resolve({ ok: false, erro: chrome.runtime.lastError.message });
            return;
          }
          resolve(r || { ok: false, erro: "sem resposta" });
        });
      } catch (e) {
        terminado = true;
        clearTimeout(timer);
        resolve({ ok: false, erro: String(e) });
      }
    });
  }

  async function limparCacheERecarregar(confirmar) {
    if (limpandoCache) return;
    if (confirmar && !window.confirm(
      "Limpar o cache do Desbravador e recarregar a página?\n\n" +
      "As conferências já salvas são mantidas."
    )) return;

    limpandoCache = true;
    const btn = document.getElementById("ext-sb-cache");
    const original = btn ? btn.innerHTML : "";
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<i class="ace-icon fa fa-spinner fa-spin"></i> Limpando…';
    }
    toastExt("Limpando o cache do Desbravador…");

    const r = await enviarLimparCache();
    if (!r || !r.ok) {
      limpandoCache = false;
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = original;
      }
      toastExt("Não foi possível limpar o cache: " + ((r && r.erro) || "erro desconhecido"));
      return;
    }

    // Estado transitório da Central também pode confundir a navegação.
    try { sessionStorage.removeItem("extCentralImpressoesPendente"); } catch (_) {}
    toastExt("Cache limpo. A recarregar…");
    setTimeout(() => location.reload(), 700);
  }

  function verificarMapaNativo() {
    if (!extAtiva || !estaNoMapa() || watchdogDesativou) {
      watchdogVazioDesde = 0;
      return;
    }

    // Só avalia depois de o SPA ter desenhado a casca da página.
    const shell = document.querySelector(".div-titulo-conteudo") ||
                  document.getElementById("conteudo-ajax");
    if (!shell) {
      watchdogVazioDesde = 0;
      return;
    }

    const cards = document.querySelectorAll(".uh-main");
    const icones = document.querySelectorAll(".uh-main .uh-icon");
    if (cards.length > 0 && icones.length >= cards.length) {
      watchdogVazioDesde = 0;
      return;
    }

    if (!watchdogVazioDesde) watchdogVazioDesde = Date.now();
    if (Date.now() - watchdogVazioDesde < WATCHDOG_LIMITE_MS) return;

    const motivo = cards.length === 0
      ? "O mapa de UHs não carregou"
      : "Os ícones do mapa não carregaram";
    desativarPorFalhaMapa(motivo);
  }

  function desativarPorFalhaMapa(motivo) {
    if (watchdogDesativou) return;
    watchdogDesativou = true;
    watchdogVazioDesde = 0;
    extAtiva = false;

    try { atualizarBotaoToggle(); } catch (_) {}
    try { atualizarBotaoScan(); } catch (_) {}
    try { aplicarEstadoExtensao(); } catch (_) {}
    try { toastExt("Modo conferência desativado automaticamente."); } catch (_) {}
    mostrarAvisoFalhaMapa(motivo);
  }

  function mostrarAvisoFalhaMapa(motivo) {
    document.getElementById("ext-falha-mapa")?.remove();
    const box = document.createElement("div");
    box.id = "ext-falha-mapa";
    box.innerHTML =
      '<h4>Modo conferência desativado automaticamente</h4>' +
      '<p><b>' + motivo + '.</b> A extensão foi desligada para o Desbravador voltar ao normal.</p>' +
      '<p>Recarregue a página. Se o problema continuar, limpe o cache e recarregue. ' +
      'Se ainda persistir, feche e abra o navegador.</p>' +
      '<div class="ext-falha-acoes">' +
      '<button type="button" class="prim" data-cache>Limpar cache e recarregar</button>' +
      '<button type="button" class="sec" data-fechar>Fechar</button>' +
      '</div>';
    document.body.appendChild(box);
    box.querySelector("[data-cache]")
      .addEventListener("click", () => limparCacheERecarregar(false));
    box.querySelector("[data-fechar]")
      .addEventListener("click", () => box.remove());
  }

  function injetarToggleExtensao() {
    const bar = garantirHeaderBar();
    if (!bar) return;

    if (!document.getElementById("ext-toggle")) {
      const btn = document.createElement("button");
      btn.id = "ext-toggle";
      btn.type = "button";
      btn.style.cssText = "display:inline-flex; align-items:center; gap:5px; white-space:nowrap; order:2;";
      btn.addEventListener("click", alternarExtensao);
      bar.appendChild(btn);
    }

    if (!document.getElementById("ext-scan-uhs")) {
      const scan = document.createElement("button");
      scan.id = "ext-scan-uhs";
      scan.type = "button";
      scan.style.display = "none";
      scan.style.order = "3";
      scan.title = "Mapear as conferências de todas as UHs ocupadas (a cada 30 min)";
      scan.setAttribute("aria-label", "Scanear UH's");
      scan.innerHTML = '<i class="ace-icon fa fa-refresh"></i>';
      scan.addEventListener("click", scanearUHs);
      bar.appendChild(scan);
    }

    atualizarBotaoToggle();
    atualizarVisibilidadeToggle();
    atualizarBotaoScan();
  }

  /* ------------------------------------------------------------
     Pesquisa aprimorada no Lançamento de Comandas.
     Quando ligada, o autocomplete de conta Hospedagem mostra apenas
     contas de quartos reais ("UH/conta - titular"), escondendo contas
     antigas/sem UH ("conta - titular").
     ------------------------------------------------------------ */
  let pesquisaAprimoradaAtiva = false;

  function atualizarPesquisaAprimorada() {
    document.documentElement.setAttribute(
      "data-ext-pesquisa-aprimorada",
      pesquisaAprimoradaAtiva ? "1" : "0"
    );
    const btn = document.getElementById("ext-pesquisa-toggle");
    if (btn) {
      if (pesquisaAprimoradaAtiva) {
        btn.className = "btn btn-xs btn-white btn-info";
        btn.title = "Pesquisa aprimorada ativa — mostrando apenas contas com UH";
        btn.innerHTML = '<i class="ace-icon fa fa-toggle-on"></i><span>Pesquisa aprimorada</span>';
      } else {
        btn.className = "btn btn-xs btn-white";
        btn.title = "Pesquisa aprimorada desativada — clique para ativar";
        btn.innerHTML = '<i class="ace-icon fa fa-toggle-off grey"></i><span class="grey">Pesquisa aprimorada</span>';
      }
      btn.setAttribute("aria-pressed", pesquisaAprimoradaAtiva ? "true" : "false");
    }
    const hint = document.getElementById("ext-pesquisa-hint");
    if (hint) {
      hint.textContent = pesquisaAprimoradaAtiva
        ? "Ativa: contas de Hospedagem com UH (apto/conta - titular), ordenadas pelo número da UH; contas antigas sem UH ficam ocultas."
        : "Mostra apenas contas de Hospedagem com número de UH.";
    }
  }

  function alternarPesquisaAprimorada() {
    pesquisaAprimoradaAtiva = !pesquisaAprimoradaAtiva;
    atualizarPesquisaAprimorada();
    const inp = document.getElementById("lancamento-hospedagem");
    if (inp) {
      try {
        inp.dispatchEvent(new Event("input", { bubbles: true }));
      } catch (_) {}
    }
  }

  function injetarPesquisaAprimorada() {
    if (!estaNoLancamento()) {
      document.documentElement.setAttribute("data-ext-pesquisa-aprimorada", "0");
      const existente = document.getElementById("ext-pesquisa-bar");
      if (existente) existente.remove();
      return;
    }

    if (document.getElementById("ext-pesquisa-bar")) {
      atualizarPesquisaAprimorada();
      return;
    }

    const form = document.getElementById("lancamento-form");
    if (!form) return;

    const bar = document.createElement("div");
    bar.id = "ext-pesquisa-bar";
    bar.innerHTML = `
      <button type="button" id="ext-pesquisa-toggle"></button>
      <span id="ext-pesquisa-hint"></span>`;
    form.insertBefore(bar, form.firstChild);
    bar.querySelector("#ext-pesquisa-toggle")
      .addEventListener("click", alternarPesquisaAprimorada);
    atualizarPesquisaAprimorada();
  }

  /* ------------------------------------------------------------
     Barra lateral "Modo conferência" (somente no Mapa de UHs).
     Pode ser recolhida e reaberta por um botão discreto na borda.
     ------------------------------------------------------------ */
  let sidebarAberto = false;

  /* Data de check-out: valor padrão e navegação por dia */
  function isoLocal(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return y + "-" + m + "-" + dd;
  }
  function hojeISO() { return isoLocal(new Date()); }
  function dataPadraoISO() {
    const a = new Date();
    const h = a.getHours(), mi = a.getMinutes();
    // depois de 01 pm → amanhã; caso contrário (qualquer hora após 00 am) → hoje
    const depoisDe1pm = h > 13 || (h === 13 && mi > 0);
    const d = new Date(a.getFullYear(), a.getMonth(), a.getDate());
    if (depoisDe1pm) d.setDate(d.getDate() + 1);
    return isoLocal(d);
  }
  function atualizarBotoesData() {
    const inp = document.getElementById("ext-sb-data");
    const prev = document.querySelector("#ext-sidebar .ext-sb-date-prev");
    if (!inp || !prev) return;
    prev.disabled = !inp.value || inp.value <= (inp.min || hojeISO());
    prev.style.opacity = prev.disabled ? "0.45" : "";
  }

  /* Data em que o botão de previsão de check-outs vai atuar: a mesma do
     seletor "Data de check-out (saída)" acima. */
  function atualizarDataCheckout() {
    const hint = document.getElementById("ext-sb-checkout-data");
    if (!hint) return;
    const inp = document.getElementById("ext-sb-data");
    const iso = (inp && inp.value) || hojeISO();
    hint.textContent = "Data: " + (isoParaBR(iso) || iso);
  }

  async function imprimirPrevisaoCheckout() {
    const btn = document.getElementById("ext-sb-checkout");
    if (!btn || btn.disabled) return;

    const inp = document.getElementById("ext-sb-data");
    const iso = (inp && inp.value) || hojeISO();
    const dataBR = isoParaBR(iso) || iso;
    const original = btn.innerHTML;

    btn.disabled = true;
    btn.innerHTML = '<i class="ace-icon fa fa-spinner fa-spin"></i> Imprimindo…';
    try {
      // Sessão fresca no app local antes de pedir o relatório.
      await sincronizarSessao({ forcar: true });

      const r = await chrome.runtime.sendMessage({
        type: "central:api",
        path: "/api/relatorio/checkout",
        method: "POST",
        body: { data: iso }
      });
      if (!r || !r.ok) {
        throw new Error((r && r.erro) || "Central de Impressões não respondeu.");
      }
      const d = r.dados || {};
      if (d.ok === false) throw new Error(d.error || "Falha ao imprimir.");
      toastExt("Previsão de check-outs de " + dataBR + " impressa.");
    } catch (e) {
      toastExt("Erro ao imprimir check-outs: " + ((e && e.message) || e));
    } finally {
      btn.disabled = false;
      btn.innerHTML = original;
    }
  }

  /* ------------------------------------------------------------
     Filtro do mapa por data de check-out.
     Ligado pelo checkbox "Apenas check-outs (saída)": no Mapa de UHs
     ficam visíveis apenas as UHs cuja data de saída é a data escolhida.
     ------------------------------------------------------------ */
  function dataBRparaISO(br) {
    const m = String(br || "").match(/(\d{2})\/(\d{2})\/(\d{4})/);
    return m ? (m[3] + "-" + m[2] + "-" + m[1]) : "";
  }
  function isoParaBR(iso) {
    const m = String(iso || "").match(/(\d{4})-(\d{2})-(\d{2})/);
    return m ? (m[3] + "/" + m[2] + "/" + m[1]) : "";
  }
  /* Nas UHs que saem no proprio dia o Desbravador escreve "Saída hoje" em vez
     de uma data. Sem tratar isso o filtro escondia justamente essas UHs.
     O estado do card varia (OCUPADA_CHECKOUT, OCUPADA_CHECKIN_CHECKOUT, ...),
     por isso a decisao sai do texto da data e nao do nome do estado. */
  function saidaParaISO(txt) {
    const t = String(txt || "").replace(/^Saída\s*/i, "").trim();
    const iso = dataBRparaISO(t);
    if (iso) return iso;
    return /\bhoje\b/i.test(t) ? hojeISO() : "";
  }
  function filtroCheckoutLigado() {
    return extAtiva && estaNoMapa() &&
           !!document.getElementById("ext-sb-apenas-checkout")?.checked;
  }

  function aplicarFiltroCheckout() {
    const cards = [...document.querySelectorAll(".uh-main")];
    const ligado = filtroCheckoutLigado();
    const alvoISO = document.getElementById("ext-sb-data")?.value || "";
    const aviso = document.getElementById("ext-sb-filtro-aviso");
    // Universo do filtro: apenas UHs ocupadas. As livres (LIVRE /
    // LIVRE_CHECKIN) não têm saída para conferir e inflavam o total.
    const ocupadas = cards.filter(c => estaOcupada(c)).length;
    let visiveis = 0;

    cards.forEach(c => {
      if (!ligado) { c.classList.remove("ext-uh-oculta"); visiveis++; return; }
      const casa = !!alvoISO && saidaParaISO(extrairInfoDaUH(c).saida) === alvoISO;
      c.classList.toggle("ext-uh-oculta", !casa);
      if (casa) visiveis++;
    });

    // Depois da virada de caixa a data escolhida pode deixar de ter qualquer
    // UH e o filtro esconderia o mapa inteiro. O mapa nunca deve ficar vazio
    // por causa do nosso filtro: nesse caso desligamos o filtro.
    if (ligado && ocupadas > 0 && visiveis === 0) {
      const chk = document.getElementById("ext-sb-apenas-checkout");
      if (chk) chk.checked = false;
      cards.forEach(c => c.classList.remove("ext-uh-oculta"));
      if (aviso) {
        aviso.style.display = "block";
        aviso.innerHTML = "Nenhuma UH ocupada tem saída em <b>" +
                          (isoParaBR(alvoISO) || "—") +
                          "</b>. O filtro foi desligado para não esconder o mapa.";
      }
      toastExt("Filtro de check-out desligado: nenhuma UH com saída em " +
               (isoParaBR(alvoISO) || "—") + ".");
      return;
    }

    if (!aviso) return;
    if (!ligado) {
      aviso.style.display = "none";
      aviso.textContent = "";
      return;
    }
    aviso.style.display = "block";
    aviso.innerHTML = "Mostrando <b>" + visiveis + "</b> de " + ocupadas +
                      " UHs ocupadas com saída em <b>" + isoParaBR(alvoISO) + "</b>.";
  }

  function injetarSidebar() {
    if (document.getElementById("ext-sidebar")) return;

    const sb = document.createElement("aside");
    sb.id = "ext-sidebar";
    sb.innerHTML = `
      <div class="ext-sb-head">
        <span class="ext-sb-title"><i class="ace-icon fa fa-check-square-o"></i> Modo conferência</span>
        <button type="button" class="ext-sb-news-btn" id="ext-sb-news-btn"
                title="Novidades da versão" aria-label="Novidades da versão">!</button>
        <div class="ext-sb-news" id="ext-sb-news" hidden>
          <button type="button" class="ext-sb-news-close" id="ext-sb-news-close"
                  title="Fechar">×</button>
          <h4>Novidades <span class="ext-sb-news-ver" id="ext-sb-news-ver"></span></h4>
          <p class="ext-sb-news-sum">Ocupação na conferência, ver confirmação e check-ins em ordem crescente.</p>
          <details class="ext-sb-news-details">
            <summary>Ver todas as novidades</summary>
            <ul id="ext-sb-news-list"></ul>
            <div class="ext-sb-news-ex" id="ext-sb-news-ex"></div>
            <div class="ext-sb-news-shots">
              <figure>
                <img data-news-img="scan.png" alt="Scan de UHs" loading="lazy">
                <figcaption>Scan: ícone roxo ao lado do Modo conferência, a cada 30 min.</figcaption>
              </figure>
              <figure>
                <img data-news-img="cache.png" alt="Limpar cache do Desbravador" loading="lazy">
                <figcaption>Mapa com problemas? Limpe o cache e recarregue.</figcaption>
              </figure>
              <figure>
                <img data-news-img="nav.png" alt="Navegação lateral entre UHs" loading="lazy">
                <figcaption>Use as setas ‹ › ou as teclas ←/→.</figcaption>
              </figure>
              <figure>
                <img data-news-img="search.png" alt="Pesquisa por UH" loading="lazy">
                <figcaption>Pesquisa: digite a UH e pressione Enter.</figcaption>
              </figure>
            </div>
          </details>
        </div>
      </div>
      <button type="button" class="ext-sb-close" title="Recolher barra lateral" aria-label="Recolher barra lateral">
        <i class="ace-icon fa fa-chevron-right"></i>
      </button>
      <div class="ext-sb-stats">
        <div class="ext-sb-stat"><span>Selecionadas</span><span class="ext-sb-stat-val" id="ext-sb-stat-sel">0</span></div>
        <div class="ext-sb-stat"><span>Verificadas</span><span class="ext-sb-stat-val ok" id="ext-sb-stat-ver">0</span></div>
        <div class="ext-sb-stat"><span>Não verificadas</span><span class="ext-sb-stat-val pend" id="ext-sb-stat-naover">0</span></div>
      </div>
      <div class="ext-sb-body">
        <p class="ext-sb-desc">
          Confira e lance as comandas da UH direto do Mapa de UHs, sem sair da tela.
          Marque cada comanda conferida, acompanhe diárias e observações, e navegue
          entre as UHs pelo extrato.
        </p>
        <div class="ext-sb-field">
          <label class="ext-sb-switch">
            <input type="checkbox" id="ext-sb-apenas-checkout">
            <span class="ext-sb-switch-ui" aria-hidden="true"></span>
            <span>Apenas check-outs (saída)</span>
          </label>
          <label for="ext-sb-data">Data de check-out (saída)</label>
          <div class="ext-sb-date-row">
            <button type="button" class="btn btn-xs btn-white ext-sb-date-prev" title="Dia anterior">
              <i class="ace-icon fa fa-chevron-left"></i>
            </button>
            <input type="date" id="ext-sb-data" class="form-control input-sm">
            <button type="button" class="btn btn-xs btn-white ext-sb-date-next" title="Próximo dia">
              <i class="ace-icon fa fa-chevron-right"></i>
            </button>
          </div>
        </div>
        <div class="ext-sb-aviso" id="ext-sb-filtro-aviso" style="display:none;"></div>
        <div class="ext-sb-actions">
          <button type="button" id="ext-sb-acao-1" class="btn btn-sm btn-info" title="Resumo da conferência e impressão">
            <i class="ace-icon fa fa-print"></i> Imprimir extratos
          </button>
          <button type="button" id="ext-sb-acao-2" class="btn btn-sm btn-white" title="Desmarcar todas as UHs selecionadas">
            <i class="ace-icon fa fa-eraser"></i> Limpar seleção
          </button>
        </div>
        <div class="ext-sb-field ext-sb-checkout">
          <button type="button" id="ext-sb-checkout" class="btn btn-sm btn-white"
                  title="Imprimir a previsão de check-outs para a data selecionada acima">
            <i class="ace-icon fa fa-print"></i> Previsão de check-outs
          </button>
          <div class="ext-sb-hint" id="ext-sb-checkout-data">Data: —</div>
        </div>
        <div class="ext-sb-field ext-sb-cache">
          <button type="button" id="ext-sb-cache" class="btn btn-sm btn-white"
                  title="Limpar o cache do Desbravador e recarregar a página">
            <i class="ace-icon fa fa-refresh"></i> Limpar cache do Desbravador
          </button>
          <div class="ext-sb-hint">
            Use se o mapa ou o Desbravador ficarem estranhos. Se não resolver,
            feche e abra o navegador.
          </div>
        </div>
        <div class="ext-sb-pix">
          Se isso foi útil para você, considere me apoiar &lt;3<br>
          Programa feito por <b>Isaac</b><br>
          Chave Pix e contato para suporte: <b>(94) 99663-5669</b>
        </div>
      </div>`;
    document.body.appendChild(sb);

    const shy = document.createElement("button");
    shy.id = "ext-sidebar-toggle";
    shy.type = "button";
    shy.title = "Abrir Modo conferência";
    shy.innerHTML = '<i class="ace-icon fa fa-chevron-left"></i>';
    shy.addEventListener("click", () => { sidebarAberto = true; aplicarSidebar(); });
    document.body.appendChild(shy);

    sb.querySelector(".ext-sb-close").addEventListener("click", () => {
      sidebarAberto = false; aplicarSidebar();
    });

    window.addEventListener("resize", ajustarTopoDaBarra);

    // Campo de data: valor padrão + botões de um dia para frente/trás
    const dataInput = sb.querySelector("#ext-sb-data");
    const dataPrev = sb.querySelector(".ext-sb-date-prev");
    const dataNext = sb.querySelector(".ext-sb-date-next");
    if (dataInput && dataPrev && dataNext) {
      dataInput.min = hojeISO();
      dataInput.value = dataPadraoISO();
      const moverDia = (delta) => {
        dataInput.min = hojeISO();            // mantém o mínimo atualizado (virada do dia)
        const base = dataInput.value || dataInput.min;
        const d = new Date(base + "T00:00:00");
        if (isNaN(d.getTime())) return;
        d.setDate(d.getDate() + delta);
        const iso = isoLocal(d);
        if (iso < dataInput.min) return;      // nunca antes de hoje
        dataInput.value = iso;
        atualizarBotoesData();
        atualizarDataCheckout();
        aplicarFiltroCheckout();
      };
      dataPrev.addEventListener("click", () => moverDia(-1));
      dataNext.addEventListener("click", () => moverDia(1));
      dataInput.addEventListener("change", () => {
        if (dataInput.value && dataInput.value < hojeISO()) dataInput.value = hojeISO();
        atualizarBotoesData();
        atualizarDataCheckout();
        aplicarFiltroCheckout();
      });
      atualizarBotoesData();
      atualizarDataCheckout();
    }

    const chkFiltro = sb.querySelector("#ext-sb-apenas-checkout");
    if (chkFiltro) chkFiltro.addEventListener("change", aplicarFiltroCheckout);

    // Botões de ação da barra lateral
    sb.querySelector("#ext-sb-acao-1").addEventListener("click", abrirPopupInfo);
    sb.querySelector("#ext-sb-acao-2").addEventListener("click", limparSelecaoUH);
    const btnCheckout = sb.querySelector("#ext-sb-checkout");
    if (btnCheckout) btnCheckout.addEventListener("click", imprimirPrevisaoCheckout);
    const btnCache = sb.querySelector("#ext-sb-cache");
    if (btnCache) btnCache.addEventListener("click", () => limparCacheERecarregar(true));

    // Ícone "!" e painel de novidades da versão.
    const newsBtn = sb.querySelector("#ext-sb-news-btn");
    const newsBox = sb.querySelector("#ext-sb-news");
    if (newsBtn && newsBox) {
      sb.querySelector("#ext-sb-news-ver").textContent = "v" + versaoExtensao();
      const listaNews = sb.querySelector("#ext-sb-news-list");
      NOVIDADES.forEach((item) => {
        const li = document.createElement("li");
        li.textContent = item;
        listaNews.appendChild(li);
      });
      sb.querySelector("#ext-sb-news-ex").textContent = NOVIDADES_EXEMPLO;
      sb.querySelectorAll("[data-news-img]").forEach((img) => {
        const src = urlNovidade(img.dataset.newsImg);
        if (src) img.src = src;
      });

      const fecharNews = () => { newsBox.hidden = true; };
      newsBtn.addEventListener("click", () => {
        newsBox.hidden = !newsBox.hidden;
      });
      sb.querySelector("#ext-sb-news-close").addEventListener("click", fecharNews);

      // Popup: clique fora ou Esc fecham.
      document.addEventListener("click", (e) => {
        if (newsBox.hidden) return;
        if (newsBox.contains(e.target) || newsBtn.contains(e.target)) return;
        fecharNews();
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && !newsBox.hidden) fecharNews();
      });
    }

    aplicarFiltroCheckout();

    aplicarSidebar();
    atualizarEstatisticasSidebar();
  }

  /* O cabeçalho fixo da aplicação não tem altura constante (já medimos 72px
     numa tela e 104px noutra) e fica ACIMA da barra (z-index 1030 contra os
     1029 da barra). Fixar o valor no CSS fazia o título e o "×" antigo
     sumirem atrás dele. Aqui medimos o que pode tapar o topo da barra. */
  function ajustarTopoDaBarra() {
    const sb = document.getElementById("ext-sidebar");
    if (!sb) return;

    const larguraJanela = window.innerWidth;
    const alturaJanela = window.innerHeight;
    let fundo = 0;

    const visitar = (el, nivel) => {
      if (nivel > 4 || el.nodeType !== 1) return;
      if (el === sb || sb.contains(el)) return;   // a própria barra não conta
      const estilo = getComputedStyle(el);
      if (estilo.position === "fixed" || estilo.position === "sticky") {
        const r = el.getBoundingClientRect();
        const z = parseInt(estilo.zIndex, 10);
        const zEfetivo = isNaN(z) ? 0 : z;
        // tem de ser uma faixa no topo: larga, baixa e a pintar na mesma
        // camada da barra (ou acima). Isso exclui painéis de altura total.
        if (r.top <= 4 && r.height > 20 && r.height <= alturaJanela * 0.4 &&
            r.width >= larguraJanela * 0.5 && zEfetivo >= 1029) {
          fundo = Math.max(fundo, r.bottom);
        }
      }
      for (const filho of el.children) visitar(filho, nivel + 1);
    };

    for (const filho of document.body.children) visitar(filho, 1);
    if (fundo > 0) {
      // rede de segurança: nenhuma medição pode empurrar a barra para meio ecrã
      sb.style.paddingTop = Math.round(Math.min(fundo, alturaJanela * 0.5)) + "px";
    }
  }

  function aplicarSidebar() {
    const sb = document.getElementById("ext-sidebar");
    const shy = document.getElementById("ext-sidebar-toggle");
    if (!sb || !shy) return;
    if (!(extAtiva && estaNoMapa())) {
      sidebarAberto = false;   // fora do mapa (ou extensão desligada) a barra volta recolhida
      sb.classList.remove("aberto");
      shy.style.display = "none";
      return;
    }
    ajustarTopoDaBarra();
    if (sidebarAberto) {
      sb.classList.add("aberto");
      shy.style.display = "none";
      atualizarEstatisticasSidebar();
    } else {
      sb.classList.remove("aberto");
      shy.style.display = "flex";
    }
  }

  /* ------------------------------------------------------------
     Aviso flutuante (toast) da extensão
     ------------------------------------------------------------ */
  function toastExt(msg) {
    document.querySelectorAll(".ext-toast").forEach(e => e.remove());
    const t = document.createElement("div");
    t.className = "ext-toast";
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => {
      t.style.opacity = "0";
      setTimeout(() => t.remove(), 250);
    }, 2600);
  }

  /* ------------------------------------------------------------
     Botão 2 — limpa a seleção de UHs
     ------------------------------------------------------------ */
  function limparSelecaoUH() {
    if (!extAtiva) return;
    const tinha = uhsSelecionadas.size;
    uhsSelecionadas.clear();
    document.querySelectorAll(".ext-uh-chk").forEach(c => { c.checked = false; });
    document.querySelectorAll(".uh-main.ext-uh-sel").forEach(c => c.classList.remove("ext-uh-sel"));
    atualizarEstatisticasSidebar();
    if (tinha) toastExt(tinha + (tinha === 1 ? " UH desmarcada." : " UHs desmarcadas."));
  }

  /* ------------------------------------------------------------
     Botão 1 — popup de RESULTADO da conferência (Shadow DOM).
     Mostra: quantos quartos estão selecionados, quantos são
     correspondentes à data de check-out escolhida e quantos deles
     já estão conferidos. Botões: "Imprimir selecionados" / "Cancelar".
     A impressão em si ainda não está implementada: o resumo fica
     guardado em `ultimaImpressao` (ponto de extensão).
     ------------------------------------------------------------ */
  let ultimaImpressao = null;

  const INFO_CSS = `
    *{box-sizing:border-box;font-family:Roboto,"Open Sans",sans-serif}
    .backdrop{position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;
      align-items:center;justify-content:center;z-index:2147483647}
    .modal{background:#fff;border-radius:8px;width:min(430px,92vw);max-height:90vh;
      overflow:auto;box-shadow:0 10px 40px rgba(0,0,0,.3);font-size:13px;color:#393939}
    .header{display:flex;justify-content:space-between;align-items:center;
      padding:12px 16px;border-bottom:1px solid #e9ecef}
    .header h2{margin:0;font-size:15px;color:#0684c6}
    .close{border:0;background:transparent;font-size:22px;line-height:1;cursor:pointer;color:#868e96}
    .corpo{padding:14px 16px}
    .linhas{border:1px solid #e9ecef;border-radius:6px;overflow:hidden}
    .linha{display:flex;align-items:center;justify-content:space-between;gap:10px;
      padding:10px 12px;border-bottom:1px solid #f1f3f5}
    .linha:last-child{border-bottom:0}
    .linha .rot{font-size:12.5px;color:#495057}
    .linha .rot small{display:block;margin-top:1px;font-size:11px;color:#adb5bd}
    .linha .val{font-size:19px;font-weight:700;color:#0684c6;white-space:nowrap}
    .linha .val .de{font-size:12px;font-weight:400;color:#868e96}
    .linha.ok .val{color:#40C057}
    .linha.pend .val{color:#ef6c00}
    .status{margin-top:10px;padding:8px 10px;background:#eaf4fd;border:1px solid #cfe4f7;
      border-radius:4px;font-size:12px;color:#2b5c86}
    .status.pend{background:#fff8e1;border-color:#ffe9a8;color:#946200}
    .status[hidden]{display:none}
    .rodape{padding:12px 16px;display:flex;gap:8px;justify-content:flex-end;
      border-top:1px solid #e9ecef}
    .prim{padding:8px 14px;border-radius:5px;font-size:13px;cursor:pointer;
      background:#0684c6;color:#fff;border:1px solid #0684c6;font-weight:500}
    .prim:hover{background:#00679d}
    .sec{padding:8px 14px;border-radius:5px;font-size:13px;cursor:pointer;
      background:#f8f9fa;color:#495057;border:1px solid #ced4da;font-weight:500}
    .sec:hover{background:#e9ecef}
  `;

  /* ------------------------------------------------------------
     Números do resumo de conferência (usados pelo popup e pela
     impressão). O universo depende da check-box "Apenas check-outs":
     - marcada  -> UHs ocupadas com Saída = data escolhida
     - desmarcada -> TODAS as UHs ocupadas (totais)
     Nesse universo:
     - selecionados: as marcadas no mapa
     - conferidos: as com conferência salva (status "ok")
     ------------------------------------------------------------ */
  async function calcularResumoConferencia() {
    const cards = [...document.querySelectorAll(".uh-main")]
      .filter(c => (c.getAttribute("state") || "").toUpperCase().includes("OCUPADA"));

    const dataISO = document.getElementById("ext-sb-data")?.value || "";
    const dataBR  = isoParaBR(dataISO);
    const porData = filtroCheckoutLigado();   // só filtra pela data se a check-box estiver marcada

    const universo = [];
    cards.forEach(c => {
      const i = extrairInfoDaUH(c);
      if (!i.numero) return;
      if (porData && saidaParaISO(i.saida) !== dataISO) return;
      universo.push(i);
    });

    const selecionados = universo
      .filter(i => uhsSelecionadas.has(i.numero))
      .map(i => i.numero);

    let conferidos = [];
    try {
      const conf = await carregarConferencia();
      conferidos = universo
        .filter(i => {
          const c = conferenciaDaUh(conf, i);
          return c && c.status === "ok";
        })
        .map(i => i.numero);
    } catch (_) { /* sem storage: considera nada conferido */ }

    return {
      porData, dataISO, dataBR,
      total: universo.length,
      numeros: universo.map(i => i.numero),
      selecionados,
      conferidos
    };
  }

  /* ------------------------------------------------------------
     IMPRESSÃO DOS EXTRATOS DE CONTA
     Fluxo: busca o extrato das UHs selecionadas -> mantém apenas as
     que TÊM comandas -> monta um documento (1 página por UH) e manda
     para a impressão do navegador. Se não for possível imprimir
     directamente, envia os dados para o app.py local (porta 8001).
     ------------------------------------------------------------ */
  const APP_LOCAL_URL = "http://127.0.0.1:8001";

  /* ------------------------------------------------------------
     SESSÃO — envia os cookies do Desbravador para o app.py local
     (POST /api/session), para o servidor conseguir aceder ao PMS
     sem voltar a pedir login. Sincroniza ao abrir a página, a cada
     10 min, ao ativar a extensão e antes de imprimir pelo app.
     ------------------------------------------------------------ */
  const SESSAO_INTERVALO_MS = 10 * 60 * 1000;
  let _ultimaSincronizacao = 0;
  let _sincronizando = null;

  function sincronizarSessao(opts) {
    const forcar = !!(opts && opts.forcar);
    if (!forcar && Date.now() - _ultimaSincronizacao < SESSAO_INTERVALO_MS) {
      return Promise.resolve({ ok: true, ignorado: true });
    }
    if (_sincronizando) return _sincronizando;      // já a decorrer

    _sincronizando = chrome.runtime
      .sendMessage({ type: "sincronizar-sessao", appUrl: APP_LOCAL_URL })
      .then(r => {
        _ultimaSincronizacao = Date.now();
        if (r && r.ok) {
          console.log("[Conferência] Sessão enviada ao app local (" + r.cookies + " cookies).");
        } else {
          console.warn("[Conferência] Sessão não enviada ao app local:", (r && r.erro) || "sem resposta");
        }
        return r || { ok: false, erro: "sem resposta" };
      })
      .catch(err => {
        console.warn("[Conferência] Falha ao sincronizar sessão:", err);
        return { ok: false, erro: String((err && err.message) || err) };
      })
      .finally(() => { _sincronizando = null; });

    return _sincronizando;
  }

  /* ------------------------------------------------------------
     EXTRATO OFICIAL (PDF gerado pelo próprio Desbravador)
     O botão "Imprimir extrato" do sistema faz
     POST fechamentoConta/extratoConta?rel=true com
     { json: serialização do form #extrato-contas, _cid } e recebe o
     PDF do extrato de conta. Aqui reproduzimos esse pedido para cada
     UH selecionada (só as que TÊM comandas).
     ------------------------------------------------------------ */
  /* ------------------------------------------------------------
     Serialização do form #extrato-contas — SEM jQuery.

     O sistema usa o plugin jquery.serializeJSON; aqui reimplementamos
     o MESMO algoritmo (serializeArray + splitInputNameIntoKeysArray +
     deepSet) em JS puro, para funcionar igual dentro do content script
     (isolated world), onde o jQuery da página não está acessível.
     Validado contra o plugin: saída idêntica.
     ------------------------------------------------------------ */
  function serializeArrayForm(form) {
    const out = [];
    const naoEnviados = { submit: 1, button: 1, image: 1, reset: 1, file: 1 };

    form.querySelectorAll("input, select, textarea").forEach(el => {
      const nome = el.getAttribute("name");
      if (!nome || el.disabled) return;

      const tag = el.tagName.toLowerCase();
      const tipo = (el.getAttribute("type") || "").toLowerCase();
      if (tag === "input" && naoEnviados[tipo]) return;
      if (tag === "input" && (tipo === "checkbox" || tipo === "radio") && !el.checked) return;

      if (tag === "select") {
        [...el.options].forEach(op => {
          if (op.selected && !op.disabled) out.push({ name: nome, value: op.value });
        });
        return;
      }

      let valor = el.value;
      if (typeof valor !== "string") valor = String(valor == null ? "" : valor);
      if (tag === "input" && (tipo === "checkbox" || tipo === "radio") && !el.hasAttribute("value")) {
        valor = "on";
      }
      out.push({ name: nome, value: valor });
    });

    return out;
  }

  /* "a[b][]" -> ["a","b",""]  (igual ao splitInputNameIntoKeysArray) */
  function splitNomeEmChaves(nome) {
    const partes = String(nome).split("[").map(k => k.replace(/\]/g, ""));
    if (partes[0] === "") partes.shift();
    return partes;
  }

  /* Igual ao deepSet do plugin: cria objetos/arrays e agrupa os campos
     do mesmo item quando o nome repete []. */
  function deepSet(obj, chaves, valor) {
    const isObj = v => v === Object(v);
    const isUnd = v => v === undefined;

    const primeira = chaves[0];
    if (chaves.length === 1) {
      if (primeira === "") obj.push(valor);
      else obj[primeira] = valor;
      return;
    }

    const proxima = chaves[1];
    let chave = primeira;
    if (chave === "") {
      const idx = obj.length - 1;
      const ultimo = obj[idx];
      chave = (isObj(ultimo) && (isUnd(ultimo[proxima]) || chaves.length > 2)) ? idx : idx + 1;
    }

    if (proxima === "") {
      if (!(!isUnd(obj[chave]) && Array.isArray(obj[chave]))) obj[chave] = [];
    } else {
      if (!(!isUnd(obj[chave]) && isObj(obj[chave]))) obj[chave] = {};
    }

    deepSet(obj[chave], chaves.slice(1), valor);
  }

  function serializeJSONPuro(form) {
    const obj = {};
    serializeArrayForm(form).forEach(({ name, value }) => {
      const m = name.match(/(.*):([^:]+)$/);     // tipos ":number" (extractTypeAndNameWithNoType)
      deepSet(obj, splitNomeEmChaves(m ? m[1] : name), value);
    });
    return obj;
  }

  /* ------------------------------------------------------------
     Prepara o payload do extrato oficial + regra da CONTA EXTRA
     ------------------------------------------------------------ */
  function serializarExtrato(html) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const form = doc.querySelector("#extrato-contas");
    if (!form) throw new Error("Form #extrato-contas não encontrado no extrato.");

    // o sistema remove o name dos radios dos resumos antes de serializar
    form.querySelectorAll(".ext-conta-radio").forEach(r => r.removeAttribute("name"));

    const json = serializeJSONPuro(form);

    // extras que o app acrescenta depois de serializar
    json.retencaoImpostos = [];
    json.resumoImpostosIva = [];
    json.multiMoedaExtrato = [];
    const perc = doc.querySelector("#extratoconta-base-calculo-percepcion-input");
    json.valorBaseCalculoPercepcion = perc ? (perc.value || "") : "";

    const resumos = Array.isArray(json.resumosExtrato) ? json.resumosExtrato : [];
    let idxSel = 0;
    for (let i = 0; i < resumos.length; i++) {
      if (String(resumos[i].checked) === "true") { idxSel = i; break; }
    }
    const descDiaria = doc.querySelector("#ext-desconto-diaria-" + idxSel);
    json.descontoNasDiarias = descDiaria ? String(descDiaria.value).toLowerCase() === "true" : false;

    // descrição de cada lançamento (para separar comandas de diárias)
    const descPorId = {};
    doc.querySelectorAll(".extrato-div-comandas[id^='div-lancamento-']").forEach(el => {
      const id = el.dataset.idlancamento || String(el.id || "").replace(/^div-lancamento-/, "");
      descPorId[id] = (el.querySelector(".label-item")?.textContent || "").toUpperCase()
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    });

    // CONTA EXTRA = lançamentos com faturado=false.
    // Só interessa imprimir quando existem COMANDAS (diárias não contam).
    let extraComandas = 0, extraDiarias = 0;
    (json.lancamentosDto || []).forEach(l => {
      const lanc = (l || {}).lancamento || {};
      if (String(lanc.faturado) !== "false") return;
      const d = descPorId[String(lanc.id || "")] || "";
      if (d.includes("DIARIA") || d.includes("HOSPEDAGEM")) extraDiarias++;
      else extraComandas++;
    });

    // o PDF mostra o resumo SELECIONADO: escolhe sempre a CONTA EXTRA
    resumos.forEach(r => { r.checked = (String(r.faturado) === "false") ? "true" : "false"; });

    const cid = doc.querySelector("#extrato-contas-cid");
    return {
      json,
      cid: cid ? (cid.value || "") : "",
      extra: { comandas: extraComandas, diarias: extraDiarias, itens: extraComandas + extraDiarias }
    };
  }

  function uuidExt() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => {
      const r = Math.random() * 16 | 0;
      return (c === "x" ? r : (r & 0x3 | 0x8)).toString(16);
    });
  }

  /* Busca o HTML do extrato de conta (mesma chamada que o SPA faz) */
  async function buscarHtmlExtrato(contaId) {
    const r = await fetch(`${URL_EXTRATO}/${contaId}`, {
      credentials: "include",
      headers: {
        "Accept": "text/html,application/xhtml+xml,*/*;q=0.8",
        "X-Requested-With": "XMLHttpRequest"
      }
    });
    if (!r.ok) throw new Error(`Falha ao buscar extrato (HTTP ${r.status}).`);
    return r.text();
  }

  /* Pede ao Desbravador o PDF oficial do extrato dessa UH.
     Devolve null quando a CONTA EXTRA não tem comandas (só diárias),
     porque nesse caso não se deve imprimir nada. */
  async function gerarPdfExtrato(info) {
    const html = await buscarHtmlExtrato(info.conta || info.reserva);
    const { json, cid, extra } = serializarExtrato(html);

    if (!extra || !extra.comandas) return null;   // só diárias -> não imprime

    const body = new URLSearchParams();
    body.append("json", encodeURIComponent(JSON.stringify(json)));
    body.append("_cid", cid || uuidExt());

    const r = await fetch("/fechamentoConta/extratoConta?rel=true", {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-Requested-With": "XMLHttpRequest"
      },
      body: body.toString()
    });
    if (!r.ok) throw new Error("Extrato não gerado (HTTP " + r.status + ").");

    const blob = await r.blob();
    if (!blob.size) throw new Error("O extrato veio vazio.");
    return { blob, comandas: extra.comandas, diarias: extra.diarias };
  }

  /* Gera o PDF oficial do extrato de cada UH indicada que TENHA comandas */
  async function coletarPdfsDasUHs(numeros, aoProgresso) {
    const cards = document.querySelectorAll(".uh-main");
    const porNumero = {};
    cards.forEach(c => {
      const i = extrairInfoDaUH(c);
      if (i.numero) porNumero[i.numero] = i;
    });

    // A impressora empilha de baixo para cima: imprimir do maior para o
    // menor deixa o menor no topo, pelo que a pilha final fica crescente.
    const chaveUh = (n) => {
      const m = String(n || "").match(/\d+/);
      return m ? parseInt(m[0], 10) : Number.MAX_SAFE_INTEGER;
    };
    const ordenadas = [...numeros].sort((a, b) => chaveUh(b) - chaveUh(a));

    const pdfs = [];
    const problemas = [];
    let n = 0;
    for (const numero of ordenadas) {
      const info = porNumero[numero];
      if (!info) { problemas.push("UH " + numero + ": não encontrada no mapa"); continue; }
      n++;
      if (aoProgresso) aoProgresso(n, ordenadas.length, numero);
      try {
        const r = await gerarPdfExtrato(info);
        if (r) {
          pdfs.push({
            numero: info.numero, tipo: info.tipo, hospede: info.hospede,
            blob: r.blob, comandas: r.comandas
          });
        } else {
          problemas.push("UH " + numero + ": conta Extra sem comandas");
        }
      } catch (err) {
        console.warn("[Conferência] Extrato da UH " + numero + " falhou:", err);
        problemas.push("UH " + numero + ": " + ((err && err.message) || err));
      }
    }
    pdfs.problemas = problemas;
    return pdfs;
  }

  /* Impressão pelo navegador: abre o PDF e chama print().
     O visualizador de PDF do Chrome é um frame de outra origem — se o
     print() falhar, abre o PDF numa aba para o utilizador imprimir. */
  function imprimirPdfNoNavegador(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const ifr = document.createElement("iframe");
      ifr.setAttribute("aria-hidden", "true");
      ifr.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;opacity:0";

      ifr.onload = () => setTimeout(() => {
        try {
          ifr.contentWindow.focus();
          ifr.contentWindow.print();          // bloqueia até o diálogo fechar
          setTimeout(() => { ifr.remove(); URL.revokeObjectURL(url); }, 2000);
          resolve("navegador");
        } catch (err) {
          console.warn("[Conferência] print() no visualizador de PDF falhou, abrindo numa aba:", err);
          const aba = window.open(url, "_blank");
          setTimeout(() => ifr.remove(), 500);
          if (aba) resolve("navegador"); else { URL.revokeObjectURL(url); reject(err); }
        }
      }, 700);

      ifr.onerror = () => { ifr.remove(); URL.revokeObjectURL(url); reject(new Error("Não foi possível abrir o PDF do extrato.")); };
      ifr.src = url;
      document.body.appendChild(ifr);
    });
  }

  function blobParaBase64(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result).split(",")[1] || "");
      fr.onerror = () => reject(new Error("Falha ao ler o PDF gerado."));
      fr.readAsDataURL(blob);
    });
  }

  /* Vários extratos: o app.py junta os PDFs num só documento e imprime */
  async function enviarPdfsParaApp(pdfs) {
    await sincronizarSessao({ forcar: true });   // sessão fresca no app local

    const lista = [];
    for (const p of pdfs) lista.push({ numero: p.numero, base64: await blobParaBase64(p.blob) });

    const r = await chrome.runtime.sendMessage({
      type: "imprimir-pdfs",
      appUrl: APP_LOCAL_URL,
      payload: { origem: "crm-conferencia", emitido_em: new Date().toISOString(), pdfs: lista }
    });
    if (!r || !r.ok) throw new Error((r && r.erro) || "App local não respondeu.");
    return "app";
  }

  /* Orquestra a impressão: preferimos o app local — imprime em silêncio e,
     com vários extratos, junta tudo num único trabalho (o navegador abre um
     diálogo por PDF e não consegue juntar documentos).
     Se o app local não responder, cai para a impressão no navegador. */
  async function imprimirExtratos(pdfs, aoStatus) {
    if (!pdfs.length) throw new Error("Nenhum extrato para imprimir.");

    try {
      if (aoStatus) {
        aoStatus(pdfs.length > 1
          ? "Unindo " + pdfs.length + " extratos no app local…"
          : "Enviando para o app local…");
      }
      return await enviarPdfsParaApp(pdfs);
    } catch (err) {
      console.warn("[Conferência] App local indisponível, imprimindo pelo navegador:", err);
      if (aoStatus) aoStatus("Imprimindo pelo navegador…");
      for (const p of pdfs) await imprimirPdfNoNavegador(p.blob);
      return "navegador";
    }
  }

  function abrirPopupInfo() {
    if (!extAtiva) return;
    if (document.getElementById("ext-info-host")) return;   // já aberto

    const dataISO = document.getElementById("ext-sb-data")?.value || "";
    const dataBR  = isoParaBR(dataISO) || "—";
    const porData = filtroCheckoutLigado();
    const rotulo1 = porData ? "Check-outs na data" : "Quartos ocupados";
    const sub1    = porData ? dataBR : "todos os quartos ocupados";

    const host = document.createElement("div");
    host.id = "ext-info-host";
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: "open" });

    shadow.innerHTML = `
      <style>${INFO_CSS}</style>
      <div class="backdrop">
        <div class="modal">
          <header class="header">
            <h2>Resumo da conferência</h2>
            <button class="close" title="Fechar">×</button>
          </header>
          <div class="corpo">
            <div class="linhas">
              <div class="linha">
                <span class="rot"><span id="ext-info-rot1">${rotulo1}</span><small id="ext-info-data-br">${sub1}</small></span>
                <span class="val" id="ext-info-total">…</span>
              </div>
              <div class="linha" id="ext-info-l-sel">
                <span class="rot">Selecionados</span>
                <span class="val" id="ext-info-sel">…</span>
              </div>
              <div class="linha" id="ext-info-l-naoconf">
                <span class="rot">Não conferidos</span>
                <span class="val" id="ext-info-naoconf">…</span>
              </div>
            </div>
            <div class="status" id="ext-info-status" hidden></div>
          </div>
          <footer class="rodape">
            <button class="sec" id="ext-info-cancelar">Cancelar</button>
            <button class="prim" id="ext-info-confirmar">Imprimir selecionados</button>
          </footer>
        </div>
      </div>`;

    const fechar = () => host.remove();
    let resumo = null;

    shadow.querySelector(".close").addEventListener("click", fechar);
    shadow.getElementById("ext-info-cancelar").addEventListener("click", fechar);
    shadow.querySelector(".backdrop").addEventListener("click", e => {
      if (e.target.classList.contains("backdrop")) fechar();
    });
    shadow.addEventListener("keydown", e => {
      if (e.key === "Escape") { e.stopPropagation(); fechar(); }
    });

    // ----- Preenche os números -----
    calcularResumoConferencia().then(r => {
      resumo = r;
      const q = id => shadow.getElementById(id);
      const nSel  = r.selecionados.length;
      const nNao  = Math.max(0, r.total - r.conferidos.length);

      q("ext-info-rot1").textContent = r.porData ? "Check-outs na data" : "Quartos ocupados";
      q("ext-info-data-br").textContent = r.porData ? (r.dataBR || "—") : "todos os quartos ocupados";
      q("ext-info-total").textContent = r.total;
      q("ext-info-sel").innerHTML   = nSel + ' <span class="de">de ' + r.total + '</span>';
      q("ext-info-naoconf").innerHTML = nNao + ' <span class="de">de ' + r.total + '</span>';

      // cores só fazem sentido quando há quartos no universo
      if (r.total) {
        q("ext-info-l-sel").classList.add(nSel === r.total ? "ok" : "pend");
        // "não conferidos" fica verde quando não sobra nenhum
        q("ext-info-l-naoconf").classList.add(nNao === 0 ? "ok" : "pend");
      }
    }).catch(() => {
      shadow.getElementById("ext-info-sel").textContent     = String(uhsSelecionadas.size);
      shadow.getElementById("ext-info-naoconf").textContent = "?";
    });

    // ----- Imprimir selecionados -----
    shadow.getElementById("ext-info-confirmar").addEventListener("click", async () => {
      const btnConf = shadow.getElementById("ext-info-confirmar");
      const status  = shadow.getElementById("ext-info-status");
      if (btnConf.disabled) return;

      if (!resumo) resumo = await calcularResumoConferencia().catch(() => null);
      if (!resumo) { toastExt("Não foi possível ler o resumo da conferência."); return; }
      if (!resumo.total) {
        toastExt(resumo.porData ? "Nenhum check-out na data selecionada." : "Nenhum quarto ocupado no mapa.");
        return;
      }
      if (!resumo.selecionados.length) { toastExt("Nenhum quarto selecionado."); return; }

      btnConf.disabled = true;
      status.hidden = false;
      status.className = "status";

      try {
        // 1) gera o PDF OFICIAL do extrato (só UHs que têm comandas)
        status.textContent = "Gerando extratos… 0/" + resumo.selecionados.length;
        const pdfs = await coletarPdfsDasUHs(resumo.selecionados, (i, t, numero) => {
          status.textContent = "Gerando extratos… " + i + "/" + t + " (UH " + numero + ")";
        });

        if (!pdfs.length) {
          status.className = "status pend";
          status.textContent = "Sem comandas na conta Extra dos quartos selecionados." +
            (pdfs.problemas && pdfs.problemas.length ? " (" + pdfs.problemas.join(" · ") + ")" : "");
          btnConf.disabled = false;
          return;
        }

        // 2) imprime (1 extrato: navegador; vários: app.py junta e imprime)
        status.textContent = "Enviando " + pdfs.length + " extrato(s) para impressão…";
        const via = await imprimirExtratos(pdfs, msg => { status.textContent = msg; });

        ultimaImpressao = {
          quando: new Date().toISOString(),
          filtradoPorData: resumo.porData,
          data: resumo.dataISO,
          dataBR: resumo.dataBR,
          totalUniverso: resumo.total,
          universo: resumo.numeros.slice(),
          selecionados: resumo.selecionados.slice(),
          conferidos: resumo.conferidos.slice(),
          naoConferidos: resumo.numeros.filter(n => !resumo.conferidos.includes(n)),
          impressos: pdfs.map(p => p.numero),
          ignoradosSemComanda: resumo.selecionados.filter(n => !pdfs.some(p => p.numero === n)),
          via
        };
        console.log("[Conferência] Impressão confirmada:", ultimaImpressao);
        fechar();
        toastExt("Impressão de " + pdfs.length + " extrato(s) via " +
                 (via === "app" ? "app local" : "navegador") + ".");
      } catch (err) {
        status.className = "status pend";
        status.textContent = "Falha na impressão: " + ((err && err.message) || err);
        btnConf.disabled = false;
      }
    });
  }

  /* ------------------------------------------------------------
     Seleção de UHs (checkbox nos cards) + estatísticas na barra
     ------------------------------------------------------------ */
  const uhsSelecionadas = new Set();

  async function atualizarEstatisticasSidebar() {
    const elSel = document.getElementById("ext-sb-stat-sel");
    const elVer = document.getElementById("ext-sb-stat-ver");
    const elNao = document.getElementById("ext-sb-stat-naover");
    if (!elSel || !elVer || !elNao) return;

    // Universo = UHs OCUPADAS (mesmo denominador para as 3 estatísticas)
    const cards = [...document.querySelectorAll(".uh-main")]
      .filter(c => (c.getAttribute("state") || "").toUpperCase().includes("OCUPADA"));
    const infos = cards.length
      ? cards.map(c => extrairInfoDaUH(c))
      : uhs.map(u => ({ numero: u.numero, reserva: u.reserva || "", conta: u.conta || "" }));
    const numeros = infos.map(i => i.numero);
    const total = numeros.length;

    const setOcupadas = new Set(numeros);
    let selecionadas = 0;
    uhsSelecionadas.forEach(n => { if (setOcupadas.has(n)) selecionadas++; });

    let ver = 0;
    try {
      const conf = await carregarConferencia();
      infos.forEach(i => {
        const st = conferenciaDaUh(conf, i);
        if (st && st.status === "ok") ver++;
      });
    } catch (_) {}

    elSel.textContent = selecionadas + "/" + total;
    elVer.textContent = ver + "/" + total;
    elNao.textContent = Math.max(0, total - ver) + "/" + total;

    // Botão "Limpar seleção" só fica ativo quando há algo selecionado
    const btnLimpar = document.getElementById("ext-sb-acao-2");
    if (btnLimpar) {
      btnLimpar.disabled = selecionadas === 0;
      btnLimpar.style.opacity = btnLimpar.disabled ? "0.5" : "";
      btnLimpar.style.cursor = btnLimpar.disabled ? "not-allowed" : "";
    }
  }

  function criarCheckboxUH(uhEl) {
    if (uhEl.querySelector(".ext-uh-check")) return;
    if (!estaOcupada(uhEl)) return;   // só UHs ocupadas podem ser conferidas
    const host = uhEl.querySelector(".uh-icon") || uhEl.querySelector(".conteudo-draggeable");
    if (!host) return;
    const numero = extrairInfoDaUH(uhEl).numero;
    if (!numero) return;
    if (getComputedStyle(host).position === "static") host.style.position = "relative";

    const label = document.createElement("label");
    label.className = "ext-uh-check";
    label.title = "Selecionar UH " + numero;
    label.draggable = false;
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.className = "ext-uh-chk";
    chk.dataset.uhNumero = numero;
    chk.checked = uhsSelecionadas.has(numero);
    label.appendChild(chk);
    ["mousedown", "mouseup", "click", "dblclick"].forEach(ev =>
      label.addEventListener(ev, e => e.stopPropagation()));
    host.appendChild(label);
    uhEl.classList.toggle("ext-uh-sel", chk.checked);
  }

  function injetarCheckboxesUH() {
    if (!extAtiva || !estaNoMapa()) return;
    document.querySelectorAll(".uh-main").forEach(uhEl => {
      if (estaOcupada(uhEl)) {
        criarCheckboxUH(uhEl);
      } else {
        // UH deixou de estar ocupada → remove o checkbox e a seleção
        const cb = uhEl.querySelector(".ext-uh-check");
        if (cb) {
          const numero = extrairInfoDaUH(uhEl).numero;
          if (numero) uhsSelecionadas.delete(numero);
          cb.remove();
          uhEl.classList.remove("ext-uh-sel");
          atualizarEstatisticasSidebar();
        }
      }
    });
    // O mapa pode ter sido redesenhado: reaplica o filtro de check-out
    // e recalcula as estatísticas da barra lateral.
    aplicarFiltroCheckout();
    atualizarEstatisticasSidebar();
  }

  function removerCheckboxesUH() {
    document.querySelectorAll(".ext-uh-check").forEach(e => e.remove());
    document.querySelectorAll(".uh-main.ext-uh-sel").forEach(e => e.classList.remove("ext-uh-sel"));
  }

  function configurarSelecaoUH() {
    document.addEventListener("change", (e) => {
      const chk = e.target;
      if (!chk || !chk.classList || !chk.classList.contains("ext-uh-chk")) return;
      const numero = chk.dataset.uhNumero;
      if (chk.checked) uhsSelecionadas.add(numero); else uhsSelecionadas.delete(numero);
      const card = chk.closest(".uh-main");
      if (card) card.classList.toggle("ext-uh-sel", chk.checked);
      atualizarEstatisticasSidebar();
    });
  }

  function alternarExtensao() {
    extAtiva = !extAtiva;
    if (extAtiva) {
      // Reativação manual: o watchdog pode voltar a avaliar o mapa.
      watchdogDesativou = false;
      watchdogVazioDesde = 0;
      document.getElementById("ext-falha-mapa")?.remove();
    }
    atualizarBotaoToggle();
    atualizarBotaoScan();
    aplicarEstadoExtensao();
    if (extAtiva) sincronizarSessao({ forcar: true });   // sessão fresca no app local
  }

  function aplicarEstadoExtensao() {
    if (!extAtiva) {
      // remove TODA a UI injetada pela extensão
      document.querySelectorAll(".ext-conferir-wrap, .ext-lancar-wrap, .ext-sep").forEach(e => e.remove());
      document.querySelectorAll(".ext-card-badge").forEach(e => e.remove());
      document.getElementById("ext-conferencia-host")?.remove();
      document.getElementById("ext-info-host")?.remove();
      document.querySelectorAll(".ext-lanc-overlay").forEach(e => e.remove());
      removerCheckboxesUH();
      // extensão desligada: filtro de check-out sai junto
      const chkFiltroOff = document.getElementById("ext-sb-apenas-checkout");
      if (chkFiltroOff) chkFiltroOff.checked = false;
      aplicarFiltroCheckout();
    } else {
      // reinjeta botões nos popovers já abertos
      document.querySelectorAll(".uh-main").forEach(uhEl => {
        if (uhEl.querySelector(".mapauh-main-popover") && estaOcupada(uhEl)) injetarBotoes(uhEl);
      });
      injetarCheckboxesUH();
    }
    atualizarNavUH();
  }

  function injetarNavUH() {
    const bar = garantirHeaderBar();
    if (!bar || document.getElementById("ext-nav-uh")) return;

    const li = document.createElement("div");
    li.id = "ext-nav-uh";
    li.style.cssText = "display:none; align-items:center; gap:8px; order:1;";
    li.innerHTML = `
      <div style="display:flex; align-items:center; gap:8px; height:40px;">
        <div class="btn-group">
          <button type="button" class="btn btn-xs btn-white btn-info ext-nav-prev" title="UH anterior (←)">
            <i class="ace-icon fa fa-chevron-left"></i>
          </button>
          <button type="button" class="btn btn-xs btn-white ext-nav-label"
                  style="cursor:default; min-width:62px;" title="UH atual">UH —</button>
          <button type="button" class="btn btn-xs btn-white btn-info ext-nav-next" title="Próxima UH (→)">
            <i class="ace-icon fa fa-chevron-right"></i>
          </button>
        </div>
        <div style="position:relative;">
          <input type="text" class="form-control input-sm ext-nav-input" placeholder="Ir para UH…"
                 autocomplete="off" style="width:78px; height:26px; font-size:12px; padding-left:24px;">
          <i class="ace-icon fa fa-search" style="position:absolute; left:8px; top:6px; color:#aaa; font-size:12px; pointer-events:none;"></i>
          <div class="ext-nav-dropdown"></div>
        </div>
      </div>`;
    bar.appendChild(li);

    li.querySelector(".ext-nav-prev").addEventListener("click", uhAnterior);
    li.querySelector(".ext-nav-next").addEventListener("click", uhProxima);

    const input = li.querySelector(".ext-nav-input");
    const dd = li.querySelector(".ext-nav-dropdown");
    dd.style.cssText = "display:none; position:absolute; top:30px; right:0; min-width:140px; max-height:260px;" +
      " overflow:auto; background:#fff; border:1px solid #ddd; border-radius:4px;" +
      " box-shadow:0 3px 10px rgba(0,0,0,.15); z-index:1600;";

    const fecharDD = () => { dd.style.display = "none"; };
    const escolher = (u) => { irParaConta(u.conta); input.value = ""; fecharDD(); };

    function renderDD(termo) {
      const v = (termo || "").trim();
      dd.innerHTML = "";
      if (!v) { fecharDD(); return; }
      const matches = uhs.filter(u => u.numero.includes(v)).slice(0, 8);
      if (!matches.length) { fecharDD(); return; }
      matches.forEach(u => {
        const opt = document.createElement("div");
        opt.style.cssText = "padding:5px 10px; cursor:pointer; font-size:12px; white-space:nowrap;";
        opt.innerHTML = `UH <b>${u.numero}</b>`;
        opt.addEventListener("mouseenter", () => opt.style.background = "#f1f5f9");
        opt.addEventListener("mouseleave", () => opt.style.background = "");
        opt.addEventListener("click", () => escolher(u));
        dd.appendChild(opt);
      });
      dd.style.display = "block";
    }

    input.addEventListener("input", () => renderDD(input.value));
    input.addEventListener("focus", () => { if (input.value) renderDD(input.value); });
    input.addEventListener("keydown", (e) => {
      const v = input.value.trim();
      if (e.key === "Enter") {
        if (!v) return;
        const exato = uhs.find(u => u.numero === v) || uhs.find(u => u.numero.includes(v));
        if (exato) escolher(exato);
      } else if (e.key === "Escape") {
        input.value = ""; fecharDD(); input.blur();
      }
    });
    document.addEventListener("click", (e) => { if (!li.contains(e.target)) fecharDD(); });
  }

  function atualizarNavUH() {
    atualizarVisibilidadeToggle();
    aplicarSidebar();
    aplicarFiltroCheckout();
    const li = document.getElementById("ext-nav-uh");
    if (!li) return;
    // A navegação/pesquisa de UHs no extrato é independente do "Modo
    // conferência": está disponível sempre que houver uma lista de UHs.
    const mostrar = estaNoExtrato() && uhs.length > 0;
    li.style.display = mostrar ? "flex" : "none";
    if (!mostrar) return;

    const i = indexUHAtual();
    const label = li.querySelector(".ext-nav-label");
    if (label) label.textContent = i >= 0 ? ("UH " + uhs[i].numero) : "UH —";

    const prev = li.querySelector(".ext-nav-prev");
    const next = li.querySelector(".ext-nav-next");
    if (prev) { prev.disabled = i <= 0; prev.style.opacity = prev.disabled ? "0.45" : ""; }
    if (next) { next.disabled = i < 0 || i >= uhs.length - 1; next.style.opacity = next.disabled ? "0.45" : ""; }
  }

  function configurarNavegacaoUH() {
    injetarToggleExtensao();
    injetarSidebar();
    injetarNavUH();
    injetarPesquisaAprimorada();
    configurarSelecaoUH();
    carregarUHsStorage().then(atualizarNavUH);
    injetarToggleExtensao();
    atualizarBotaoToggle();
    aplicarEstadoExtensao();
    configurarPreferenciasUI();

    // Conteúdo SPA trocou → reinjeta/atualiza (childList substitui innerHTML)
    const alvo = document.getElementById("conteudo-ajax")
              || document.getElementById("all-content")
              || document.body;
    const obs = new MutationObserver(() => {
      injetarToggleExtensao();
      injetarSidebar();
      injetarNavUH();
      injetarPesquisaAprimorada();
      injetarCheckboxesUH();
      atualizarNavUH();
      if ((window.location.hash || "").includes("/mapaUh/")) coletarUHs();
    });
    obs.observe(alvo, { childList: true });

    // filtros do mapa recriam os cards → re-injeta os checkboxes (debounce)
    let _tCards = null;
    new MutationObserver(() => {
      clearTimeout(_tCards);
      _tCards = setTimeout(injetarCheckboxesUH, 250);
    }).observe(alvo, { childList: true, subtree: true });

    window.addEventListener("hashchange", () => {
      watchdogVazioDesde = 0;
      injetarToggleExtensao();
      injetarSidebar();
      injetarNavUH();
      injetarPesquisaAprimorada();
      injetarCheckboxesUH();
      atualizarNavUH();
      if ((window.location.hash || "").includes("/mapaUh/")) {
        [600, 1500, 3000].forEach(t => setTimeout(coletarUHs, t));
      }
    });

    // retries iniciais (o SPA pode renderizar depois do content script)
    [600, 1500, 3000].forEach(t => setTimeout(() => {
      injetarToggleExtensao(); injetarSidebar(); injetarNavUH(); injetarPesquisaAprimorada();
      coletarUHs(); injetarCheckboxesUH(); atualizarNavUH();
    }, t));

    // sessão para o app.py local: ao abrir a página e depois a cada 10 min
    setTimeout(() => sincronizarSessao(), 2500);
    setInterval(() => sincronizarSessao(), SESSAO_INTERVALO_MS);

    // teclado: ← / → para navegar (quando no extrato e fora de inputs/modais)
    document.addEventListener("keydown", (e) => {
      if (!estaNoExtrato()) return;
      if (document.getElementById("ext-conferencia-host") || document.getElementById("ext-info-host") ||
          document.querySelector(".ext-lanc-overlay")) return;
      const t = e.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (e.key === "ArrowRight") { e.preventDefault(); uhProxima(); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); uhAnterior(); }
    });
  }

  /* ------------------------------------------------------------
     Envia snapshot para o background (badge no ícone da extensão)
     ------------------------------------------------------------ */
  async function notificarResumo(todas) {
    // Só contam os registos que ainda pertencem à reserva/conta atual de
    // alguma UH no mapa — registos de hóspedes antigos ficam de fora.
    const atuais = new Map();
    document.querySelectorAll(".uh-main").forEach(el => {
      const i = extrairInfoDaUH(el);
      if (i.numero) atuais.set(i.numero, i);
    });
    // O scan pode terminar com o utilizador fora do mapa (ex.: no extrato).
    // Nesse caso usa a última lista de UHs recolhida, em vez de enviar zeros.
    if (!atuais.size) {
      uhs.forEach(i => { if (i.numero) atuais.set(i.numero, i); });
    }

    let pend = 0, div = 0;
    Object.keys(todas || {}).forEach(numero => {
      const c = todas[numero];
      const info = atuais.get(numero);
      if (!info || !conferenciaPertence(c, info)) return;
      if (c.status === "pendente") pend++;
      else if (c.status === "divergente") div++;
    });
    try {
      await chrome.runtime.sendMessage({
        type: "conferencia-snapshot",
        dados: { pendentes: pend, divergentes: div }
      });
    } catch (_) { /* background pode não estar pronto ainda */ }
  }

  /* ------------------------------------------------------------
     Observador: monitora popovers abrindo
     ------------------------------------------------------------ */
  function observarPopovers() {
    // 1. Observa mudanças no DOM (SPA)
    const observer = new MutationObserver(mutations => {
      for (const m of mutations) {
        // Popover ficou visível?
        m.target.classList?.contains("mapauh-main-popover");
        // Caso 1: novo popover adicionado
        for (const node of m.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.classList?.contains("mapauh-main-popover")) {
            const uhEl = node.closest(".uh-main");
            if (uhEl) setTimeout(() => injetarBotoes(uhEl), 0);
          }
          node.querySelectorAll?.(".mapauh-main-popover").forEach(pop => {
            const uhEl = pop.closest(".uh-main");
            if (uhEl) setTimeout(() => injetarBotoes(uhEl), 0);
          });
        }
        // Caso 2: atributo style/class mudou em popover existente
        if (m.type === "attributes" && m.target.classList?.contains("mapauh-main-popover")) {
          const pop = m.target;
          const visivel = getComputedStyle(pop).display !== "none" && pop.offsetParent !== null;
          if (visivel) {
            const uhEl = pop.closest(".uh-main");
            if (uhEl) setTimeout(() => injetarBotoes(uhEl), 0);
          }
        }
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style", "class"]
    });

    // 2. Também trata clique direto no ícone (fallback)
    document.addEventListener("click", e => {
      const icon = e.target.closest(".uh-icon");
      if (!icon) return;
      const uhEl = icon.closest(".uh-main");
      if (!uhEl) return;
      // Aguarda o popover nativo abrir (ele é populado via JS do Desbravador)
      setTimeout(() => injetarBotoes(uhEl), 50);
      setTimeout(() => injetarBotoes(uhEl), 250);
    }, true);
  }

  /* ------------------------------------------------------------
     Restaura badges dos cards ao carregar a página
     ------------------------------------------------------------ */
  async function restaurarBadges() {
    if (!extAtiva) return;          // modo conferência desligado: sem badges
    const conf = await carregarConferencia();
    document.querySelectorAll(".uh-main").forEach(uhEl => {
      if (!estaOcupada(uhEl)) return;
      const info = extrairInfoDaUH(uhEl);
      const c = conferenciaDaUh(conf, info);
      if (!c) return;
      const total = c.total || 0;
      const ok = Object.values(c.comandas || {}).filter(Boolean).length;
      atualizarBadgeNoCard(uhEl, c.status, total, ok);
    });
  }

  /* ------------------------------------------------------------
     BOOT
     ------------------------------------------------------------ */
  function iniciar() {
    console.log("[Conferência] carregada. UHs no mapa:",
                document.querySelectorAll(".uh-main").length);
    log("Extensão carregada.");
    observarPopovers();
    configurarNavegacaoUH();
    carregarScanEstado().then(st => {
      scanEstadoCache = st;
      atualizarBotaoScan();
    });
    // Mantém o tempo restante do cooldown atualizado na dica do botão.
    setInterval(() => { if (!scanRodando) atualizarBotaoScan(); }, 30000);
    // Watchdog do mapa nativo: se as UHs/ícones desaparecerem por tempo
    // demais, desliga a extensão em vez de deixar o site inutilizável.
    setInterval(verificarMapaNativo, WATCHDOG_INTERVALO_MS);
    // Espera o SPA renderizar antes de restaurar
    setTimeout(restaurarBadges, 800);
    setTimeout(restaurarBadges, 2500);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", iniciar);
  } else {
    iniciar();
  }

})();