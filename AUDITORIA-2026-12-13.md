# Auditoria — Central do Recepcionista

**Data da auditoria:** 2026-12-13  
**Versão auditada:** **2.4.0** (`CRM-LIKE_conference/desbravador-conferencia/manifest.json`)  
**Release publicada:** **v2.4.0** — commit `591bf1b`  
**Branch de correções:** `fix/audit-p0`  
**Status:** 3 correções iniciais aplicadas na branch (não commitadas); restante pendente.

## Versão atual (importante)

| Item | Valor |
|---|---|
| Versão da extensão (fonte) | **2.4.0** |
| Tag/release publicada | **v2.4.0** |
| Commit da release | `591bf1b` |
| Branch de trabalho | `fix/audit-p0` |
| `installer/generated/version.txt` | `2.1.7` — **desatualizado** (achado P0-14/P2-12) |
| `installer/generated/build-state.json` | `2.1.7` — **desatualizado** (achado P0-14) |
| App instalado nesta máquina | reporta `2.1.7` por causa do `version.txt` antigo; a release publicada é 2.4.0 |

> O arquivo `AUDITORIA-2026-12-13.md` é um documento de trabalho. Ele não deve ser incluído na release sem revisão.

---

# Resumo executivo

A auditoria cobriu extensão (conferência/mapa, sidebar/impressão, Central/mensageria), `app.py`/impressão/checkout, instalador/updater/release, segurança e regressões da 2.4.0. Foram usados 5 subagentes na primeira onda, 4 na segunda e testes em runtime no navegador integrado.

Os riscos mais graves são:

1. **Chave privada de assinatura da extensão e `conferencia.json` operacional versionados em repositório público** (P0-01).
2. **Diretório de instalação gravável por usuários + tarefa agendada elevada** (P0-02).
3. **API local sem autenticação com CORS `*`** (P0-03).
4. **Cookies do Desbravador enviados a qualquer serviço local que responda 200** (P0-04).
5. **Extrato de login/erro HTTP 200 tratado como “0 itens, ok” e apagando conferências** (P0-06).
6. **Ciclo de vida dos modais sem singleton/teardown, causando janelas duplicadas e listeners órfãos** (P0-08; confirmado em runtime).
7. **“Salvar” do lançamento com falso sucesso e risco de POST duplicado** (P0-09).
8. **Sessão “conectada” falsa; Central mostra 0 reservas em vez de erro** (P0-12; confirmado em runtime).

**Contagem aproximada:** 15 P0, 24 P1, 30 P2, 5 P3.

Legenda de status:

- `[ ]` pendente
- `[~]` parcialmente aplicado
- `[x]` aplicado na branch `fix/audit-p0`
- **Origem:** `runtime` = reproduzido no navegador/app; `código` = confirmado por leitura; `condicional` = depende do formato/dados do PMS.

---

# Correções já aplicadas nesta branch

- [x] **AUD-P0-06a — Validação de extrato:** `content.js` agora exige `#extrato-contas` ou `.extrato-div-comandas` e rejeita `r.redirected`. Testado com página de login falsa retornando HTTP 200: exibiu erro e não salvou. UH 101 real continua abrindo normalmente.
- [x] **AUD-P0-13a — `static/` no pacote:** `Central_Recepcionist_conf_plus_printer.spec` agora inclui `('static', 'static')`. Falta rebuild e smoke test.
- [x] **AUD-P1-24 — Boot de `/conferencia`:** removido o bloco morto de `#modal-recarregar`/`_carregarExtrato` em `static/conferencia.js`; `carregar()` volta a executar. Falta teste no build empacotado.

Nenhuma dessas alterações foi commitada nem publicada.

---

# P0 — Críticos (segurança, perda de dados, bloqueios de release)

## AUD-P0-01 — Chave privada e dados operacionais no repositório público

- [ ] Rotacionar chave/ID
- [ ] Purgar histórico/forks
- [ ] Remover `conferencia.json` do tracking
- [ ] Repo privado/secret scanning

**Onde:** `installer/keys/central_recepcao.pem:1`; `conferencia.json`; `.gitignore`.  
**Origem:** código + verificação no repositório público.  
**Evidência:** chave PKCS#8 privada (`-----BEGIN PRIVATE KEY-----`), rastreada desde `f7d1865`; repositório público; `conferencia.json` contém UH, IDs de lançamentos, status e observações.  
**Causa/impacto:** qualquer pessoa pode assinar um CRX para o ID fixo `anllminopjfbhojkjhcecjfeflojeiji`. Com `{app}\crx` gravável (P0-02), isso vira execução de código com a sessão do PMS. O JSON expõe operação do hotel.  
**Correção proposta:**
1. Tratar a chave como comprometida.
2. Gerar nova chave fora do repositório e novo ID de extensão.
3. Atualizar a política do Chrome e remover a extensão antiga das máquinas.
4. Purgar a chave e o `conferencia.json` do histórico e orientar forks.
5. Mover a chave para secret de CI, sem fallback local.
6. Adicionar `installer/keys/`, `conferencia.json` e artefatos gerados ao `.gitignore`.
7. Considerar tornar o repositório privado e ativar secret scanning.
8. Enquanto a rotação não ocorre: bloquear `{app}\crx` para administradores e remover o `conferencia.json` do tracking.
**Aceite:** repo sem chave/dados; CI assina com secret; extensão antiga removida por política; `icacls` mostra `crx` somente leitura para usuários.

## AUD-P0-02 — Diretório gravável + tarefa elevada (LPE)

- [ ] ACLs
- [ ] `runasoriginaluser`
- [ ] Download seguro
- [ ] Smoke test de ACL

**Onde:** `installer/CentralRecepcionista.iss:55-61,99-108`; `installer/updater_task.ps1:21-30`; `updater/updater.py:146-157,337-339`.  
**Origem:** código + ACLs da instalação viva.  
**Evidência:** `BUILTIN\Usuários:(OI)(CI)(M)` em `{app}`, updater e `version.txt`; tarefa `RunLevel=Highest`; updater executa launcher/instalador de caminhos graváveis.  
**Impacto:** qualquer usuário local substitui o updater/launcher/CRX ou `version.txt`; no próximo logon a tarefa executa o binário trocado como administrador. O instalador baixado em pasta gravável abre TOCTOU após o hash.  
**Correção proposta:**
1. Binários em `Program Files` (admin/SYSTEM write; Users read+execute).
2. `conferencia.json`/logs em `%ProgramData%\CentralRecepcionista\data` com `Users:(M)` somente nessa subpasta.
3. `{app}\crx` e `{app}\extension` read-only para usuários.
4. `[Run]` com `runasoriginaluser` para launcher/updater; não executar instalador baixado de pasta gravável.
5. Download para diretório admin-only; validar SHA antes e depois de mover.
6. Smoke test com `icacls` e execução do updater.
**Aceite:** usuário padrão não consegue substituir binários/crx; updater continua elevado por tarefa; app imprime com impressoras do usuário.

## AUD-P0-03 — API local sem autenticação + CORS `*`

- [ ] Token por instalação
- [ ] Allowlist de origem
- [ ] Remover CORS `*`
- [ ] Desativar debug/teste
- [ ] Limites de tamanho

**Onde:** `app.py:40-48,2072-2078`; endpoints de sessão, conferência, mapa, extratos e impressão.  
**Origem:** código + resposta HTTP viva com `Access-Control-Allow-Origin: *`.  
**Impacto:** qualquer página/processo local lê hóspedes, apaga `conferencia.json`, troca a sessão do PMS ou dispara impressão. `/api/teste-*` e debug vão no build; sem `MAX_CONTENT_LENGTH`.  
**Correção proposta:**
1. Token aleatório por instalação, gravado em config user-only e enviado pelo background.
2. Validar `Origin`/`Host`; permitir apenas `chrome-extension://<id>` e as origens necessárias.
3. Remover `Access-Control-Allow-Origin: *`; manter `127.0.0.1`.
4. Desativar `/api/teste-*` e `/api/debug/*` em build congelado.
5. `MAX_CONTENT_LENGTH`, limites de base64/PDF e validação de schema em todas as rotas.
**Aceite:** requisição de origem arbitrária sem token recebe 401/403; extensão continua funcionando; endpoints de debug retornam 404 no exe.

## AUD-P0-04 — Cookies para qualquer serviço que responda 200

- [ ] Handshake de identidade
- [ ] Porta única 8000
- [ ] Ignorar `appUrl`
- [ ] Limpar `_appUrl` em falha

**Onde:** `background.js:11-54,57-81,116-148`; `content.js:2228-2230,2249-2250,2561-2565`.  
**Origem:** código + runtime (content fixa 8001; app em 8000).  
**Impacto:** um processo local que ocupe 8000/5000/8001 recebe o cookie jar completo (HttpOnly incluído); `_appUrl` envenenado é reutilizado.  
**Correção proposta:**
1. `/api/session/status` responde `{app, version, token_ok, connected}`; background exige schema + token antes de aceitar base.
2. Uma única porta 8000; remover 8001/5000 do código, mensagens e permissões.
3. Ignorar `appUrl` enviado pelo content script.
4. Limpar `_appUrl` em qualquer falha e redescobrir.
5. Nunca postar cookies antes de autenticar o app.
**Aceite:** serviço falso na porta 8000/8001 não recebe cookies; extensão encontra o app real; sync funciona após restart.

## AUD-P0-05 — Instalação silenciosa/SYSTEM e tarefa amarrada ao instalador

- [ ] Detectar sessão 0
- [ ] Registrar para usuários-alvo
- [ ] Fallback condicional

**Onde:** `installer/CentralRecepcionista.iss:99-108,215-240`; `installer/updater_task.ps1:13-23`; `BUILD.md:126-129`.  
**Origem:** código + comportamento documentado.  
**Impacto:** `/VERYSILENT` via Intune/SCCM roda o app como SYSTEM na sessão 0 (sem impressoras do usuário); a tarefa cai para SYSTEM com trigger `Interactive` que nunca dispara e o fallback é removido → nunca atualiza. Instalação feita por admin diferente da recepção registra a tarefa só para esse admin.  
**Correção proposta:**
1. Detectar sessão 0/S-1-5-18 e pular `[Run]` do app/updater.
2. Usar `runasoriginaluser` em instalação interativa elevada.
3. Registrar a tarefa para os usuários-alvo ou no primeiro launcher por usuário.
4. Não remover o atalho de fallback até validar que a tarefa funciona para a recepção.
5. Documentar contextos suportados (interativo vs MDM).
**Aceite:** install silencioso não inicia app como SYSTEM; recepção recebe update; admin diferente não sequestra a tarefa.

## AUD-P0-06 — Extrato vazio/login 200 virava “0 itens, ok” e apagava a conferência

- [x] Validação de shell + redirect (aplicado)
- [ ] Preservar estado no scan em falha
- [ ] Exigir `conta`
- [ ] Fixtures login/vazio/conta errada

**Onde:** `content.js:111-186,261-304,632,1486`.  
**Origem:** código + runtime (página de login falsa).  
**Causa:** `buscarExtrato` só verificava `r.ok`; parser sem shell virava listas vazias; `montarEstadoConferencia` gravava `total:0,status:"ok"` e sobrescrevia marcações/observações. No scan, podia deixar o mapa inteiro verde.  
**Correção proposta:**
1. [x] Validar `#extrato-contas`/`.extrato-div-comandas` e rejeitar `redirected`.
2. Preservar o estado anterior e reportar falha no scan quando o parse não for confiável.
3. Nunca gravar `ok` para zero itens sem confirmação de conta válida.
4. Fixtures de login, erro, vazio legítimo e conta errada.
**Aceite:** login 200 mostra erro e mantém estado; scan registra falha por UH; conta vazia legítima ainda pode ser salva.

## AUD-P0-07 — `chrome.storage` sem `lastError` + read-modify-write global

- [ ] Rejeitar `lastError`
- [ ] Fila/chaves por UH
- [ ] `onChanged`

**Onde:** `content.js:72-86,288-304,752-777,1487`.  
**Origem:** código.  
**Impacto:** `set` falha e o modal fecha como “salvo”; `get` falha retorna `{}` e o próximo save apaga todas as UHs; scan + modal + abas se sobrescrevem.  
**Correção proposta:**
1. `carregarConferencia`/`salvarConferencia` rejeitam em `chrome.runtime.lastError`.
2. Fila de escrita única com `get → merge → set`; ou chaves por UH (`desbravador_conferencia_v2:<uh>`).
3. `chrome.storage.onChanged` para badges/estatísticas.
4. Em falha de leitura, abortar o save; não retornar `{}`.
5. Só limpar `dirty` após sucesso confirmado.
**Aceite:** simulação de quota/erro mantém o modal aberto e não perde dados; duas abas/scan não se sobrescrevem.

## AUD-P0-08 — Ciclo de vida dos modais: singleton, cancelamento e teardown

- [ ] Singleton
- [ ] AbortController
- [ ] Teardown em toggle/watchdog
- [ ] Fechar durante loading

**Onde:** `content.js:586-594,609-651,872-895`; `main-world.js:318-338`.  
**Origem:** runtime.  
**Evidência:** duplo clique em “Conferir comandas” abre dois `#ext-conferencia-host`; duplo clique em “Lançar comandas” abre dois `.ext-lanc-overlay`; desligar/religar o Modo conferência com modal aberto e pressionar seta abre duas janelas.  
**Causa:** `abrirModalConferencia` não verifica host existente; `aplicarEstadoExtensao` remove o host sem `fechar()`; listener de teclado global não é removido; fetch sem cancelamento; `fechar` durante loading não impede o render/listener posterior.  
**Correção proposta:**
1. `let modalConferenciaAtual = null`; se existir host, focar/retornar.
2. `host.__extFechar = fechar`; toggle/watchdog chamam o teardown.
3. `AbortController` no fetch; após cada `await`, `if (fechando || !host.isConnected) return`.
4. Registrar `aoTeclar` só com host conectado e remover em `finally`.
5. Botão de fechar/Esc durante o loading.
6. Lançamento: `if (document.querySelector(".ext-lanc-overlay")) return;` + teardown único.
**Aceite:** duplo clique mantém uma janela; cancelar durante loading não salva nem deixa listener; toggle off/on + seta mantém uma janela.

## AUD-P0-09 — “Salvar” do lançamento: falso sucesso e POST duplicado

- [ ] `salvando` + `disabled`
- [ ] Validar redirect/URL/HTML
- [ ] Confirmar descarte

**Onde:** `main-world.js:127-159,493-500`.  
**Origem:** código.  
**Impacto:** página de login/validação com 200 fecha o overlay e mostra “sucesso”; `pointer-events:none` não impede Enter/repetição de disparar outro POST → lançamentos duplicados no PMS.  
**Correção proposta:**
1. `let salvando=false; btn.disabled=true`; ignorar chamadas concorrentes; reabilitar só em falha.
2. Verificar `r.redirected`, URL final, content-type/marcador de sucesso.
3. Tratar HTML/login/validação como erro; manter overlay aberto.
4. `tentarFechar()` com confirmação quando `sujo` em Esc/×/backdrop.
**Aceite:** segurar Enter gera um POST; login 200 mostra erro; Esc com dados pede confirmação.

## AUD-P0-10 — Watchdog com falso positivo e perda de conferência

- [ ] Critério canônico
- [ ] Não rodar com modal
- [ ] Save/teardown

**Onde:** `content.js:1597-1638,2863-2871`.  
**Origem:** código + runtime (listener órfão).  
**Causa:** exige `.uh-icon` em todos os cards, embora o código aceite `.conteudo-draggeable`; roda com modal aberto; desativa removendo o host sem salvar.  
**Correção proposta:**
1. Usar `estaOcupada`/fallback canônico e exigir render estável.
2. Não avaliar com modal aberto.
3. Salvar/teardown antes de desativar.
4. Não usar `.remove()` direto em hosts/overlays.
**Aceite:** mapa válido sem `.uh-icon` não desativa; modal aberto com alterações é salvo antes de desativar.

## AUD-P0-11 — Fallback de conta para `reserva` em grupos

- [ ] Exigir `conta`
- [ ] Identidade estrita

**Onde:** `content.js:200-205,583,632,1396,2446`.  
**Origem:** código/condicional.  
**Impacto:** sem `conta`, busca/imprime a conta da reserva-mestre (grupo), salva `conta:""` e a identidade vira wildcard; marcas/PDF podem ser de outro hóspede.  
**Correção proposta:**
1. Exigir `conta` em conferência/scan/impressão; nunca usar `reserva`.
2. `conferenciaPertence` estrito (conta vazia/diferente = não pertence).
3. Registrar UH como falha e seguir.
**Aceite:** UH de grupo com `conta` ausente não abre/exporta; mensagem clara; nenhum save com `conta:""`.

## AUD-P0-12 — Sessão “conectada” falsa e Central mostrando 0 em vez de erro

- [ ] Validar sessão no PMS
- [ ] 401/409
- [ ] Erro por card
- [ ] Validar JSON/content-type

**Onde:** `app.py:550,917,923-929,1727`; `central.js:428,564-568,739-755`.  
**Origem:** runtime.  
**Evidência:** `GET /api/session/status` → `connected:true,cookie_count:3`; `GET /api/mapa-uhs` → 502 “Resposta 200 mas não é JSON”; `POST /api/reservas` → 500 `Expecting value...`; `GET /api/previsao-cafe` → 500; UI mostra “Reservas 0” e erro só do café.  
**Causa:** `connected = bool(_desbravador_cookies)`; `r.json()` sem validar HTML; `/api/reservas` devolve `str(e)`; `#msg` compartilhado.  
**Correção proposta:**
1. Validar a sessão com uma chamada real ao PMS; se inválida, limpar e retornar 401/409 “sessão expirada”.
2. Validar content-type/JSON antes de parsear; mensagem genérica sem `str(e)`; logar traceback.
3. Estado de erro explícito por card; não renderizar 0 em erro.
4. Mensagens separadas por operação; erro não é sobrescrito por sucesso posterior.
**Aceite:** sessão expirada mostra “faça login novamente”; check-ins não mostram 0; café e check-ins têm erros independentes.

## AUD-P0-13 — App empacotado sem `static/`

- [x] `datas` com `static` (aplicado)
- [ ] Rebuild + smoke test

**Onde:** `Central_Recepcionist_conf_plus_printer.spec:8`; `templates/conferencia.html`; `app.py:2319-2333`.  
**Origem:** código + app vivo (`/static/conferencia.css` e `.js` 404).  
**Correção proposta:** [x] adicionar `('static','static')`; rebuild; smoke test que inicia o exe e valida `/static/conferencia.js` e `.css` com 200.  
**Aceite:** build instalado serve os dois assets; `/conferencia` carrega dados.

## AUD-P0-14 — Versão única bloqueia updates só do app

- [ ] Separar versão do app
- [ ] Comparar com última release
- [ ] Workflow/docs

**Onde:** `updater/updater.py:109-115,317-339`; `.github/workflows/release.yml:44-50`; `BUILD.md:44-46`; `installer/generated/version.txt` (2.1.7).  
**Origem:** código + arquivos.  
**Impacto:** tag nova falha se `version.txt` não subiu; reutilizar a tag faz o updater recusar a release; mudanças só do app nunca chegam.  
**Correção proposta:**
1. Versão do app separada (`app-version.txt`/metadata do exe).
2. Updater compara com a última release publicada, não com `build-state.json` local.
3. Workflow valida a tag contra a versão do app.
4. Toda release sobe a versão do app; documentar.
**Aceite:** release só do app instala; tag/versão consistentes; `version.txt` deixa de ser fonte única.

## AUD-P0-15 — Release pula o cross-check e grava artefatos antes de verificar

- [ ] Cross-check primeiro
- [ ] Saída temporária
- [ ] Sem `-SkipCrossCheck` em tags

**Onde:** `.github/workflows/release.yml:40-42`; `installer/build_installer.ps1:107-113`; `installer/build_extension.py:415-435`.  
**Origem:** código.  
**Impacto:** CRX/updates/version são sobrescritos antes da verificação; CI sempre pula; um CRX inválido pode ser publicado e falhar em todas as máquinas.  
**Correção proposta:** verificar primeiro, publicar atomicamente só após sucesso; rodar o cross-check no CI; comparar com o CRX da release anterior; remover `-SkipCrossCheck` de tags.

---

# P1 — Alto impacto

| ID | Status | Achado (local) | Origem | Causa/impacto | Correção proposta | Aceite |
|---|---|---|---|---|---|---|
| P1-01 | [ ] | Salvar ao fechar falha e fecha mesmo assim (`content.js:609-623`) | código | `catch` só loga; host é removido | manter aberto, reabilitar, retry; limpar `dirty` só após sucesso | erro de storage não fecha o modal |
| P1-02 | [ ] | Estados pré-2.4 não migrados (`content.js:10,261-283,3133-3143`) | código | sem schema; badges confiam em `status/total` antigo | `schema:2`, invalidar/reconciliar, decidir marcas antigas | UHs antigas não aparecem como conferidas sem reconciliação |
| P1-03 | [ ] | `data-faturado` nulo/desconhecido (`content.js:131,215-255,2402-2411`) | código/condicional | tri-state tratado de 3 formas; parse ≠ serialize | normalizar, modelo “desconhecido”, nunca lote, alinhar parse/serialize | itens sem atributo não são auto-marcados nem escondidos |
| P1-04 | [ ] | IDs vazios/duplicados (`content.js:121,264-268,662-664,709-711`) | condicional | chave só pelo id; `total` conta linhas, `ok` conta chaves | validar/deduplicar, chave composta, erro | status consegue chegar a `ok`; Faturada não herda check |
| P1-05 | [ ] | Filtro esconde mapa com zero ocupadas (`content.js:1815`) | código + runtime (guard normal OK) | guard exige `ocupadas>0` | `cards.length>0 && visiveis===0` + debounce | mapa nunca fica vazio pelo filtro |
| P1-06 | [ ] | Stats/impressão usam `state` cru (`content.js:2183-2197,2749-2755`) | código | duplica a regra de ocupação | usar `estaOcupada(c)` em tudo | quarto com fallback entra nos totais/impressão |
| P1-07 | [ ] | Checkout in-place deixa botões/badge/seleção (`content.js:340-348,2809-2829,3081-3116,2741`) | código/condicional | limpeza parcial; Set não limpa | remover botões/badge e seleção por conta/reserva | UH livre não tem ação nem seleção antiga |
| P1-08 | [ ] | Lançamento perde dados no Esc/backdrop (`main-world.js:350-354,446-467`) | código | confirmação só na navegação | `tentarFechar()` em todos os caminhos | Esc/×/backdrop com `sujo` pede confirmação |
| P1-09 | [ ] | Impressora selecionada ignorada (`app.py:715-745,857-863,1081,660-712,644-657`) | código | `-print-to-default`; fallback silencioso; enum local | printer em todas as chamadas, `-print-to`, falhar sem fallback, `LOCAL|CONNECTIONS` | seleção chega a ficha/informativo/relatório; falha é erro |
| P1-10 | [ ] | Matriz de quartos do check-in (`app.py:829-882`) | código | um loop para ficha/confirmação/informativo; sem guarda de `quartos=[]` | ficha/confirmação 1×; informativos por quarto; erro explícito; status por doc | 0/1/2/3 quartos sem crash/duplicata; todos informativos |
| P1-11 | [ ] | Ordenação de checkout parcial (`checkout_order.py:40,172-186,509-515,528-533,720-733,748-768`) | código | página/linha não reconhecida é pulada; misto usa só texto | all-or-nothing; validar todas; OCR se imagem; original + aviso | PDF não reconhecido não imprime misturado |
| P1-12 | [ ] | Observação vaza entre UHs (`static/conferencia.js:349-364,460-496`) | código | `abrirModal` não hidrata/limpa `#modal-obs` | setar/limpar obs; validar save | nota de A não vai para B; reabrir preserva |
| P1-13 | [ ] | PDFs/HTML com PII ficam em `Downloads/temp` (`app.py:2220-2265,2286-2313,2160-2177,2001,1765`) | código | sem cleanup; base64 vazio ignorado; erro sem UH | temp dir por request + cleanup; validação por item; `[{numero,error}]` | nenhum dado de hóspede permanece após sucesso/falha |
| P1-14 | [ ] | Confirmação imprime doc completo se marcador sumir; informativo genérico (`app.py:573-627,797-827`) | código | marcador ausente = sucesso; zeros normalizados só de um lado | variantes/estrutura ou erro; `try/finally`; normalizar ambos; `fallback:true` | marcador ausente não imprime instruções; 101 casa com 0101 |
| P1-15 | [ ] | XSS em `innerHTML` (`content.js:662-668,678,709-718,735`; `central.js:684-685,758-803,1008-1013`; `static/conferencia.js` vários; `templates/index.html:357`) | código | dados do PMS tratados como HTML | `textContent`/DOM builders ou `escapeHtml()`; whitelist de cor; CSP | nome/descrição com `<` não injeta nem quebra |
| P1-16 | [ ] | Botão de impressão reabilitado no meio (`central.js:739-755,809-820,864-866`) | código | `atualizarContadores` recalcula `disabled` pela seleção | flag `imprimindo`; travar seleção durante job | não é possível iniciar dois jobs concorrentes |
| P1-17 | [ ] | Central sem timeout/mensagem desconhecida/popstate/observer (`background.js:63-101,160-217`; `central.js:93-104,524-543,1133-1144`) | código | fetch sem timeout; `return true` sem resposta; popstate não intercepta; observer global | AbortController/timeout; `else` de erro; `stopImmediatePropagation`; observer focado/condicional | UI não fica “Imprimindo…” eterno; Back/Forward não cai no 403 |
| P1-18 | [ ] | Logout não limpa sessão local (`background.js:135-148`; `app.py:892-921`) | código | lista vazia retorna erro e não limpa; `connected` = lista não vazia | endpoint clear/logout; validar sessão; sequência/digest | após logout, API local não serve dados antigos |
| P1-19 | [ ] | `/conferencia` salva como sucesso em erro HTTP (`static/conferencia.js:480-495,203-209`) | código | não verifica `r.ok`/`payload.ok` | exigir sucesso; manter modal; erro visível | 500 não fecha nem pinta card como salvo |
| P1-20 | [ ] | Toasts atrás do modal (`content.css:532-547`) | código | toast z-index menor que backdrop | subir toast ou renderizar no shadow | toast de save/erro visível com modal aberto |
| P1-21 | [ ] | Direção do checkout contradiz extrato (`app.py:1063-1069` vs `2180-2198`) | código | duas convenções de pilha | constante única `PRINT_STACK_ORDER`; teste físico | as duas pilhas terminam na mesma ordem |
| P1-22 | [ ] | Sucesso parcial de lote/camareiras (`app.py:947-974,499-526,829-882`; `central.js:873-929`) | código | `impressos` perdido no erro; retry reimprime | resultado por documento/reserva/andar; “reimprimir falhas” | retry não duplica o que já saiu |
| P1-23 | [ ] | Impressão/OCR bloqueiam threads; `print_hold_seconds` livre (`app.py:747-789,832,855-881`; `checkout_order.py:46,494-514`) | código | Word/OCR sem deadline; `int()` cru | fila de 1 worker + timeout; clamp 0–30; status spooler | valor inválido não imprime nem trava; job tem timeout |
| P1-24 | [x] | `/conferencia` quebra no boot (`static/conferencia.js:564-569`) | código | `#modal-recarregar` inexistente e `_carregarExtrato` indefinido | remover bloco morto (aplicado); se refresh for desejado, implementar | `carregar()` executa e popula a grade |

---

# P2 — Médio / manutenção

| ID | Status | Achado (local) | Correção proposta |
|---|---|---|---|
| P2-01 | [ ] | Scan interrompido bloqueia 30 min e pode deixar spinner (`content.js:1374-1511,3156-3158`) | persistir progresso, limpar `running` antigo, save inicial em `try/finally` |
| P2-02 | [ ] | Data padrão de check-out estática (`content.js:1705-1713,1964-1990`) | recalcular ao abrir/imprimir e em 13:00/00:00 |
| P2-03 | [ ] | Teclado intercepta SELECT/Alt+Arrow (`content.js:3033-3042,1295-1307`) | ignorar SELECT/BUTTON/modificadores; lock de navegação |
| P2-04 | [ ] | Badge não inicializa/atualiza (`content.js:3048-3076`) | snapshot no boot, após coletar UHs e em `onChanged` |
| P2-05 | [ ] | Central: total não zera; `#msg` compartilhado (`central.js:749-755,564-568`) | total sempre; status por card; erro não sobrescrito |
| P2-06 | [ ] | Reload direto da Central frágil (`central.js:80-85,1146-1154`) | separar storage/replaceState; flag consumida só após reabrir |
| P2-07 | [ ] | Throttle de sessão marca falha como sucesso (`content.js:2242-2264`) | atualizar timestamp só em sucesso |
| P2-08 | [ ] | Modais sem foco/role; resumo sem Esc (`content.js:590-603,671-688,2592-2649`) | `role=dialog`, focus trap, restaurar foco, Esc global |
| P2-09 | [ ] | Sidebar recolhida tabulável (`content.css:81-98`) | `inert`/`aria-hidden` + `visibility:hidden` |
| P2-10 | [ ] | Sem `aria-live` (`content.js:2104-2113`; `central.js:428,564-568`) | `role=status`/`alert`, `aria-busy` |
| P2-11 | [ ] | Observer/resize sem debounce (`content.js:2992-3010,1958,2047-2078`) | debounce 200–300 ms, rAF/ResizeObserver, evitar writes iguais |
| P2-12 | [ ] | Contraste baixo (`content.css:296-302,405-410,592-598`; `central.js:279-291`) | textos ≥4.5:1; cor por luminância |
| P2-13 | [ ] | Reservas limitadas a 70 (`app.py:529-550`) | paginar até o total; reportar truncamento |
| P2-14 | [ ] | Manifest/WAR em subdomínios (`manifest.json:21-50`) | alinhar wildcard ou remover |
| P2-15 | [ ] | Constantes duplicadas (`content.js:22-47` vs `central.js:34-59`) | módulo compartilhado de novidades/versão/porta |
| P2-16 | [ ] | Cache limpa só HTTP apex (`background.js:202-215`) | incluir `cacheStorage` e origens relevantes |
| P2-17 | [ ] | Parser de acentos/PDV (`content.js:135-143,250-255`) | normalizar NFD; aceitar variantes de HOSP |
| P2-18 | [ ] | Valores unitários/parse BR-only (`content.js:95-104,128,664-666,716`) | exibir total/`valor*qtd`; parser robusto; qtd numérica |
| P2-19 | [ ] | Página/parser legado conflita com 2.4 (`app.py:1906-1949`; `static/conferencia.js`) | remover rota ou alinhar parser/estado |
| P2-20 | [ ] | Desinstalação apaga `conferencia.json` e deixa artefatos (`.iss:110-114,93-97`) | preservar/exportar dados; limpar `.update-*`; remover extensão por política |
| P2-21 | [ ] | Launcher health/fallback de exe (`launcher.py:93-110,117-123,480-530`) | `/health` com identidade/versão; allowlist do app; erro visível |
| P2-22 | [ ] | Updater: daemons duplicados/rollback/sem log/agenda (`updater.py` vários) | mutex, trigger diário, rollback completo + restart, log, retry/backoff, assinatura |
| P2-23 | [ ] | CRX server sem retry (`launcher.py:389-404`) | retry no loop de supervisão |
| P2-24 | [ ] | Portas `--port/--app-port` (`launcher.py:539-545`; `.iss:96-97`) | fonte única; gerar policy/updates com a porta real; remover opções |
| P2-25 | [ ] | Workflow dispatch/qualquer branch/concorrência (`release.yml:3-14,44-56`) | preflight ancestry/versão, input de tag, `concurrency`, `timeout`, permissões por job |
| P2-26 | [ ] | Binários sem assinatura/UPX/self-copy (`build_installer.ps1`; `updater.py:221-259`) | Authenticode, version resources, remover UPX, helper assinado |
| P2-27 | [ ] | CRX traversal (`launcher.py:357-366`) | validar basename e `commonpath` |
| P2-28 | [ ] | `conferencia.json` do app não atômico (`app.py:1554-1568,2025-2039`) | lock, temp+fsync+replace, backup, não engolir corrupção |
| P2-29 | [ ] | Geometria fixa/OCR (`checkout_order.py` vários) | derivar do page rect/colunas; header por posição; normalizar JSON do PowerShell |
| P2-30 | [ ] | Andares fixos 0–4 / frontend state / docs (`app.py:detectar_andares_governanca`; etc.) | derivar do MAPA; hidratar/limpar estado; cancelar fetch anterior; corrigir BUILD/updater README |

---

# P3 — Baixos / limpeza

- [ ] HTML de debug (`extrato_*.html`, `mapaUh_erro.html`) nunca é apagado.
- [ ] Código/comentários obsoletos do modal de lançamento em `content.js:1091-1172`.
- [ ] Título/rota da Central pode divergir em reload.
- [ ] Freezes duplicados `requirements-freeze.txt` / `installer/requirements.txt` deveriam virar um lockfile único.
- [ ] `--stop` deveria encerrar o app antes do launcher; `DisableDirPage=no` deve parar a instalação anterior no upgrade.

---

# Testes de regressão recomendados

1. **Extrato:** login/erro HTTP 200, vazio legítimo, conta errada, redirect; conferência anterior preservada.
2. **Modal:** duplo clique; fechar durante loading; toggle off/on + seta; duas abas; listener órfão.
3. **Lançamento:** Enter/repetição no salvar; login 200; Esc/backdrop com `sujo`.
4. **Storage:** quota/erro de escrita; leitura falhando; scan + modal concorrentes.
5. **Checkout:** 0/1/2/3 quartos; PDF texto, imagem, misto; linha não reconhecida; título com “Check-out”; Letter/A4/landscape.
6. **Impressão:** impressora selecionada; sem impressora; spooler falhando; PDFs com PII limpos.
7. **Sessão/Central:** cookies expirados; `/api/reservas` 500; mapa 502; UI mostra erro correto.
8. **Segurança:** app falso na porta 8000/8001 não recebe cookies; CORS sem token; CRX cross-check.
9. **Instalação:** silenciosa como SYSTEM; admin diferente da recepção; update após logon; uninstall.
10. **Build:** `/static/conferencia.js|css` 200 no exe; `/conferencia` carrega; cross-check CRX.

---

# Plano de ação sugerido

## Fase 0 — Já iniciada nesta branch
- [x] `static/` no spec.
- [x] Boot de `/conferencia`.
- [x] Validação de extrato + redirect.

## Fase 1 — Integridade da conferência (próxima)
- [ ] Singleton/teardown/AbortController dos modais.
- [ ] `salvando`/`disabled` + validação de resposta no lançamento + confirmação de descarte.
- [ ] `chrome.storage.lastError` + fila/chaves por UH.
- [ ] Watchdog sem falso positivo + save/teardown.
- [ ] `conta` obrigatória e identidade estrita.
- [ ] Sessão validada no app + erros por card na Central.

## Fase 2 — Impressão/checkout
- [ ] Printer selection, matriz de quartos, checkout all-or-nothing, direção única, PII cleanup, confirmação/informativo, timeouts.

## Fase 3 — Segurança (release coordenada)
- [ ] Rotação da chave/novo ID.
- [ ] ACLs/elevação.
- [ ] Token + CORS + handshake de cookies.
- [ ] Install context (sessão 0/tarefa).
- [ ] Cross-check de release.
- [ ] Repo privado/secret scanning/histórico.

## Fase 4 — Central, UX e engenharia
- [ ] Foco/roles/aria-live/contraste, observer/resize, badge, datas, paginação.
- [ ] Updater/logs/assinatura, workflow, testes/CI, docs.

---

# Decisão pendente: rotação da chave

A rotação muda o ID da extensão e exige release coordenada (política do Chrome + reinstalação/atualização em todas as máquinas).

- **Opção A (recomendada):** rotacionar agora, novo ID, release de segurança 3.0.0, atualizar instalador/política e remover a extensão antiga.
- **Opção B (contenção temporária):** manter o ID, tornar o repo privado, bloquear `{app}\crx` para admin, remover a chave de commits futuros e planejar a rotação.

Enquanto a decisão não é tomada, as correções de código da Fase 1 podem avançar sem depender da rotação.

---

**Fim do documento.**
