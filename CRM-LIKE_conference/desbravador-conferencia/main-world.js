/* ============================================================
   Conferência de Comandas — Desbravador
   Bridge do MAIN world (contexto da PÁGINA).

   Este ficheiro é declarado no manifest como content script com
   "world": "MAIN", pelo que é injetado pelo próprio Chrome e corre
   sempre. Antes era injetado com um <script> inline criado pelo
   content script — e esse <script> NÃO executava em todos os
   ambientes, o que fazia o modal "Lançar comandas" nunca aparecer
   (o listener nunca existia e nada era registado na consola).

   ⚠️ Nada aqui pode usar APIs `chrome.*`: no main world elas não
   existem.

   COMUNICAÇÃO com o content script (isolated world):
   o content script publica o payload em JSON no atributo
   `data-ext-ponte-<evento>` do <html> e dispara o evento <evento>.
   Aqui lemos por DOIS canais independentes:
     1) `e.detail` (string JSON) — quando o evento atravessa worlds;
     2) o atributo do DOM, vigiado por polling — caso não atravesse.
   Nunca se lê objetos do `detail`: um objeto criado no isolated world
   não é legível aqui (era a causa de falhas silenciosas).
   Cada pedido processado é confirmado em `data-ext-ack-<evento>`.
   ============================================================ */

(() => {
  "use strict";
  if (window.__extMainWorldPronto) return;
  window.__extMainWorldPronto = true;

  console.log("[CONF/main] main-world.js pronto");

  /* ------------------------------------------------------------
     Canal genérico: atributo do DOM + evento (o que chegar primeiro)
     ------------------------------------------------------------ */
  function canal(evento, tratar) {
    const attr = "data-ext-ponte-" + evento;
    let visto = null;

    function processar(json) {
      if (!json || json === visto) return;   // nada novo
      visto = json;
      let payload = {};
      try { payload = JSON.parse(json) || {}; } catch (_) { return; }
      try { document.documentElement.setAttribute("data-ext-ack-" + evento, String(Date.now())); } catch (_) {}
      console.log("[CONF/main] " + evento + " processado:", payload.numero || payload.conta || "");
      try { tratar(payload); } catch (err) { console.error("[CONF/main] erro em " + evento + ":", err); }
    }

    document.addEventListener(evento, (e) => {
      let json = null;
      // 1) detail como string (primitivo — sempre legível entre worlds)
      try { if (e && typeof e.detail === "string" && e.detail) json = e.detail; } catch (_) {}
      // 2) fallback: o atributo que o content script acabou de escrever
      if (!json) { try { json = document.documentElement.getAttribute(attr); } catch (_) {} }
      processar(json);
    });

    // 3) rede de segurança: se o evento não atravessar worlds, o atributo
    //    sozinho resolve (o polling é barato e o valor só muda num pedido).
    setInterval(() => {
      try { processar(document.documentElement.getAttribute(attr)); } catch (_) {}
    }, 300);
  }

  /* ------------------------------------------------------------
     1. Suprimir a abertura AUTOMÁTICA do diálogo "Informação"
     O Desbravador chama `ExtratoContaController.exibeObservacaoDialog()`
     ao abrir o Extrato de Conta em certas UHs (→
     GET /extratoContaHospedagem/informacoes/<id> → #modalInformacao).
     O botão nativo "Informação" (#btn-exibir-informacoes) usa outro
     caminho (`_ajax`), por isso continua a funcionar.
     ------------------------------------------------------------ */
  (function instalarHookInformacao() {
    if (window.__extInfoHook) return;
    window.__extInfoHook = true;
    let atual = window.ExtratoContaController;

    function instalar(C) {
      if (!C) return;
      try { C.exibeObservacaoDialog = function () { /* suprimido pela extensão */ }; } catch (_) {}
    }

    if (atual) instalar(atual);
    try {
      Object.defineProperty(window, "ExtratoContaController", {
        configurable: true,
        enumerable: true,
        get: function () { return atual; },
        set: function (v) { atual = v; instalar(v); }
      });
    } catch (_) {}

    // rede de segurança limitada: reaplica por ~6s caso o app redefina o método
    let n = 0;
    const t = setInterval(() => {
      instalar(window.ExtratoContaController);
      if (++n >= 20) clearInterval(t);
    }, 300);
  })();

  /* ============================================================
     2. Lançamento de comandas (overlay no documento principal)
     ============================================================ */
  function toast(msg, erro) {
    const t = document.createElement("div");
    t.className = "ext-lanc-toast" + (erro ? " erro" : "");
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 3500);
  }

  function mostrarErro(overlay, raw) {
    try { if (typeof window.toDesmarcarCamposErroValidacaoComanda === "function") window.toDesmarcarCamposErroValidacaoComanda(); } catch (_) {}
    try { if (typeof window.toMarcarCamposErrosValidacaoComanda === "function") window.toMarcarCamposErrosValidacaoComanda({ responseText: raw }); } catch (_) {}
    const body = overlay.querySelector(".ext-lanc-body");
    if (!body) return;
    let banner = body.querySelector(".ext-lanc-error");
    if (!banner) {
      banner = document.createElement("div");
      banner.className = "ext-lanc-error";
      body.insertBefore(banner, body.firstChild);
    }
    banner.innerHTML = "<b>Não foi possível salvar o lançamento.</b>";
  }

  function salvar(overlay, aoFechar) {
    const form = overlay.querySelector("#lancamento-form");
    if (!form) return;
    try { if (typeof window.toAntesDeSalvar === "function") window.toAntesDeSalvar(); } catch (_) {}

    const btn = overlay.querySelector("#lancamento-btnSalvar");
    if (btn) { btn.style.pointerEvents = "none"; btn.style.opacity = "0.6"; }

    const body = (window.$ && typeof window.$.param === "function")
      ? window.$(form).serialize()
      : new URLSearchParams(new FormData(form)).toString();

    fetch("/lancamento/salvarLancamentos", {
      method: "POST",
      credentials: "include",
      headers: {
        "X-Requested-With": "XMLHttpRequest",
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"
      },
      body
    })
      .then((r) => r.text().then((t) => ({ ok: r.ok, text: t })))
      .then((res) => {
        if (res.ok) {
          if (typeof aoFechar === "function") aoFechar();
          else overlay.remove();
          toast("Lançamento salvo com sucesso.");
        }
        else { mostrarErro(overlay, res.text); }
      })
      .catch(() => mostrarErro(overlay, "Falha de conexão."))
      .finally(() => { if (btn && document.body.contains(btn)) { btn.style.pointerEvents = ""; btn.style.opacity = ""; } });
  }

  function aplicarContextoEtravarConta(body, d, conta) {
    const form = body.querySelector("#lancamento-form");
    if (!form) return;

    const item = (label, val) =>
      val ? '<span class="ext-lanc-ctx-item"><b>' + label + "</b>" + val + "</span>" : "";

    const ctx = document.createElement("div");
    ctx.className = "ext-lanc-context";
    ctx.innerHTML = item("UH", d.numero) + item("Tipo", d.tipo) + item("Reserva", d.reserva) +
      item("Saída", d.saida) + item("Hóspede", d.hospede);
    form.parentNode.insertBefore(ctx, form);

    // Trava o campo da conta (o contexto é a UH escolhida no mapa)
    const inp = body.querySelector("#lancamento-hospedagem");
    if (inp) { inp.readOnly = true; inp.style.pointerEvents = "none"; inp.style.background = "#fff"; inp.style.cursor = "default"; }
    [...body.querySelectorAll('.autocomplete[data-autocomplete-ref="lancamento-hospedagem"]')]
      .forEach((b) => { b.style.display = "none"; });

    const idInput = body.querySelector("#lancamento-hospedagem_input");
    if (idInput && String(idInput.value) !== String(conta)) {
      const aviso = document.createElement("div");
      aviso.className = "ext-lanc-aviso";
      aviso.textContent = "Atenção: a conta do formulário (" + idInput.value +
        ") difere da UH selecionada (" + conta + ").";
      form.parentNode.insertBefore(aviso, form);
    }
  }

  /* O modal abre com 1 item em branco — equivale a um clique em "Novo item"
     (`#btn-incluir-item-comanda` → `adicionaNovoItemComanda()`).
     A grelha pode ainda não estar inicializada, por isso confirma que a linha
     `#lancamento-item-1` apareceu e, se não aparecer, tenta novamente. */
  function adicionarItemInicial(body, tentativa = 0) {
    if (body.querySelector("#lancamento-item-1")) return;   // já lá está
    try {
      if (typeof window.adicionaNovoItemComanda === "function") {
        window.adicionaNovoItemComanda();
      } else {
        body.querySelector("#btn-incluir-item-comanda")?.click();
      }
    } catch (e) {
      console.warn("[CONF/main] item inicial falhou:", e);
    }
    if (!body.querySelector("#lancamento-item-1") && tentativa < 4) {
      setTimeout(() => adicionarItemInicial(body, tentativa + 1), 350);
    }
  }

  /* Prepara o campo do PDV, que é o PRIMEIRO input do modal: deixa-o FOCADO
     (e o texto selecionado, para se escrever por cima) — assim o primeiro
     input do utilizador cai logo no PDV.
     Se existir apenas UM PDV configurado, já o escolhe (não há nada a decidir).
     O campo é um autocomplete "force" cujo callback de seleção preenche
     `#comanda-pdv-id` (pdv.nome) e o oculto `#comanda-pdv-id_input` (pdv.id). */
  async function prepararPdv(body) {
    const el = body.querySelector("#comanda-pdv-id");
    if (!el) return;

    if (!el.value) {
      try {
        const r = await fetch("/pdv/autocomplete?term=", {
          credentials: "include",
          headers: { "X-Requested-With": "XMLHttpRequest" }
        });
        if (!r.ok) throw new Error("HTTP " + r.status);
        const lista = await r.json();
        const itens = Array.isArray(lista) ? lista : (lista && lista.items ? lista.items : []);
        console.log("[CONF/main] PDVs disponíveis:", itens.length,
          itens.map((p) => p.label).join(", "));

        if (itens.length === 1) {                     // único PDV: já fica escolhido
          const texto = String(itens[0].label != null ? itens[0].label : itens[0].value);
          const valor = String(itens[0].value != null ? itens[0].value : "");
          const oculto = body.querySelector("#comanda-pdv-id_input");
          const jq = window.jQuery;
          if (jq && jq(el).autocomplete) {
            try {
              const inst = jq(el).autocomplete("instance");
              if (inst && inst.options && typeof inst.options.select === "function") {
                jq(el).val(texto);
                inst.options.select.call(el, {}, { item: { value: valor, label: texto } });
              }
            } catch (e) { console.warn("[CONF/main] select do autocomplete falhou:", e); }
          }
          if (!el.value) el.value = texto;
          if (oculto && !oculto.value) oculto.value = valor;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          try { if (typeof window.defineUrlItensComanda === "function") window.defineUrlItensComanda(); } catch (_) {}
          console.log("[CONF/main] único PDV pré-selecionado:", texto);
        }
      } catch (e) {
        console.warn("[CONF/main] não foi possível ler a lista de PDV:", e);
      }
    }

    // Pronto para o primeiro input: focado, com o texto (se houver) selecionado.
    // O app foca o campo do ITEM quando a grelha de comandas acaba de carregar
    // (`toLoadComandas` é assíncrono), por isso reafirmamos o foco no PDV —
    // mas paramos assim que o utilizador interage (clique ou tecla) ou ao fim
    // de ~6s, para nunca lutar contra ele.
    const painel = body.closest(".ext-lanc-panel") || document;
    let interagiu = false;
    painel.addEventListener("mousedown", () => { interagiu = true; }, { once: true });
    document.addEventListener("keydown", () => { interagiu = true; }, { once: true });

    let n = 0;
    const focarPdv = () => {
      if (interagiu || ++n > 60) { clearInterval(relogio); return; }   // ~18s no máximo
      const a = document.activeElement;
      const idAtual = (a && a.id) || "";
      const livre = !a || a === document.body || a === el || idAtual.indexOf("lancamento-item") === 0;
      if (!livre) { clearInterval(relogio); return; }        // utilizador noutro campo
      try {
        el.focus();
        if (typeof el.setSelectionRange === "function" && el.value) el.setSelectionRange(0, el.value.length);
      } catch (_) {}
    };
    const relogio = setInterval(focarPdv, 300);
    focarPdv();
    console.log("[CONF/main] PDV pronto para o primeiro input. valor:", JSON.stringify(el.value));
  }

  function abrirLancamento(d) {
    d = d || {};
    const conta = d.conta;
    const numero = d.numero;
    if (!conta) { alert("Não foi possível identificar a conta de hospedagem desta UH."); return; }

    const atual = {
      conta: d.conta,
      numero: d.numero,
      reserva: d.reserva,
      hospede: d.hospede,
      saida: d.saida,
      tipo: d.tipo
    };
    const lista = (Array.isArray(d.lista) ? d.lista : [])
      .filter((x) => x && x.conta)
      .map((x) => ({
        conta: x.conta,
        numero: x.numero,
        reserva: x.reserva,
        hospede: x.hospede,
        saida: x.saida,
        tipo: x.tipo
      }));
    let idx = lista.findIndex((x) => String(x.numero) === String(numero));
    if (idx < 0) {
      idx = lista.findIndex((x) => String(x.conta) === String(conta));
    }
    if (idx < 0) {
      lista.unshift(atual);
      idx = 0;
    }

    const overlay = document.createElement("div");
    overlay.className = "ext-lanc-overlay";
    overlay.innerHTML =
      '<div class="ext-lanc-panel">' +
        '<header class="ext-lanc-header">' +
          '<div class="ext-lanc-nav">' +
            '<button type="button" class="ext-lanc-nav-btn ext-lanc-prev" title="UH anterior (←)" aria-label="UH anterior">‹</button>' +
            "<h3>Lançamento de Comandas — UH " + numero + "</h3>" +
            '<button type="button" class="ext-lanc-nav-btn ext-lanc-next" title="Próxima UH (→)" aria-label="Próxima UH">›</button>' +
          "</div>" +
          '<div class="ext-lanc-tools">' +
            '<div class="ext-lanc-search">' +
              '<input type="text" class="ext-lanc-search-input" placeholder="Ir para UH…" autocomplete="off" aria-label="Ir para UH">' +
              '<div class="ext-lanc-search-dd" role="listbox"></div>' +
            "</div>" +
            '<button class="ext-lanc-close" title="Fechar">×</button>' +
          "</div>" +
        "</header>" +
        '<div class="ext-lanc-body"><div class="ext-lanc-loading">Carregando…</div></div>' +
      "</div>";
    document.body.appendChild(overlay);

    const body = overlay.querySelector(".ext-lanc-body");
    const prevBtn = overlay.querySelector(".ext-lanc-prev");
    const nextBtn = overlay.querySelector(".ext-lanc-next");
    const searchWrap = overlay.querySelector(".ext-lanc-search");
    const searchInput = overlay.querySelector(".ext-lanc-search-input");
    const searchDD = overlay.querySelector(".ext-lanc-search-dd");
    let sujo = false;
    let navegando = false;
    let fechado = false;

    const fechar = () => {
      fechado = true;
      document.removeEventListener("keydown", aoTeclar, true);
      overlay.remove();
    };

    const irPara = (alvo) => {
      if (navegando || !alvo) return;
      const mesma = String(alvo.numero) === String(numero);
      if (mesma) return;
      // O formulário nativo pode ter alterações por salvar. O diálogo é a
      // última barreira antes de descartar o que o utilizador escreveu.
      if (sujo && !window.confirm("Há alterações não salvas nesta UH. Sair sem salvar?")) return;
      navegando = true;
      let novoIdx = lista.findIndex((x) => String(x.numero) === String(alvo.numero));
      if (novoIdx < 0) {
        novoIdx = lista.findIndex((x) => String(x.conta) === String(alvo.conta));
      }
      const proximo = {
        conta: alvo.conta,
        numero: alvo.numero,
        reserva: alvo.reserva,
        hospede: alvo.hospede,
        saida: alvo.saida,
        tipo: alvo.tipo,
        lista,
        idx: novoIdx >= 0 ? novoIdx : 0
      };
      fechar();
      abrirLancamento(proximo);
    };
    const navegar = (delta) => irPara(lista[idx + delta]);

    prevBtn.disabled = idx <= 0;
    nextBtn.disabled = idx < 0 || idx >= lista.length - 1;
    prevBtn.addEventListener("click", () => navegar(-1));
    nextBtn.addEventListener("click", () => navegar(1));

    const fecharDD = () => { searchDD.style.display = "none"; };
    const escolher = (alvo) => {
      if (!alvo) return;
      searchInput.value = "";
      fecharDD();
      irPara(alvo);
    };
    const renderDD = (termo) => {
      const v = String(termo || "").trim();
      searchDD.innerHTML = "";
      if (!v) { fecharDD(); return; }
      const achados = lista
        .filter((x) => String(x.numero).includes(v))
        .slice(0, 8);
      if (!achados.length) { fecharDD(); return; }
      achados.forEach((alvo) => {
        const opt = document.createElement("div");
        opt.className = "ext-lanc-opt";
        opt.textContent = "UH " + alvo.numero;
        opt.addEventListener("mousedown", (e) => e.preventDefault());
        opt.addEventListener("click", () => escolher(alvo));
        searchDD.appendChild(opt);
      });
      searchDD.style.display = "block";
    };
    searchInput.addEventListener("input", () => renderDD(searchInput.value));
    searchInput.addEventListener("focus", () => {
      if (searchInput.value) renderDD(searchInput.value);
    });
    searchInput.addEventListener("keydown", (e) => {
      const v = searchInput.value.trim();
      if (e.key === "Enter") {
        if (!v) return;
        const alvo = lista.find((x) => String(x.numero) === v)
                  || lista.find((x) => String(x.numero).includes(v));
        if (alvo) {
          e.preventDefault();
          e.stopPropagation();
          escolher(alvo);
        }
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        searchInput.value = "";
        fecharDD();
        searchInput.blur();
      }
    });

    // Alterações reais do utilizador (eventos trusted). A inicialização
    // programática do formulário e a pesquisa não contam como alteração.
    const marcarSujo = (e) => {
      if (e.isTrusted && !searchWrap.contains(e.target)) sujo = true;
    };
    overlay.addEventListener("input", marcarSujo, true);
    overlay.addEventListener("change", marcarSujo, true);

    // Teclado: ←/→ navegam, Esc fecha. Ignora os campos do formulário.
    function aoTeclar(e) {
      if (!document.body.contains(overlay)) return;
      if (e.key === "Escape") {
        if (document.activeElement === searchInput && searchDD.style.display === "block") return;
        e.preventDefault();
        e.stopPropagation();
        fechar();
        return;
      }
      const t = e.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" ||
                t.tagName === "SELECT" || t.isContentEditable)) return;
      if (e.key === "ArrowLeft") { e.preventDefault(); e.stopPropagation(); navegar(-1); }
      else if (e.key === "ArrowRight") { e.preventDefault(); e.stopPropagation(); navegar(1); }
    }
    document.addEventListener("keydown", aoTeclar, true);

    overlay.querySelector(".ext-lanc-close").addEventListener("click", fechar);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) fechar();
      if (!searchWrap.contains(e.target)) fecharDD();
    });

    console.log("[CONF/main] overlay criado; a buscar /lancamento/hospedagem/" + conta);

    fetch("/lancamento/hospedagem/" + conta, {
      credentials: "include",
      headers: { "X-Requested-With": "XMLHttpRequest" }
    })
      .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.text(); })
      .then((html) => {
        if (fechado) return;
        body.innerHTML = html;

        // Os <script> inline do partial não correm via innerHTML: extraímos
        // os valores e chamamos o inicializador do app à mão.
        const mId = html.match(/const\s+hospedagemId\s*=\s*(\d+)/);
        const mInd = html.match(/const\s+isIndividualizaLancamento\s*=\s*(true|false)/);
        const hospedagemId = mId ? mId[1] : conta;
        const individualiza = mInd ? mInd[1] === "true" : false;

        try {
          if (typeof window.toLoadComandas === "function") window.toLoadComandas(hospedagemId, individualiza);
        } catch (e) { console.error("[Conferência] Falha ao inicializar lançamento:", e); }

        aplicarContextoEtravarConta(body, d, conta);

        const btnSalvar = body.querySelector("#lancamento-btnSalvar");
        if (btnSalvar && window.$) {
          window.$(btnSalvar).off("click").on("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            salvar(overlay, fechar);
          });
        }

        // O modal já abre com 1 item em branco (equivale a 1 clique em
        // "Novo item") e com o PDV focado, pronto para o primeiro input.
        adicionarItemInicial(body);
        prepararPdv(body);
      })
      .catch((err) => {
        if (fechado) return;
        console.error("[CONF/main] fetch do lancamento falhou:", err);
        body.innerHTML = '<div class="ext-lanc-loading" style="color:#CA0806">Erro ao carregar o lançamento: ' +
          err.message + "</div>";
      });
  }

  canal("ext-lancar", abrirLancamento);

  /* ============================================================
     3. Navegação entre UHs (Extrato de Conta Hospedagem)
     ============================================================ */
  canal("ext-nav", (d) => {
    if (!d.conta) return;
    const url = "/extratoContaHospedagem/" + d.conta;
    if (window.AjaxController && typeof window.AjaxController.loadUrl === "function") {
      window.AjaxController.loadUrl(url);
    } else {
      window.location.hash = "#/extratoContaHospedagem/" + d.conta;
    }
  });

  /* ============================================================
     4. Pesquisa aprimorada no Lançamento de Comandas

     No autocomplete de conta de Hospedagem, mantém apenas as contas
     de quartos reais, cujo label segue "UH/conta - titular". Contas
     antigas/sem UH ("conta - titular") ficam de fora quando a alavanca
     está ligada. O estado vem do content script pelo atributo
     data-ext-pesquisa-aprimorada no <html>.
     ============================================================ */
  (function instalarFiltroPesquisaAprimorada() {
    if (window.__extPesquisaAprimoradaHook) return;
    window.__extPesquisaAprimoradaHook = true;

    const CONTA_COM_UH = /^\s*([0-9A-Za-z]{1,6})\s*\/\s*\d+\s*[-–]/;

    function uhDoItem(item) {
      const label = String((item && (item.label || item.value)) || "");
      const m = CONTA_COM_UH.exec(label);
      return m ? m[1] : null;
    }

    function filtrar(itens) {
      if (!Array.isArray(itens)) return itens;
      return itens
        .map((item, indice) => ({ item, indice, uh: uhDoItem(item) }))
        .filter((x) => x.uh !== null)
        .sort((a, b) => {
          const cmp = a.uh.localeCompare(b.uh, "pt-BR", {
            numeric: true,
            sensitivity: "base",
          });
          return cmp || a.indice - b.indice;
        })
        .map((x) => x.item);
    }

    function ativoPara(elemento) {
      if (!elemento || elemento.id !== "lancamento-hospedagem") return false;
      if (document.documentElement.getAttribute("data-ext-pesquisa-aprimorada") !== "1") return false;
      const tipo = document.getElementById("lancamento-tipoLancamento");
      return !tipo || String(tipo.value || "").toUpperCase() === "HOSPEDAGEM";
    }

    function instalar() {
      const jq = window.jQuery || window.$;
      const proto = jq && jq.ui && jq.ui.autocomplete && jq.ui.autocomplete.prototype;
      if (!proto || proto.__extFiltroPesquisa) return !!proto;

      // jQuery UI 1.11 chama __response(content) quando a fonte devolve os
      // itens; versões antigas usam _response. Envolve o que existir.
      const metodos = ["__response", "_response"].filter(
        (nome) => typeof proto[nome] === "function"
      );
      if (!metodos.length) return false;

      metodos.forEach((nome) => {
        const original = proto[nome];
        proto[nome] = function (content) {
          try {
            if (ativoPara(this && this.element && this.element[0])) {
              content = filtrar(content);
              arguments[0] = content;
            }
          } catch (_) {}
          return original.apply(this, arguments);
        };
      });
      proto.__extFiltroPesquisa = true;
      console.log("[CONF/main] filtro de pesquisa aprimorada instalado:", metodos.join(", "));
      return true;
    }

    // Ao ligar/desligar a alavanca com a lista já aberta, refaz a busca para
    // aplicar (ou remover) o filtro sem precisar digitar de novo.
    function atualizarBuscaAberta() {
      const input = document.getElementById("lancamento-hospedagem");
      if (!input || !input.value) return;
      const jq = window.jQuery || window.$;
      if (!jq) return;
      const aberta = [...document.querySelectorAll("ul.ui-autocomplete")].some(
        (u) => u.offsetParent !== null && getComputedStyle(u).display !== "none"
      );
      if (!aberta && document.activeElement !== input) return;
      const inst = jq(input).data("ui-autocomplete") || jq(input).data("autocomplete");
      if (inst && typeof inst.search === "function") {
        try {
          inst.search(input.value);
        } catch (_) {}
      }
    }

    const raiz = document.documentElement;
    new MutationObserver((mutacoes) => {
      for (const m of mutacoes) {
        if (m.attributeName !== "data-ext-pesquisa-aprimorada") continue;
        if (document.getElementById("lancamento-hospedagem")) atualizarBuscaAberta();
      }
    }).observe(raiz, { attributes: true, attributeFilter: ["data-ext-pesquisa-aprimorada"] });

    if (instalar()) return;
    let tentativas = 0;
    const timer = setInterval(() => {
      if (instalar() || ++tentativas >= 120) clearInterval(timer);
    }, 250);
  })();
})();
