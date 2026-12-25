/* ============================================================
   Central de Impressões — Desbravador (content script)

   Integra a Central local (app.py / Flask) à interface do
   Desbravador como se fosse uma tela nativa:

     1. adiciona "Central de Impressões" ao menu "Atendimento"
        (mesmo markup/estilo dos itens nativos);
     2. cria a rota  /#/central-impressoes/  — o SPA não a conhece
        (daria 403 e "Acesso bloqueado"), por isso a navegação é
        interceptada e feita com history.pushState (sem hashchange);
     3. desenha a página dentro de #conteudo-ajax, logo abaixo da
        barra de título nativa (h4#titulo-conteudo).

   As chamadas ao app local passam pelo background (service worker),
   evitando CORS / mixed-content dentro da página.
   ============================================================ */

(() => {
  "use strict";

  const HASH     = "#/central-impressoes/";
  const TITULO   = "Central de Impressões";
  const PEND_KEY = "extCentralImpressoesPendente";
  const PREF_KEY = "ext_central_impressoes_config";
  const UI_PREFS_KEY = "desbravador_ui_prefs_v1";
  const UI_PREFS_PADRAO = {
    mostrarCentral: true,
    mostrarModoConferencia: true,
    separarGrupo: false
  };
  let uiPrefs = { ...UI_PREFS_PADRAO };
  const DEBUG    = true;
  const log = (...a) => DEBUG && console.log("[Central]", ...a);

  /* ------------------------------------------------------------
     Novidades da versão (mostradas no ícone "!" do topo).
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

  const rotaAtiva = () =>
    (location.hash || "").toLowerCase().startsWith("#/central-impressoes");

  /* ------------------------------------------------------------
     0. Abertura directa / reload na nossa rota.
     Se o hash já é o nosso, escondemo-lo do SPA (senão ele tenta
     carregar /central-impressoes, leva 403 e abre o modal
     "Acesso bloqueado"). Ficamos com a intenção guardada e
     reabrimos a página quando o SPA assentar.
     ------------------------------------------------------------ */
  try {
    if (rotaAtiva()) {
      sessionStorage.setItem(PEND_KEY, "1");
      history.replaceState(null, "", location.pathname + location.search + "#/");
    }
  } catch (_) { /* sessionStorage/history indisponível */ }

  /* ------------------------------------------------------------
     1. Guarda da rota: o SPA reage a hashchange carregando a URL.
     Como este content script corre em document_start (antes dos
     scripts da página), este listener é registado primeiro e
     consegue travar o evento para a nossa rota.
     ------------------------------------------------------------ */
  window.addEventListener("hashchange", (e) => {
    if (rotaAtiva()) {
      e.stopImmediatePropagation();
      ativarRota();
    } else {
      marcarItemAtivo(false);   // voltou a uma tela nativa: o SPA marca a dele
    }
  }, true);

  window.addEventListener("popstate", () => {
    if (rotaAtiva()) ativarRota();
  }, true);

  /* ------------------------------------------------------------
     Bridge com o background (proxy do app local)
     ------------------------------------------------------------ */
  function enviar(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, erro: chrome.runtime.lastError.message });
            return;
          }
          resolve(r || { ok: false, erro: "Sem resposta do serviço da extensão." });
        });
      } catch (e) {
        resolve({ ok: false, erro: String((e && e.message) || e) });
      }
    });
  }

  async function api(path, opts) {
    const r = await enviar({
      type: "central:api",
      path,
      method: (opts && opts.method) || "GET",
      body: opts && opts.body
    });
    if (!r.ok) throw new Error(r.erro || "Falha na chamada ao app local.");
    return r.dados;
  }

  // Sincroniza a sessão em silêncio: os cookies do Desbravador vão para o
  // app local através do background (que também o faz sempre que um cookie
  // muda). O utilizador nunca vê um passo "conectar".
  const garantirSessao = () => enviar({ type: "central:sessao" });

  /* ------------------------------------------------------------
     2. Item no menu "Atendimento"
     ------------------------------------------------------------ */
  function acharGrupoAtendimento() {
    const paineis = document.querySelectorAll(".sidebar__menu");
    for (const painel of paineis) {
      for (const li of painel.querySelectorAll("li.item__menu")) {
        const span = li.querySelector(":scope > a > span.span--menu");
        if (span && /atendimento/i.test(span.textContent || "")) return li;
      }
    }
    return null;
  }

  /* O Desbravador marca o item ativo com a classe `item--ativo` no <li>
     (borda azul à esquerda + texto azul a negrito). Reproduzimos o mesmo
     estado no nosso item e desselecionamos o último que estava ativo. */
  function limparSelecaoNativa() {
    const grupo = acharGrupoAtendimento();
    if (!grupo) return;
    grupo.querySelectorAll("li.item__menu.item--ativo").forEach(li => {
      if (li.id !== "ext-central-item") li.classList.remove("item--ativo");
    });
  }

  function marcarItemAtivo(ativo) {
    const meu = document.getElementById("ext-central-item");
    if (ativo) limparSelecaoNativa();
    if (meu) meu.classList.toggle("item--ativo", !!ativo);
  }

  function injetarMenuItem() {
    if (!uiPrefs.mostrarCentral) {
      document.getElementById("ext-central-item")?.remove();
      return false;
    }
    const grupo = acharGrupoAtendimento();
    if (!grupo) return false;
    if (grupo.querySelector("#ext-central-menu")) {
      if (rotaAtiva()) marcarItemAtivo(true);
      return true;
    }

    const ul = grupo.querySelector(":scope > ul");
    if (!ul) return false;
    const alvo = ul.querySelector(":scope > div") || ul;

    const li = document.createElement("li");
    li.className = "item__menu";
    li.id = "ext-central-item";

    const a = document.createElement("a");
    a.id = "ext-central-menu";
    a.setAttribute("href", "javascript:void(0)");
    a.setAttribute("target", "_self");
    a.innerHTML = '<i class="menu-icon fa fa-print"></i><span>Central de Impressões</span><i></i>';

    // Intercepta o clique (fase de bubble, no próprio alvo) — impede
    // que qualquer handler delegado do SPA veja o evento.
    a.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
      abrirCentral();
    });

    li.appendChild(a);

    // Fica imediatamente ANTES do item nativo "Check-in".
    let ref = null;
    for (const item of alvo.children) {
      if (item.tagName !== "LI") continue;
      const span = item.querySelector(":scope > a > span");
      if (span && /^check-?in$/i.test(span.textContent.trim())) { ref = item; break; }
    }
    if (ref) alvo.insertBefore(li, ref);
    else alvo.appendChild(li);

    if (rotaAtiva()) marcarItemAtivo(true);
    log("item de menu injetado");
    return true;
  }

  function abrirCentral() {
    try {
      if (!rotaAtiva()) {
        history.pushState({ extCentral: true }, "", location.pathname + location.search + HASH);
      }
    } catch (_) { /* pushState pode falhar em contextos restritos */ }
    ativarRota();
  }

  /* ------------------------------------------------------------
     3. Página (Shadow DOM dentro de #conteudo-ajax)
     ------------------------------------------------------------ */
  const CSS = `
    *{box-sizing:border-box}
    .wrap{padding:18px;background:#f4f6f9;color:#393939;
      font-family:Roboto,"Open Sans",Arial,sans-serif;font-size:13px;min-height:100%}
    .hdr{display:flex;justify-content:space-between;align-items:center;
      gap:12px;flex-wrap:wrap;margin-bottom:14px}
    .pix{text-align:right;font-size:12px;line-height:1.6;color:#4f9d69}
    .pix b{color:#3d8556}
    .pill{display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:999px;
      font-size:12px;font-weight:700;border:0;cursor:pointer;font-family:inherit;text-align:left}
    .pill.ok{background:#e6f6ea;color:#1a7f37}
    .pill.bad{background:#fdeaea;color:#b02a37}
    .pill.wait{background:#eef1f4;color:#66707a}
    .card{background:#fff;border:1px solid #e5e9ee;border-radius:6px;
      padding:16px;margin-bottom:14px;box-shadow:0 1px 2px rgba(0,0,0,.03)}
    .card h3{margin:0 0 12px;font-size:15px;font-weight:600;color:#428ece}
    .grid-principal{display:grid;grid-template-columns:minmax(0,1.7fr) minmax(0,1fr);
      gap:14px;align-items:start;margin-bottom:14px}
    .grid-principal > .card{margin-bottom:0}
    /* O café ocupa a coluna direita; o bloco extra de informativos fica
       na coluna esquerda, imediatamente abaixo do cartão de check-ins. */
    .card-cafe{grid-column:2;grid-row:1 / span 2}
    .card-extra{grid-column:1}
    @media (max-width:1150px){
      .grid-principal{grid-template-columns:1fr}
      .card-cafe,.card-extra{grid-column:auto;grid-row:auto}
    }
    .toolbar{display:flex;justify-content:space-between;align-items:flex-start;
      gap:12px;flex-wrap:wrap;margin-bottom:12px}
    .toolbar .tl,.toolbar .tr{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
    .opts{display:flex;align-items:center;gap:16px;flex-wrap:wrap;
      padding-top:12px;border-top:1px solid #f0f2f5}
    .opts label{display:flex;align-items:center;gap:6px;color:#5b6670;font-size:12.5px}
    .btn{padding:7px 14px;border-radius:4px;font-size:13px;cursor:pointer;
      border:1px solid transparent;font-weight:500;line-height:1.4;transition:background .15s}
    .btn:disabled{opacity:.55;cursor:not-allowed}
    .btn-primary{background:#428ece;color:#fff;border-color:#428ece}
    .btn-primary:not(:disabled):hover{background:#3178b6}
    .btn-default{background:#fff;color:#495057;border-color:#cfd6dd}
    .btn-default:not(:disabled):hover{background:#f2f5f8}
    /* Botão exclusivo de "Informativos separados" (roxo, distinto do azul). */
    .btn-info{background:#6f42c1;color:#fff;border-color:#6f42c1}
    .btn-info:not(:disabled):hover{background:#5a35a3}
    select,input[type=number]{padding:6px 8px;border:1px solid #cfd6dd;border-radius:4px;
      font-size:13px;background:#fff;color:#393939}
    select{min-width:200px}
    input[type=number]{width:74px}
    .hint{color:#8a949e;font-size:12.5px}
    .cnt{background:#eef4fb;border:1px solid #d7e5f5;color:#3a6a9c;
      padding:4px 10px;border-radius:999px;font-size:12px}
    .lista{display:grid;gap:8px}
    .lista-topo{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:12px}
    .lista-toggle{display:inline-flex;align-items:center;gap:7px}
    /* Seta desenhada com bordas — a fonte de ícones da página não atravessa o shadow DOM */
    .lista-seta{display:inline-block;width:7px;height:7px;border-right:2px solid #66707a;
      border-bottom:2px solid #66707a;transform:rotate(45deg)}
    .lista-toggle[aria-expanded="true"] .lista-seta{transform:rotate(-135deg)}
    .lista-toggle-qtd{background:#eef4fb;border:1px solid #d7e5f5;color:#3a6a9c;
      border-radius:999px;padding:1px 8px;font-size:11.5px;font-weight:700}
    .lista-dica{color:#8a949e;font-size:12px}
    .lista-preview{display:flex;gap:6px;overflow-x:auto;padding:9px 0 2px}
    .lista-preview[hidden]{display:none}
    .lista-chip{flex:0 0 auto;background:#f4f7fa;border:1px solid #e2e8ee;border-radius:5px;
      padding:4px 9px;font-size:11.5px;color:#4a5560;white-space:nowrap}
    .lista-chip b{color:#2b5c86;font-weight:700}
    .lista-chip.sel{background:#e9f7ed;border-color:#bfe3c8;color:#1a7f37}
    .lista-chip.sel b{color:#1a7f37}
    .lista-chip.info{background:#f4f0fb;border-color:#d8c9f0;color:#573a9e}
    .lista-chip.info b{color:#573a9e}
    .lista-mais{flex:0 0 auto;display:inline-flex;align-items:center;padding:4px 6px;
      color:#8a949e;font-size:13px;font-weight:700;letter-spacing:1.5px}
    .lista-central{margin-top:14px;padding-top:12px;border-top:1px solid #f0f2f5}
    .lista-central.recolhida{display:none}
    .reserva{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;
      padding:11px 13px;border:1px solid #e5e9ee;border-radius:6px}
    .reserva:hover{border-color:#bcd2e8;background:#fbfdff}
    .reserva.so-info-ativa{border-color:#d8c9f0;background:#faf8ff;
      box-shadow:inset 3px 0 0 #6f42c1}
    .reserva-main{display:flex;align-items:flex-start;gap:10px;min-width:0;
      flex:1 1 auto;cursor:pointer}
    .reserva-main input{margin-top:3px;transform:scale(1.1)}
    .reserva .rid{font-weight:700;font-size:14px}
    .reserva .qs{color:#7a848e;font-size:12.5px;margin-top:2px;word-break:break-word}
    /* Segundo checkbox da reserva: imprime SÓ o informativo desta UH/grupo
       (sem confirmação nem ficha), independente das opções globais acima. */
    .reserva-so-info{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;
      margin-top:2px;padding:3px 9px 3px 7px;border:1px solid #e5e9ee;border-radius:999px;
      font-size:11.5px;color:#66707a;cursor:pointer;user-select:none;white-space:nowrap;
      transition:background .15s,border-color .15s,color .15s}
    .reserva-so-info:hover{border-color:#cbb8ea;background:#faf8ff}
    .reserva-so-info input{accent-color:#6f42c1;transform:scale(1.05);margin:0;cursor:pointer}
    .reserva-so-info.ativa{background:#f4f0fb;border-color:#d8c9f0;color:#573a9e;font-weight:600}
    .reserva-acoes{display:flex;flex-direction:column;align-items:flex-end;gap:6px;flex:0 0 auto}
    .reserva-confirmacao{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;
      border:1px solid #cfe0f0;border-radius:999px;background:#f4f9fe;color:#2b6c9e;
      font-size:11.5px;font-weight:600;text-decoration:none;white-space:nowrap;
      transition:background .15s,border-color .15s,color .15s}
    .reserva-confirmacao:hover{background:#e9f4fd;border-color:#9fc7e8;color:#1f5680}
    .reserva-confirmacao:focus-visible{outline:2px solid rgba(6,132,198,.35);outline-offset:1px}
    .vazio{color:#9aa4ae;padding:14px 2px}
    .cafe{display:grid;grid-template-columns:repeat(auto-fit,minmax(128px,1fr));gap:10px;margin-top:12px}
    .cafe .box{border:1px solid #eef1f4;border-radius:6px;padding:12px}
    .cafe .box .rot{color:#8a949e;font-size:12px}
    .cafe .box .val{font-size:22px;font-weight:700;color:#3f4a54;margin-top:3px}
    .cafe .box.full{grid-column:1/-1}
    .cafe .box.full .val{font-size:28px;color:#428ece}
    .msg{margin:0 0 14px;white-space:pre-wrap;padding:10px 14px;border-radius:6px;
      background:#eef4fb;border:1px solid #d7e5f5;color:#2b5c86;display:none}
    .msg.show{display:block}
    .msg.erro{background:#fdeaea;border-color:#f6cfd0;color:#b02a37}
    .row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
    .input-uhs{width:100%;padding:8px 10px;border:1px solid #cfd6dd;border-radius:4px;
      font-size:13px;background:#fff;color:#393939}
    .input-uhs:focus{outline:none;border-color:#6f42c1;
      box-shadow:0 0 0 3px rgba(111,66,193,.15)}
    /* Ícone "!" de novidades e painel da versão. */
    .hdr-left{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
    .news-btn{width:26px;height:26px;border-radius:50%;border:2px solid #d9822b;
      background:#fff7ed;color:#b45309;font-weight:800;font-size:15px;line-height:1;
      cursor:pointer;display:inline-flex;align-items:center;justify-content:center;
      padding:0;box-shadow:0 1px 3px rgba(0,0,0,.12);font-family:inherit}
    .news-btn:hover{background:#ffedd5}
    .news-pop{position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:9999;
      display:flex;align-items:flex-start;justify-content:center;padding:48px 16px}
    .news-pop[hidden]{display:none}
    .news-card{position:relative;background:#fff;width:min(560px,94vw);max-height:80vh;
      overflow:auto;border-radius:8px;box-shadow:0 14px 40px rgba(0,0,0,.35);
      padding:20px 22px;font-size:13px}
    .news-card h3{margin:0 0 4px;font-size:17px;color:#428ece;padding-right:22px}
    .news-card .ver{display:inline-block;margin-left:8px;padding:2px 9px;border-radius:999px;
      background:#eef4fb;color:#3a6a9c;font-size:11.5px;font-weight:700;vertical-align:middle}
    .news-sum{margin:8px 0 10px;color:#5b6670;font-size:12.5px;line-height:1.5}
    .news-details{margin:0}
    .news-details summary{cursor:pointer;font-weight:600;color:#428ece;font-size:12.5px;
      padding:3px 0}
    .news-details summary:hover{text-decoration:underline}
    .news-details[open] summary{margin-bottom:8px}
    .news-card ul{margin:12px 0 0 18px;padding:0;line-height:1.55}
    .news-card li{margin:0 0 7px}
    .news-ex{margin-top:14px;padding:10px 12px;background:#fff7ed;border:1px solid #fed7aa;
      border-radius:6px;color:#7c2d12;font-size:12.5px;line-height:1.5;white-space:pre-line}
    .news-shots{display:grid;gap:12px;margin-top:14px}
    .news-shots figure{margin:0;border:1px solid #e5e9ee;border-radius:6px;overflow:hidden;
      background:#fff}
    .news-shots figure.search{max-width:330px;justify-self:center}
    .news-shots img{display:block;width:100%;height:auto}
    .news-shots figcaption{padding:7px 10px;font-size:11.5px;color:#66707a;
      background:#f8f9fa;border-top:1px solid #eef1f4}
    .news-close{position:absolute;top:10px;right:12px;border:0;background:transparent;
      font-size:22px;line-height:1;cursor:pointer;color:#868e96}
    .news-close:hover{color:#495057}
    .news-foot{margin-top:14px;text-align:right}
  `;

  const HTML = `
    <div class="wrap">
      <div class="hdr">
        <div class="hdr-left">
          <button class="pill wait" id="st-pill" title="Clique para sincronizar a sessão">● Verificando sessão…</button>
          <button class="news-btn" id="news-btn" type="button"
                  title="Novidades da versão" aria-label="Novidades da versão">!</button>
        </div>
        <div class="pix">
          Se isso foi útil para você, considere me apoiar &lt;3<br>
          Programa feito por <b>Isaac</b><br>
          Chave Pix e contato para suporte: <b>(94) 99663-5669</b>
        </div>
      </div>

      <div class="news-pop" id="news-pop" hidden>
        <div class="news-card" role="dialog" aria-modal="true" aria-labelledby="news-title">
          <button class="news-close" id="news-close" type="button" title="Fechar">×</button>
          <h3 id="news-title">Novidades <span class="ver" id="news-version"></span></h3>
          <p class="news-sum">Ocupação na conferência, ver confirmação e check-ins em ordem crescente.</p>
          <details class="news-details">
            <summary>Ver todas as novidades</summary>
            <ul id="news-list"></ul>
            <div class="news-ex" id="news-example"></div>
            <div class="news-shots">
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
                <figcaption>Use as setas ‹ › ou as teclas ←/→ para trocar de UH.</figcaption>
              </figure>
              <figure class="search">
                <img data-news-img="search.png" alt="Pesquisa por UH" loading="lazy">
                <figcaption>Pesquisa: digite a UH e pressione Enter — ou clique na sugestão.</figcaption>
              </figure>
            </div>
          </details>
          <div class="news-foot">
            <button class="btn btn-primary" id="news-ok" type="button">Entendi</button>
          </div>
        </div>
      </div>

      <div class="msg" id="msg"></div>

      <div class="grid-principal">
        <!-- Coluna esquerda: check-ins -->
        <div class="card">
          <h3>Check-ins</h3>
          <div class="toolbar">
            <div class="tl">
              <button class="btn btn-primary" id="btn-buscar">Atualizar check-ins</button>
              <span class="hint" id="total">—</span>
            </div>
            <div class="tr">
              <label class="hint">Impressora
                <select id="printer"><option value="">Impressora padrão</option></select>
              </label>
            </div>
          </div>

          <div class="opts">
            <label><input type="checkbox" id="opt-ficha"> Ficha</label>
            <label><input type="checkbox" id="opt-info"> Informativos</label>
            <label>Tempo espera (s) <input type="number" id="opt-hold" min="0" step="1" value="5"></label>
            <button class="btn btn-default" id="btn-marcar">Marcar todos</button>
            <button class="btn btn-default" id="btn-desmarcar">Desmarcar todos</button>
            <span class="cnt" id="sel-count">0 selecionado(s)</span>
            <button class="btn btn-primary" id="btn-imprimir" disabled>Imprimir selecionados</button>
          </div>

          <div class="lista-topo">
            <button type="button" class="btn btn-default lista-toggle" id="btn-lista"
                    aria-expanded="false" aria-controls="lista" title="Expandir a lista de reservas">
              <span class="lista-seta" aria-hidden="true"></span><span>Reservas</span>
              <span class="lista-toggle-qtd" id="btn-lista-qtd">0</span>
            </button>
            <span class="lista-dica" id="lista-dica" hidden>lista recolhida</span>
          </div>

          <div class="lista-preview" id="lista-preview" hidden></div>

          <div id="lista" class="lista-central"><div class="vazio">Carregando check-ins…</div></div>
        </div>

        <!-- Coluna direita: previsão de café -->
        <div class="card card-cafe">
          <h3>Previsão de Café da Manhã</h3>
          <div class="row">
            <button class="btn btn-primary" id="btn-cafe">Atualizar</button>
            <button class="btn btn-default" id="btn-copiar" disabled>Copiar mensagem</button>
          </div>
          <div class="cafe" id="cafe"><div class="vazio">Carregando…</div></div>
        </div>

        <!-- Extra: informativos separados por UH (não exige reserva) -->
        <div class="card card-extra">
          <h3>Informativos separados</h3>
          <input type="text" id="info-uhs" class="input-uhs"
                 placeholder="Ex.: 101, 102, 205" autocomplete="off"
                 title="Liste as UHs separadas por vírgula">
          <div class="row" style="margin-top:10px;">
            <button type="button" class="btn btn-info" id="btn-info-imprimir" disabled>
              Imprimir informativos
            </button>
            <span class="hint" id="info-uhs-status">Nenhuma UH informada.</span>
          </div>
          <div class="hint" style="margin-top:6px;">
            Botão exclusivo: imprime apenas os informativos das UHs acima,
            sem confirmação nem ficha.
          </div>
        </div>
      </div>

      <!-- Relatórios no fundo -->
      <div class="card">
        <h3>Relatórios</h3>
        <div class="row">
          <button class="btn btn-primary" id="btn-checkin">Check-in do dia</button>
          <button class="btn btn-primary" id="btn-governanca">Governança</button>
          <button class="btn btn-primary" id="btn-camareiras">Camareiras</button>
          <label class="hint">Dias entre trocas
            <input type="number" id="dias" min="0" max="30" step="1" value="2">
          </label>
        </div>
      </div>
    </div>
  `;

  let hostCentral = null;
  let _aguardandoAbertura = false;   // abrir/reabrir → recarrega os dados

  /* Chamado sempre que a rota é (re)aberta pelo utilizador: além de desenhar,
     dispara o carregamento automático de check-ins e previsão de café. */
  function ativarRota() {
    _aguardandoAbertura = true;
    renderCentral();
  }

  function renderCentral() {
    marcarItemAtivo(true);
    const ca = document.querySelector("#conteudo-ajax");
    if (!ca) return;

    const t = document.querySelector("#titulo-conteudo");
    if (t) t.textContent = TITULO;

    if (!hostCentral) criarHost();
    if (!ca.contains(hostCentral)) {
      ca.innerHTML = "";
      ca.appendChild(hostCentral);
    }

    if (_aguardandoAbertura && hostCentral &&
        typeof hostCentral.__atualizarTudo === "function") {
      _aguardandoAbertura = false;
      hostCentral.__atualizarTudo();
    }
  }

  function criarHost() {
    hostCentral = document.createElement("div");
    hostCentral.id = "ext-central-host";
    hostCentral.style.display = "block";
    const sh = hostCentral.attachShadow({ mode: "open" });
    sh.innerHTML = "<style>" + CSS + "</style>" + HTML;
    ligar(sh);
  }

  /* ============================================================
     Lógica da página
     ============================================================ */
  let reservasCache = [];
  let previsaoCache = null;

  function ligar(sh) {
    const $ = (id) => sh.getElementById(id);

    /* ---------- feedback ---------- */
    function msg(texto, erro) {
      const el = $("msg");
      el.className = "msg show" + (erro ? " erro" : "");
      el.textContent = texto || "";
    }

    /* ---------- novidades da versão ---------- */
    const newsPop = $("news-pop");
    const newsBtn = $("news-btn");
    if (newsPop && newsBtn) {
      $("news-version").textContent = "v" + versaoExtensao();
      const listaNews = $("news-list");
      NOVIDADES.forEach((item) => {
        const li = document.createElement("li");
        li.textContent = item;
        listaNews.appendChild(li);
      });
      $("news-example").textContent = NOVIDADES_EXEMPLO;
      sh.querySelectorAll("[data-news-img]").forEach((img) => {
        const src = urlNovidade(img.dataset.newsImg);
        if (src) img.src = src;
      });

      const fecharNews = () => { newsPop.hidden = true; };
      newsBtn.addEventListener("click", () => {
        newsPop.hidden = !newsPop.hidden;
      });
      $("news-close").addEventListener("click", fecharNews);
      $("news-ok").addEventListener("click", fecharNews);
      newsPop.addEventListener("click", (e) => {
        if (e.target === newsPop) fecharNews();
      });
      sh.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && !newsPop.hidden) {
          e.preventDefault();
          e.stopPropagation();
          fecharNews();
        }
      }, true);
    }

    /* ---------- preferências ---------- */
    function carregarPrefs() {
      let cfg = {};
      try { cfg = JSON.parse(localStorage.getItem(PREF_KEY) || "{}") || {}; } catch (_) {}
      if (cfg.printer) {
        const sel = $("printer");
        if ([...sel.options].some(o => o.value === cfg.printer)) sel.value = cfg.printer;
      }
      if (cfg.hold !== undefined && cfg.hold !== null) $("opt-hold").value = cfg.hold;
      if (cfg.ficha) $("opt-ficha").checked = true;
      if (cfg.info) $("opt-info").checked = true;
    }
    function salvarPrefs() {
      try {
        localStorage.setItem(PREF_KEY, JSON.stringify({
          printer: $("printer").value || "",
          hold: parseInt($("opt-hold").value, 10) || 0,
          ficha: $("opt-ficha").checked,
          info: $("opt-info").checked
        }));
      } catch (_) {}
    }

    /* ---------- sessão (silenciosa) ---------- */
    async function atualizarStatus() {
      const pill = $("st-pill");
      try {
        const s = await api("/api/session/status");
        if (s && s.connected) {
          pill.className = "pill ok";
          pill.textContent = "● Sessão conectada";
          pill.title = "Sessão do Desbravador sincronizada com a Central de Impressões";
        } else {
          pill.className = "pill wait";
          pill.textContent = "● Sincronizando sessão…";
          pill.title = "Clique para sincronizar novamente";
        }
      } catch (e) {
        pill.className = "pill bad";
        pill.textContent = "● Central de Impressões não está aberta";
        pill.title = "A sessão conecta sozinha assim que a Central estiver aberta";
      }
    }

    // Conecta sem incomodar: não há botão "conectar" para carregar.
    async function sincronizarAgora(silencioso) {
      const pill = $("st-pill");
      if (!silencioso) {
        pill.className = "pill wait";
        pill.textContent = "● Sincronizando sessão…";
      }
      const r = await garantirSessao();
      if (!r.ok) {
        pill.className = "pill bad";
        pill.textContent = "● Central de Impressões não está aberta";
        pill.title = r.erro || "";
        return r;
      }
      await atualizarStatus();
      return r;
    }

    /* Abrir a página = recarregar os dados (check-ins + previsão de café). */
    let _ultimaAtualizacao = 0;
    async function atualizarTudo() {
      if (Date.now() - _ultimaAtualizacao < 1500) return;   // evita duplo arranque
      _ultimaAtualizacao = Date.now();
      await sincronizarAgora(true);   // sessão fresca, em silêncio
      buscar();                       // cada um reporta os seus próprios erros
      atualizarCafe();
    }
    if (hostCentral) hostCentral.__atualizarTudo = atualizarTudo;

    /* ---------- impressoras ---------- */
    async function carregarImpressoras() {
      const sel = $("printer");
      try {
        const d = await api("/api/printers");
        if (d && d.ok) {
          sel.innerHTML = '<option value="">Impressora padrão</option>' +
            (d.printers || []).map(n => '<option value="' + String(n).replace(/"/g, "&quot;") + '">' + n + "</option>").join("");
        }
      } catch (_) { /* sem impressoras: segue com a padrão */ }
      carregarPrefs();
    }

    /* ---------- reservas ---------- */
    // Recolhe apenas a lista de reservas: o resto do cartão (Ficha, tempo de
    // espera, "Marcar todos", "Imprimir selecionados") continua sempre visível.
    // Abre SEMPRE recolhida — a lista completa só ocupa espaço se o utilizador
    // a quiser ver (o estado não é persistido: cada abertura começa recolhida).
    let listaRecolhida = true;

    function aplicarLista() {
      const lista = $("lista");
      const btn = $("btn-lista");
      if (!lista || !btn) return;
      lista.classList.toggle("recolhida", listaRecolhida);
      $("lista-preview").hidden = !listaRecolhida;
      $("lista-dica").hidden = !listaRecolhida;
      btn.setAttribute("aria-expanded", String(!listaRecolhida));
      btn.title = listaRecolhida ? "Expandir a lista de reservas" : "Recolher a lista de reservas";
    }

    /* ---------- informativos separados (UHs avulsas) ----------
       O bloco "Informativos separados" aceita uma lista de UHs (101, 102…)
       independente das reservas. É impresso pelo mesmo botão único. */
    function lerUhsInformativos() {
      const el = $("info-uhs");
      const bruto = el ? el.value : "";
      const vistos = new Set();
      const out = [];
      bruto.split(/[,;\s]+/).forEach(t => {
        const s = t.trim();
        if (!s) return;
        const digitos = s.replace(/\D/g, "");
        if (!digitos) return;
        const chave = digitos.replace(/^0+/, "") || "0";
        if (vistos.has(chave)) return;
        vistos.add(chave);
        out.push(digitos);
      });
      return out;
    }

    function atualizarStatusInformativos() {
      const el = $("info-uhs-status");
      if (!el) return;
      const uhs = lerUhsInformativos();
      el.textContent = uhs.length
        ? uhs.length + " UH(s): " + uhs.join(", ")
        : "Nenhuma UH informada.";
    }

    function atualizarContadores() {
      // Os dois marcadores são independentes: o principal imprime a reserva
      // normalmente; o "Só informativo" imprime apenas o informativo. A
      // seleção para efeitos do botão principal é a UNIÃO dos dois (sem
      // duplicar). O botão exclusivo de informativos depende só do campo.
      const marcadas = [...sh.querySelectorAll('input[name="reservaSelecionada"]:checked')].map(i => i.value);
      const soInfoIds = [...sh.querySelectorAll(".chk-so-info:checked")].map(i => i.value);
      const selecionadas = new Set([...marcadas, ...soInfoIds]);
      const uhsInfo = lerUhsInformativos();
      atualizarStatusInformativos();
      const tot = sh.querySelectorAll('input[name="reservaSelecionada"]').length;
      $("sel-count").textContent = selecionadas.size + " selecionado(s)" +
        (soInfoIds.length ? " · " + soInfoIds.length + " só informativo" : "");
      $("btn-imprimir").disabled = selecionadas.size === 0;
      const btnInfo = $("btn-info-imprimir");
      if (btnInfo) btnInfo.disabled = uhsInfo.length === 0;
      if (tot) $("total").textContent = tot + " apartamento(s)";

      // mantém a prévia horizontal (visível com a lista recolhida) em sincronia
      sh.querySelectorAll(".lista-chip[data-id]").forEach(c => {
        const chk = sh.querySelector('input[name="reservaSelecionada"][value="' + c.dataset.id + '"]');
        const info = sh.querySelector('.chk-so-info[value="' + c.dataset.id + '"]');
        const marcada = !!chk && chk.checked;
        const soInformativo = !!info && info.checked;
        c.classList.toggle("sel", marcada || soInformativo);
        c.classList.toggle("info", soInformativo);
      });
    }

    function renderReservas(reservas) {
      const box = $("lista");
      if (!reservas.length) {
        box.innerHTML = '<div class="vazio">Nenhum check-in encontrado.</div>';
        $("btn-lista-qtd").textContent = "0";
        $("lista-preview").innerHTML = "";
        atualizarContadores();
        return;
      }
      box.innerHTML = '<div class="lista">' + reservas.map(x =>
        '<div class="reserva" data-id="' + x.id + '">' +
          '<label class="reserva-main">' +
            '<input type="checkbox" name="reservaSelecionada" value="' + x.id + '">' +
            '<span><span class="rid">Reserva #' + x.id + "</span>" +
            '<div class="qs">Quartos: ' + ((x.quartos && x.quartos.length) ? x.quartos.join(", ") : "não informado") + "</div></span>" +
          "</label>" +
          '<div class="reserva-acoes">' +
            '<label class="reserva-so-info" title="Imprimir apenas o informativo desta reserva/grupo (sem confirmação nem ficha)">' +
              '<input type="checkbox" class="chk-so-info" value="' + x.id + '">' +
              "<span>Só informativo</span>" +
            "</label>" +
            '<a class="reserva-confirmacao" href="/#/confirmacaoReserva/?idReserva=' +
              encodeURIComponent(String(x.id)) + '" target="_blank" rel="noopener noreferrer"' +
              ' title="Abrir a confirmação de reserva em uma nova guia"' +
              ' aria-label="Ver confirmação da reserva ' + x.id + ' em uma nova guia">' +
              "Ver confirmação ↗</a>" +
          "</div>" +
        "</div>"
      ).join("") + "</div>";

      // prévia horizontal: no máximo 3 UHs, com "…" a indicar que há mais
      const LIMITE_PREVIA = 3;
      $("btn-lista-qtd").textContent = String(reservas.length);
      const previa = reservas.slice(0, LIMITE_PREVIA).map(x =>
        '<span class="lista-chip" data-id="' + x.id + '">#' + x.id + " · <b>" +
        ((x.quartos && x.quartos.length) ? x.quartos.join(", ") : "—") + "</b></span>"
      );
      if (reservas.length > LIMITE_PREVIA) {
        const restantes = reservas.length - LIMITE_PREVIA;
        previa.push('<span class="lista-mais" title="mais ' + restantes +
          (restantes === 1 ? " reserva" : " reservas") + '">…</span>');
      }
      $("lista-preview").innerHTML = previa.join("");

      // Marcadores individuais e independentes:
      //  - principal -> impressão normal (confirmação + opções);
      //  - "Só informativo" -> apenas o informativo, sem confirmação nem ficha.
      // Se os dois estiverem marcados, o "Só informativo" tem prioridade.
      box.querySelectorAll('input[name="reservaSelecionada"]').forEach(i =>
        i.addEventListener("change", atualizarContadores));

      box.querySelectorAll(".chk-so-info").forEach(i =>
        i.addEventListener("change", () => {
          const row = i.closest(".reserva");
          if (row) {
            row.classList.toggle("so-info-ativa", i.checked);
            i.closest(".reserva-so-info")?.classList.toggle("ativa", i.checked);
          }
          atualizarContadores();
        }));

      atualizarContadores();
    }

    async function buscar() {
      const btn = $("btn-buscar");
      btn.disabled = true;
      const orig = btn.textContent;
      btn.textContent = "Buscando…";
      msg("Buscando check-ins no Desbravador…");
      try {
        await garantirSessao();     // sessão fresca antes de pedir dados
        const d = await api("/api/reservas", { method: "POST" });
        if (!d || !d.ok) throw new Error((d && d.error) || "Erro ao listar reservas.");
        reservasCache = d.reservas || [];
        renderReservas(reservasCache);
        msg((d.count || 0) + " reserva(s) encontrada(s).");
      } catch (e) {
        reservasCache = [];
        $("lista").innerHTML = '<div class="vazio">Falha ao buscar check-ins.</div>';
        atualizarContadores();
        msg("Erro: " + e.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = orig;
      }
    }

    async function imprimirSelecionados() {
      // União dos dois marcadores independentes (principal + só informativo).
      const marcadas = [...sh.querySelectorAll('input[name="reservaSelecionada"]:checked')].map(i => i.value);
      const soInfo = new Set([...sh.querySelectorAll(".chk-so-info:checked")].map(i => i.value));
      const ids = [...new Set([...marcadas, ...soInfo])];
      if (!ids.length) { msg("Selecione ao menos um apartamento para imprimir.", true); return; }

      // Separa as reservas marcadas como "Só informativo" das restantes.
      // O backend só aceita um conjunto de opções por pedido, por isso as
      // reservas "só informativo" seguem num segundo pedido, com confirmação
      // e ficha desligadas. Assim a API do app não precisa de mudar.
      // Quem tem os dois marcadores vai apenas no lote "só informativo".
      const normais = ids.filter(id => !soInfo.has(id));
      const somenteInfo = ids.filter(id => soInfo.has(id));

      const btn = $("btn-imprimir");
      btn.disabled = true;
      const orig = btn.textContent;
      btn.textContent = "Imprimindo…";
      msg("Imprimindo " + ids.length + " apartamento(s)…" +
        (somenteInfo.length ? "\n" + somenteInfo.length + " apenas com informativo." : ""));
      salvarPrefs();

      const printer = $("printer").value || "";
      const acumulado = { count: 0, printed: [], errors: [] };

      async function imprimirGrupo(lista, settings) {
        if (!lista.length) return;
        try {
          const d = await api("/api/imprimir-lote", {
            method: "POST",
            body: Object.assign({ ids: lista, printer }, settings)
          });
          if (d) {
            acumulado.count += d.count || 0;
            if (Array.isArray(d.printed)) acumulado.printed.push(...d.printed);
            if (Array.isArray(d.errors)) acumulado.errors.push(...d.errors);
          }
        } catch (e) {
          acumulado.errors.push({ id: lista.join(","), error: e.message });
        }
      }

      try {
        // 1) Impressão normal (confirmação + ficha/informativos conforme opções)
        await imprimirGrupo(normais, {
          print_confirmation: true,
          print_ficha: $("opt-ficha").checked,
          print_informativos: $("opt-info").checked,
          print_hold_seconds: parseInt($("opt-hold").value, 10) || 0,
          separar_grupo: uiPrefs.separarGrupo === true
        });

        // 2) Só informativo (sem confirmação, sem ficha)
        await imprimirGrupo(somenteInfo, {
          print_confirmation: false,
          print_ficha: false,
          print_informativos: true,
          print_hold_seconds: 0
        });

        const linhas = ["Impressão concluída para " + acumulado.count + " apartamento(s)."];
        if (somenteInfo.length) {
          linhas.push("Só informativo: " + somenteInfo.map(id => "#" + id).join(", "));
        }
        if (acumulado.printed.length) {
          linhas.push("Reservas: " + acumulado.printed.map(x => "#" + x.reserva_id).join(", "));
        }
        if (acumulado.errors.length) {
          linhas.push("Falhas: " + acumulado.errors.map(x => "#" + x.id + " (" + x.error + ")").join(" | "));
          msg(linhas.join("\n"), true);
        } else {
          msg(linhas.join("\n"));
        }
      } catch (e) {
        msg("Erro ao imprimir: " + e.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = orig;
        atualizarContadores();
      }
    }

    /* Botão exclusivo do bloco "Informativos separados": imprime apenas os
       informativos das UHs indicadas, sem tocar nas reservas. */
    async function imprimirInformativosSeparados() {
      const uhs = lerUhsInformativos();
      if (!uhs.length) {
        msg("Informe ao menos uma UH em “Informativos separados”.", true);
        return;
      }

      const btn = $("btn-info-imprimir");
      const orig = btn ? btn.textContent : "";
      if (btn) { btn.disabled = true; btn.textContent = "Imprimindo…"; }
      msg("Imprimindo informativos separados… " + uhs.join(", "));

      let erros = [];
      try {
        const d = await api("/api/imprimir-informativos", {
          method: "POST",
          body: { uhs, printer: $("printer").value || "" }
        });
        const impressos = (d && Array.isArray(d.printed)) ? d.printed : [];
        erros = (d && Array.isArray(d.errors)) ? d.errors : [];

        const linhas = [];
        if (impressos.length) {
          linhas.push("Informativos separados: " + impressos.length + " UH(s) — " +
            impressos.join(", ") + ".");
        }
        if (!linhas.length) linhas.push("Nenhum informativo impresso.");
        if (erros.length) {
          linhas.push("Falhas: " + erros.map(x => "UH " + (x.uh || "?") +
            " (" + x.error + ")").join(" | "));
          msg(linhas.join("\n"), true);
        } else {
          msg(linhas.join("\n"));
        }

        // Limpa a lista quando tudo correu bem. Em caso de falha parcial, deixa
        // só as UHs que falharam para o utilizador tentar de novo sem repetir
        // as que já saíram.
        if (erros.length) {
          const falhas = [...new Set(erros
            .map(x => String((x && x.uh) || "").replace(/\D/g, ""))
            .filter(Boolean))];
          if (falhas.length) $("info-uhs").value = falhas.join(", ");
        } else {
          $("info-uhs").value = "";
        }
      } catch (e) {
        msg("Erro ao imprimir informativos separados: " + e.message, true);
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = orig; }
        atualizarContadores();
      }
    }

    /* ---------- relatórios ---------- */
    async function acaoRelatorio(btn, texto, path, body) {
      const orig = btn.textContent;
      btn.disabled = true;
      btn.textContent = "Imprimindo…";
      msg(texto + "…");
      try {
        const d = await api(path, { method: "POST", body });
        if (!d || !d.ok) throw new Error((d && d.error) || "Falha ao imprimir.");
        msg("Impressão concluída: " + texto + "." + (d.data ? "\nData: " + d.data : "") +
            (d.andares ? "\nAndares: " + d.andares.join(", ") : ""));
      } catch (e) {
        msg("Erro: " + e.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = orig;
      }
    }

    /* ---------- previsão de café ---------- */
    function renderPrevisao(d) {
      $("cafe").innerHTML =
        '<div class="box"><div class="rot">UH\'s ocupadas hoje</div><div class="val">' + d.uh_atual + "</div></div>" +
        '<div class="box"><div class="rot">Hóspedes na casa</div><div class="val">' + d.pax_atual + "</div></div>" +
        '<div class="box"><div class="rot">Check-in</div><div class="val">' + d.checkin_uh + " UH | " + d.checkin_pax + " PAX</div></div>" +
        '<div class="box"><div class="rot">Check-out previsto</div><div class="val">' + d.checkout_uh + " UH | " + d.checkout_pax + " PAX</div></div>" +
        '<div class="box full"><div class="rot">Café da manhã para amanhã</div><div class="val">' + d.uh_amanha + " UHs | " + d.pax_amanha + " PAX</div></div>";
      $("btn-copiar").disabled = false;
    }

    async function atualizarCafe() {
      const btn = $("btn-cafe");
      const orig = btn.textContent;
      btn.disabled = true;
      btn.textContent = "Consultando…";
      $("cafe").innerHTML = '<div class="vazio">Consultando Desbravador…</div>';
      msg("Calculando previsão de café…");
      try {
        const d = await api("/api/previsao-cafe");
        if (!d || !d.ok) throw new Error((d && d.error) || "Falha na previsão.");
        previsaoCache = d;
        renderPrevisao(d);
        msg("Previsão atualizada: " + d.uh_amanha + " UHs | " + d.pax_amanha + " PAX para o café de amanhã.");
      } catch (e) {
        previsaoCache = null;
        $("btn-copiar").disabled = true;
        $("cafe").innerHTML = '<div class="vazio">Erro ao consultar a previsão.</div>';
        msg("Erro: " + e.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = orig;
      }
    }

    async function copiarCafe() {
      if (!previsaoCache) { msg("Atualize a previsão antes de copiar.", true); return; }
      const d = previsaoCache;
      const p = String(d.data || "").split("/");
      let amanha = "";
      if (p.length === 3) {
        const dt = new Date(Number(p[2]), Number(p[1]) - 1, Number(p[0]));
        dt.setDate(dt.getDate() + 1);
        amanha = String(dt.getDate()).padStart(2, "0") + "/" +
                 String(dt.getMonth() + 1).padStart(2, "0") + "/" + dt.getFullYear();
      }
      const texto =
"Bom dia!\n" +
"📊 Atualização do dia " + d.data + ":\n" +
"- 🛌 " + d.uh_atual + " UH's ocupadas\n" +
"- 👥 Total de hóspedes (PAX): " + d.pax_atual + "\n" +
"🔁 Movimentações do dia:\n\n" +
"📈 Check-in: " + String(d.checkin_uh).padStart(2, "0") + " UH's | " + d.checkin_pax + " Pax\n" +
"- \n- \n" +
"📉 Check-out previsto: " + String(d.checkout_uh).padStart(2, "0") + " UH's | " + d.checkout_pax + " Pax\n" +
"- \n- \n" +
"🍽️ Café da manhã para amanhã (" + amanha + ")\n- 🌄\n\n" +
d.uh_amanha + " UHs | pax " + d.pax_amanha;

      try {
        await navigator.clipboard.writeText(texto);
        const btn = $("btn-copiar");
        const orig = btn.textContent;
        btn.textContent = "Copiado!";
        btn.disabled = true;
        setTimeout(() => { btn.textContent = orig; btn.disabled = false; }, 1600);
      } catch (e) {
        msg("Não foi possível copiar: " + e.message, true);
      }
    }

    /* ---------- eventos ---------- */
    $("st-pill").addEventListener("click", () => sincronizarAgora(false));
    $("btn-buscar").addEventListener("click", buscar);
    $("btn-marcar").addEventListener("click", () => {
      sh.querySelectorAll('input[name="reservaSelecionada"]').forEach(i => i.checked = true);
      atualizarContadores();
    });
    $("btn-desmarcar").addEventListener("click", () => {
      sh.querySelectorAll('input[name="reservaSelecionada"]').forEach(i => i.checked = false);
      // "Desmarcar todos" também limpa o segundo checkbox ("Só informativo"),
      // senão sobrava uma linha marcada para informativo sem reserva selecionada.
      sh.querySelectorAll(".chk-so-info").forEach(i => i.checked = false);
      sh.querySelectorAll(".reserva.so-info-ativa").forEach(r => r.classList.remove("so-info-ativa"));
      sh.querySelectorAll(".reserva-so-info.ativa").forEach(l => l.classList.remove("ativa"));
      atualizarContadores();
    });
    $("btn-imprimir").addEventListener("click", imprimirSelecionados);
    const btnImprimirInfo = $("btn-info-imprimir");
    if (btnImprimirInfo) btnImprimirInfo.addEventListener("click", imprimirInformativosSeparados);
    $("btn-lista").addEventListener("click", () => {
      listaRecolhida = !listaRecolhida;
      aplicarLista();
    });
    aplicarLista();
    const diasEntreTrocas = () => parseInt($("dias").value, 10) || 2;
    $("btn-checkin").addEventListener("click", (e) =>
      acaoRelatorio(e.currentTarget, "Relatório de Check-in do dia", "/api/relatorio/checkin", {}));
    $("btn-governanca").addEventListener("click", (e) =>
      acaoRelatorio(e.currentTarget, "Relatório de Governança", "/api/relatorio/governanca",
        { dias_entre_trocas: diasEntreTrocas() }));
    $("btn-camareiras").addEventListener("click", (e) =>
      acaoRelatorio(e.currentTarget, "Relatórios das Camareiras", "/api/relatorio/camareiras",
        { dias_entre_trocas: diasEntreTrocas() }));
    $("btn-cafe").addEventListener("click", atualizarCafe);
    $("btn-copiar").addEventListener("click", copiarCafe);
    ["printer", "opt-hold", "opt-ficha", "opt-info"].forEach(id =>
      $(id).addEventListener("change", salvarPrefs));
    const infoUhs = $("info-uhs");
    if (infoUhs) infoUhs.addEventListener("input", atualizarContadores);

    /* ---------- arranque da página ---------- */
    carregarImpressoras();
    atualizarTudo();   // abre já com check-ins e café carregados

    // Exposto para o intervalo de sincronização de sessão (fora do Shadow)
    if (hostCentral) hostCentral.__atualizarStatus = atualizarStatus;
  }

  /* ------------------------------------------------------------
     4. Boot
     ------------------------------------------------------------ */
  function debounce(fn, ms) {
    let t = null;
    return () => { clearTimeout(t); t = setTimeout(fn, ms); };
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

  function aplicarPrefCentral() {
    if (uiPrefs.mostrarCentral) injetarMenuItem();
    else document.getElementById("ext-central-item")?.remove();
  }

  function configurarPreferenciasUI() {
    carregarUIPrefs().then(aplicarPrefCentral);
    try {
      chrome.storage.onChanged?.addListener?.((changes, area) => {
        if (area !== "local" || !changes[UI_PREFS_KEY]) return;
        uiPrefs = { ...UI_PREFS_PADRAO, ...(changes[UI_PREFS_KEY].newValue || {}) };
        aplicarPrefCentral();
      });
    } catch (_) {}
  }

  function iniciar() {
    log("boot", location.href);
    injetarMenuItem();
    configurarPreferenciasUI();

    // O SPA recria a barra lateral ao trocar de módulo → re-injeta.
    const obs = new MutationObserver(debounce(() => {
      injetarMenuItem();
      if (rotaAtiva()) renderCentral();   // se o SPA limpar a área, redesene
    }, 200));
    try { obs.observe(document.documentElement, { childList: true, subtree: true }); } catch (_) {}

    [600, 1500, 3000].forEach(t => setTimeout(injetarMenuItem, t));

    // Reabertura directa na rota (reload / F5)
    let pend = false;
    try { pend = sessionStorage.getItem(PEND_KEY) === "1"; sessionStorage.removeItem(PEND_KEY); } catch (_) {}
    if (pend) {
      setTimeout(() => {
        try { history.pushState({ extCentral: true }, "", location.pathname + location.search + HASH); } catch (_) {}
        ativarRota();
      }, 900);
    }

    // Sessão: sincroniza sozinha ao abrir, ao voltar ao separador e a cada
    // 10 min. O background reenvia sempre que um cookie muda, por isso o
    // utilizador nunca precisa de fazer nada.
    setTimeout(() => { garantirSessao().then(atualizarStatusSeAberto); }, 1200);
    setInterval(() => { garantirSessao().then(atualizarStatusSeAberto); }, 10 * 60 * 1000);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) garantirSessao().then(atualizarStatusSeAberto);
    });
  }

  function atualizarStatusSeAberto() {
    if (hostCentral && typeof hostCentral.__atualizarStatus === "function") {
      hostCentral.__atualizarStatus();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", iniciar);
  } else {
    iniciar();
  }
})();
