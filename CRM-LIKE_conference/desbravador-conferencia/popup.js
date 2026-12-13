(() => {
  "use strict";

  const UI_PREFS_KEY = "desbravador_ui_prefs_v1";
  const UI_PREFS_PADRAO = {
    mostrarCentral: true,
    mostrarModoConferencia: true,
    separarGrupo: false
  };

  const elCentral = document.getElementById("pref-central");
  const elConferencia = document.getElementById("pref-conferencia");
  const elSepararGrupo = document.getElementById("pref-separar-grupo");
  const elStatus = document.getElementById("status");
  const elVersao = document.getElementById("ver");

  try {
    const m = chrome.runtime.getManifest && chrome.runtime.getManifest();
    if (m && m.version) elVersao.textContent = "v" + m.version;
  } catch (_) {}

  function status(txt, erro) {
    elStatus.textContent = txt;
    elStatus.classList.toggle("erro", !!erro);
  }

  chrome.storage.local.get([UI_PREFS_KEY], r => {
    const p = { ...UI_PREFS_PADRAO, ...((r && r[UI_PREFS_KEY]) || {}) };
    elCentral.checked = p.mostrarCentral !== false;
    elConferencia.checked = p.mostrarModoConferencia !== false;
    elSepararGrupo.checked = p.separarGrupo === true;
  });

  function salvar() {
    const prefs = {
      mostrarCentral: elCentral.checked,
      mostrarModoConferencia: elConferencia.checked,
      separarGrupo: elSepararGrupo.checked
    };
    try {
      chrome.storage.local.set({ [UI_PREFS_KEY]: prefs }, () => {
        const err = chrome.runtime.lastError;
        if (err) {
          status("Não foi possível salvar: " + err.message, true);
          return;
        }
        status("Aplicado. As abas do Desbravador atualizam na hora.");
      });
    } catch (e) {
      status("Não foi possível salvar.", true);
    }
  }

  elCentral.addEventListener("change", salvar);
  elConferencia.addEventListener("change", salvar);
  elSepararGrupo.addEventListener("change", salvar);
})();
