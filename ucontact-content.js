let lastOutputNumber = '';
let outputDebounceTimer = null;
let lastSmsNumber = '';
let smsDebounceTimer = null;
let activeSmsModal = null;
let smsModalObserver = null;
let activePopupNumber = '';
let currentInboxNumber = '';
let inboxDrawerEl = null;
let inboxDrawerCollapsed = false;
let inboxScanTimer = null;
let inboxChipEl = null;
let inboxChipContacts = null;
let inboxChipState = 'idle';
const activePopups = [];
const pendingLookups = {};
const lookupErrors = {};
const TYPED_NUMBER_LENGTH = 9;

// Igual que en background.js: 01151919630893 / 00151... / 0051... / 51... -> 919630893
function normalizePhone(number) {
  const digits = String(number || '').replace(/[^0-9]/g, '');
  const m = digits.match(/^(?:0+1*)?51(\d{8,9})$/);
  return m ? m[1] : digits;
}

console.log('[uContact Odoo] Content script loaded, hostname:', window.location.hostname);

function init() {
  console.log('[uContact Odoo] init() called');
  // Se busca en Odoo al digitar en #output del softphone, al escribir el número
  // en el modal SMS / WhatsApp, al abrir un chat en Unified Inbox y al recibir una llamada.
  listenForPostMessages();
  monitorOutputTextarea();
  monitorSmsWhatsappModal();
  // Opción A (panel lateral derecho colapsable) — comentada para probar Opción B
  // monitorUnifiedInboxChat();
  monitorUnifiedInboxChip();
  injectCustomerPopupStyles();
}

function monitorOutputTextarea() {
  const output = document.getElementById('output') || document.querySelector('textarea#output');
  if (!output) {
    // Watch for it to appear
    const obs = new MutationObserver(() => {
      const el = document.getElementById('output') || document.querySelector('textarea#output');
      if (el && !el.dataset.ucontactOutputMonitored) {
        el.dataset.ucontactOutputMonitored = '1';
        console.log('[uContact Odoo] Output textarea found');
        setupOutputListener(el);
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });
    return;
  }
  console.log('[uContact Odoo] Output textarea found immediately');
  setupOutputListener(output);
}

function setupOutputListener(output) {
  let lastVal = output.value;

  ['input', 'change', 'propertychange', 'DOMNodeInserted', 'DOMCharacterDataModified'].forEach(evt => {
    output.addEventListener(evt, () => checkOutput(output));
  });

  const obs = new MutationObserver(() => checkOutput(output));
  obs.observe(output, { attributes: true, childList: true, subtree: true, characterData: true });

  setInterval(() => {
    if (output.value !== lastVal) {
      lastVal = output.value;
      checkOutput(output);
    }
  }, 500);

  checkOutput(output);
}

function checkOutput(output) {
  const raw = (output.value || output.textContent || '').trim();
  const digits = normalizePhone(raw);
  // Solo buscar con el número completo (9 dígitos, sin prefijo de país)
  if (digits.length !== TYPED_NUMBER_LENGTH) {
    if (outputDebounceTimer) clearTimeout(outputDebounceTimer);
    lastOutputNumber = '';
    return;
  }
  if (digits === lastOutputNumber && activePopups.length > 0 && activePopupNumber === digits) return;
  lastOutputNumber = digits;

  if (outputDebounceTimer) clearTimeout(outputDebounceTimer);
  outputDebounceTimer = setTimeout(() => {
    if (activePopups.length > 0 && activePopupNumber === digits) return;
    console.log('[uContact Odoo] Number stable, looking up:', digits);
    const rect = getDialerAnchorRect(output);
    showLoadingPopup(digits, rect);
    lookupNumber(digits, (contacts) => {
      console.log('[uContact Odoo] Lookup response:', contacts ? contacts.length + ' contacts' : 'null');
      if (contacts && contacts.length > 0) {
        showCustomerPopup(contacts, digits, rect);
      } else {
        showNotFoundPopup(digits, rect);
      }
    });
  }, 800);
}

function getDialerAnchorRect(output) {
  let target = findSoftphoneRect();
  if (!target && output) {
    let cur = output.parentElement;
    let best = output.getBoundingClientRect();
    for (let i = 0; cur && cur !== document.body && i < 10; i++, cur = cur.parentElement) {
      const r = cur.getBoundingClientRect();
      if (r.width >= best.width && r.width <= 520 && r.height >= 300) {
        best = r;
      }
    }
    target = best;
  }
  if (!target) return null;
  return {
    top: target.top,
    bottom: target.bottom,
    left: target.left,
    right: target.right,
    width: target.width,
    height: target.height,
    placeLeft: true
  };
}

function isElementVisible(el) {
  if (!el || !el.isConnected) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

// Encuentra el contenedor del modal "SMS / WhatsApp" más cercano al input
function findSmsWhatsappModal(input) {
  if (!input || input.tagName !== 'INPUT') return null;
  const type = (input.type || 'text').toLowerCase();
  if (!['text', 'tel', 'number', 'search', ''].includes(type)) return null;
  if (input.id === 'output') return null;

  let cur = input.parentElement;
  for (let depth = 0; cur && cur !== document.body && depth < 12; depth++, cur = cur.parentElement) {
    const rect = cur.getBoundingClientRect();
    if (rect.width < 200 || rect.height < 120) continue;
    if (rect.width > window.innerWidth * 0.92 && rect.height > window.innerHeight * 0.92) break;
    const text = cur.textContent || '';
    if (/SMS\s*\/\s*WhatsApp/i.test(text) && (cur.querySelector('textarea') || /Iniciar\s+Interacci/i.test(text))) {
      return cur;
    }
  }
  return null;
}

function watchSmsModalClose(modal) {
  activeSmsModal = modal;
  if (smsModalObserver) smsModalObserver.disconnect();
  const checkClosed = () => {
    if (!activeSmsModal || !isElementVisible(activeSmsModal)) {
      if (smsDebounceTimer) clearTimeout(smsDebounceTimer);
      activeSmsModal = null;
      lastSmsNumber = '';
      if (smsModalObserver) { smsModalObserver.disconnect(); smsModalObserver = null; }
      hideCustomerPopup();
    }
  };
  smsModalObserver = new MutationObserver(checkClosed);
  smsModalObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
}

function monitorSmsWhatsappModal() {
  const handleInput = (e) => {
    const input = e.target;
    const modal = findSmsWhatsappModal(input);
    if (!modal) return;

    const raw = (input.value || '').trim();
    // Ignorar el campo de campaña/texto (solo números y caracteres telefónicos)
    if (!raw || !/^[\d\s+\-()]+$/.test(raw)) {
      if (smsDebounceTimer) clearTimeout(smsDebounceTimer);
      lastSmsNumber = '';
      return;
    }

    const rawDigits = raw.replace(/[^0-9]/g, '');
    // Si está escribiendo con prefijo 51 (ej. 51917669478), esperar a que complete los 11 dígitos
    if (rawDigits.startsWith('51') && rawDigits.length < 10) {
      if (smsDebounceTimer) clearTimeout(smsDebounceTimer);
      lastSmsNumber = '';
      return;
    }

    const digits = normalizePhone(raw);
    if (digits.length !== TYPED_NUMBER_LENGTH) {
      if (smsDebounceTimer) clearTimeout(smsDebounceTimer);
      lastSmsNumber = '';
      return;
    }
    if (digits === lastSmsNumber) return;
    lastSmsNumber = digits;

    if (smsDebounceTimer) clearTimeout(smsDebounceTimer);
    smsDebounceTimer = setTimeout(() => {
      if (!isElementVisible(modal)) return;
      console.log('[uContact Odoo] SMS/WhatsApp modal number stable, looking up:', digits);
      watchSmsModalClose(modal);
      hideCustomerPopup();
      const r = modal.getBoundingClientRect();
      const anchorRect = { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height, placeRight: true };
      showLoadingPopup(digits, anchorRect);
      lookupNumber(digits, (contacts) => {
        if (!isElementVisible(modal)) { hideCustomerPopup(); return; }
        const fresh = modal.getBoundingClientRect();
        const freshAnchor = { top: fresh.top, bottom: fresh.bottom, left: fresh.left, right: fresh.right, width: fresh.width, height: fresh.height, placeRight: true };
        if (contacts && contacts.length > 0) {
          showCustomerPopup(contacts, digits, freshAnchor);
        } else {
          showNotFoundPopup(digits, freshAnchor);
        }
      });
    }, 800);
  };

  document.addEventListener('input', handleInput, true);
  document.addEventListener('change', handleInput, true);
}

function isInsideRightDrawer(el) {
  let cur = el;
  for (let i = 0; cur && cur !== document.body && i < 12; i++, cur = cur.parentElement) {
    const st = window.getComputedStyle(cur);
    if (st.position === 'fixed' || st.position === 'absolute') {
      const r = cur.getBoundingClientRect();
      if (r.right >= window.innerWidth - 16 && r.width >= 160 && r.width <= 420 && r.height >= 260) {
        return true;
      }
    }
  }
  return false;
}

function findActiveInboxChatMatch() {
  const composers = document.querySelectorAll('textarea, input[type="text"], input:not([type]), [contenteditable="true"]');
  let composerEl = null;
  let composerRect = null;
  for (const el of composers) {
    if (el.closest('#ucontact-odoo-inbox-drawer, #ucontact-odoo-inbox-chip, .ucontact-odoo-popup')) continue;
    const ph = (el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || el.getAttribute('aria-label') || '').trim();
    if (/escribe\s+un\s+mensaje|write\s+a\s+message|type\s+a\s+message/i.test(ph) && isElementVisible(el)) {
      composerEl = el;
      composerRect = el.getBoundingClientRect();
      break;
    }
  }
  if (!composerEl || !composerRect) return null;

  // El input "Escribe un mensaje" se achica mucho en pantallas pequeñas porque comparte fila con los
  // botones de emoji/mic/clip/enviar; subimos a su barra contenedora para obtener el ancho real del chat.
  let chatBarRect = composerRect;
  let barCur = composerEl.parentElement;
  for (let i = 0; barCur && barCur !== document.body && i < 5; i++, barCur = barCur.parentElement) {
    const br = barCur.getBoundingClientRect();
    if (br.height > 0 && br.height <= 110 && br.width >= chatBarRect.width && br.width <= window.innerWidth - 60) {
      chatBarRect = br;
    } else if (br.height > 110) {
      break;
    }
  }

  const findInScope = (root) => {
    const matches = [];
    const candidates = root.querySelectorAll('span, div, p, a, b, strong, label, small, li, h1, h2, h3, h4, h5, h6');
    for (const el of candidates) {
      if (el.closest('#ucontact-odoo-inbox-drawer, #ucontact-odoo-inbox-chip, .ucontact-odoo-popup')) continue;
      if (el.closest('[class*="softphone"], [class*="Softphone"], [class*="uphone"], [class*="Uphone"], [id*="softphone"], [id*="uphone"], [class*="phone-box"], [class*="dialer"]')) continue;
      if (el.children.length > 2) continue;
      const txt = (el.textContent || '').trim();
      if (!txt || txt.length < 9 || txt.length > 20) continue;
      if (!/^\+?[\d\s\-()]+$/.test(txt)) continue;
      const digits = normalizePhone(txt);
      if (digits.length !== TYPED_NUMBER_LENGTH) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.height > 48) continue;
      if (r.top < 40 || r.top > 240) continue;
      if (r.left < chatBarRect.left - 40 || r.right > chatBarRect.right + 40) continue;
      if (isInsideRightDrawer(el)) continue;
      matches.push({ digits, element: el, left: r.left });
    }
    if (matches.length === 0) return null;
    matches.sort((a, b) => a.left - b.left);
    return { digits: matches[0].digits, element: matches[0].element, chatRect: chatBarRect };
  };

  // Busca subiendo desde el cuadro "Escribe un mensaje" para quedarse dentro del contenedor del chat
  // y no tocar nunca el panel flotante de llamadas de la derecha aunque esté desfijado.
  let scope = composerEl.parentElement;
  for (let i = 0; scope && scope !== document.body && i < 10; i++, scope = scope.parentElement) {
    const found = findInScope(scope);
    if (found) return found;
  }
  return findInScope(document);
}

function findActiveInboxChatNumber() {
  const match = findActiveInboxChatMatch();
  return match ? match.digits : '';
}

function getVisibleDialerOffset() {
  const output = document.getElementById('output') || document.querySelector('textarea#output');
  const softphone = document.querySelector('[class*="softphone"], [class*="Softphone"], [class*="uphone"], [class*="Uphone"], [id*="softphone"], [id*="uphone"], [class*="phone-box"], [class*="dialer"]');
  let target = null;
  if (softphone && isElementVisible(softphone)) {
    const r = softphone.getBoundingClientRect();
    if (r.right >= window.innerWidth - 40 && r.width >= 180 && r.width <= 520) target = r;
  }
  if (!target && output && isElementVisible(output)) {
    let cur = output.parentElement;
    let best = output.getBoundingClientRect();
    for (let i = 0; cur && cur !== document.body && i < 12; i++, cur = cur.parentElement) {
      const r = cur.getBoundingClientRect();
      if (r.width >= best.width && r.width <= 520 && r.height >= 280) {
        best = r;
      }
    }
    if (best.right >= window.innerWidth - 40) target = best;
  }
  return target ? Math.max(0, Math.round(window.innerWidth - target.left)) : 0;
}

function updateInboxDrawerLayout() {
  if (!inboxDrawerEl || !inboxDrawerEl.isConnected) return;
  const dialerOffset = getVisibleDialerOffset();
  const maxAvailable = Math.max(260, window.innerWidth - dialerOffset - 48);
  const expandedWidth = Math.min(window.innerWidth < 1200 ? 305 : 344, maxAvailable);

  inboxDrawerEl.style.right = `${dialerOffset}px`;
  inboxDrawerEl.style.width = inboxDrawerCollapsed ? '0px' : `${expandedWidth}px`;
  inboxDrawerEl.style.borderLeftWidth = inboxDrawerCollapsed ? '0px' : '3px';
  inboxDrawerEl.style.boxShadow = inboxDrawerCollapsed ? 'none' : '-4px 4px 24px rgba(0,0,0,.22)';

  const contentWrap = inboxDrawerEl.querySelector('#ucontact-odoo-drawer-content');
  if (contentWrap) contentWrap.style.display = inboxDrawerCollapsed ? 'none' : 'flex';

  const arrow = inboxDrawerEl.querySelector('#ucontact-odoo-drawer-arrow');
  if (arrow) arrow.textContent = inboxDrawerCollapsed ? '◀' : '▶';
}

function ensureInboxDrawer() {
  if (inboxDrawerEl && inboxDrawerEl.isConnected) {
    updateInboxDrawerLayout();
    return inboxDrawerEl;
  }
  const drawer = document.createElement('div');
  drawer.id = 'ucontact-odoo-inbox-drawer';
  drawer.style.cssText = `
    position: fixed; top: 96px; right: 0; bottom: 12px; width: 344px;
    z-index: 2147483640; display: flex; flex-direction: column;
    background: #fff; border-radius: 12px 0 0 12px; border-left: 3px solid #009ddf;
    box-shadow: -4px 4px 24px rgba(0,0,0,.22);
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    font-size: 13px; color: #202124; line-height: 1.4;
    transition: width 0.2s ease, right 0.2s ease;
  `;

  drawer.innerHTML = `
    <button id="ucontact-odoo-drawer-toggle" title="Ocultar / mostrar panel Odoo" style="
      position: absolute; left: -34px; top: 18px; width: 34px; padding: 10px 4px;
      border: none; border-radius: 8px 0 0 8px; background: #009ddf; color: #fff;
      cursor: pointer; box-shadow: -3px 2px 10px rgba(0,0,0,.2);
      display: flex; flex-direction: column; align-items: center; gap: 6px;
      font-family: inherit; font-size: 11px; font-weight: 700;
    ">
      <span id="ucontact-odoo-drawer-dot" style="width:8px;height:8px;border-radius:50%;background:#fff;"></span>
      <span id="ucontact-odoo-drawer-arrow" style="font-size:12px;line-height:1;">▶</span>
    </button>
    <div id="ucontact-odoo-drawer-content" style="display:flex;flex-direction:column;height:100%;min-height:0;overflow:hidden;">
      <div style="padding:10px 14px;border-bottom:1px solid #e3e6eb;display:flex;align-items:center;gap:8px;background:#f8f9fb;border-radius:12px 0 0 0;flex-shrink:0;">
        <span style="font-size:11px;font-weight:700;color:#009ddf;text-transform:uppercase;letter-spacing:.5px;">Odoo</span>
        <span id="ucontact-odoo-drawer-phone" style="flex:1;font-size:12px;color:#5f6368;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"></span>
        <button id="ucontact-odoo-drawer-refresh" title="Actualizar datos de Odoo" style="background:none;border:none;color:#5f6368;font-size:14px;cursor:pointer;padding:2px 4px;line-height:1;">↻</button>
        <button id="ucontact-odoo-drawer-collapse" title="Ocultar panel" style="background:none;border:none;color:#9aa0a6;font-size:14px;cursor:pointer;padding:2px 4px;line-height:1;">▶</button>
      </div>
      <div id="ucontact-odoo-drawer-tabs" style="display:none;gap:6px;padding:8px 14px 0;flex-wrap:wrap;flex-shrink:0;"></div>
      <div id="ucontact-odoo-drawer-body" style="flex:1;overflow-y:auto;overflow-x:hidden;padding:12px 16px 16px;"></div>
    </div>
  `;

  drawer.querySelector('#ucontact-odoo-drawer-toggle').addEventListener('click', () => {
    inboxDrawerCollapsed = !inboxDrawerCollapsed;
    updateInboxDrawerLayout();
  });
  drawer.querySelector('#ucontact-odoo-drawer-collapse').addEventListener('click', () => {
    inboxDrawerCollapsed = true;
    updateInboxDrawerLayout();
  });
  drawer.querySelector('#ucontact-odoo-drawer-refresh').addEventListener('click', () => {
    if (currentInboxNumber) loadInboxDrawerForNumber(currentInboxNumber);
  });

  document.body.appendChild(drawer);
  inboxDrawerEl = drawer;
  updateInboxDrawerLayout();
  return drawer;
}

function setInboxDrawerStatusColor(color) {
  if (!inboxDrawerEl) return;
  inboxDrawerEl.style.borderLeftColor = color;
  const dot = inboxDrawerEl.querySelector('#ucontact-odoo-drawer-dot');
  if (dot) dot.style.background = color;
}

function hideInboxDrawer() {
  if (inboxDrawerEl && inboxDrawerEl.isConnected) {
    inboxDrawerEl.remove();
  }
  inboxDrawerEl = null;
}

function renderInboxDrawerContact(contacts, selectedIdx) {
  if (!inboxDrawerEl) return;
  const contact = contacts[selectedIdx] || contacts[0];
  const hasDebt = contact._debt && Number(contact._debt.totalDebt || 0) > 0;
  setInboxDrawerStatusColor(hasDebt ? '#d93025' : '#1e8e3e');

  const tabsEl = inboxDrawerEl.querySelector('#ucontact-odoo-drawer-tabs');
  if (contacts.length > 1) {
    tabsEl.style.display = 'flex';
    tabsEl.innerHTML = contacts.slice(0, 5).map((c, i) => `
      <button data-tab-idx="${i}" style="
        padding:4px 8px;border-radius:6px;font-size:11px;font-weight:600;cursor:pointer;
        border:1px solid ${i === selectedIdx ? '#009ddf' : '#d2d6dc'};
        background:${i === selectedIdx ? '#e8f4fd' : '#fff'};
        color:${i === selectedIdx ? '#0064b4' : '#5f6368'};
        max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
      ">${escapeHtml(c.name || `Contacto ${i + 1}`)}</button>
    `).join('');
    tabsEl.querySelectorAll('[data-tab-idx]').forEach(btn => {
      btn.addEventListener('click', () => renderInboxDrawerContact(contacts, parseInt(btn.dataset.tabIdx, 10)));
    });
  } else {
    tabsEl.style.display = 'none';
    tabsEl.innerHTML = '';
  }

  const bodyEl = inboxDrawerEl.querySelector('#ucontact-odoo-drawer-body');
  bodyEl.innerHTML = `
    <div style="margin-bottom:8px;">${buildContactHeaderHtml(contact)}</div>
    ${buildContactBodyHtml(contact)}
  `;
  bindInvoiceRowClicks(bodyEl);
}

function loadInboxDrawerForNumber(digits) {
  const drawer = ensureInboxDrawer();
  drawer.querySelector('#ucontact-odoo-drawer-phone').textContent = digits;
  const tabsEl = drawer.querySelector('#ucontact-odoo-drawer-tabs');
  tabsEl.style.display = 'none';
  tabsEl.innerHTML = '';
  setInboxDrawerStatusColor('#009ddf');
  drawer.querySelector('#ucontact-odoo-drawer-body').innerHTML = `
    <div style="display:flex;align-items:center;gap:12px;padding:16px 4px;">
      <div class="ucontact-spinner" style="width:20px;height:20px;border:3px solid #e0e0e0;border-top-color:#009ddf;border-radius:50%;flex-shrink:0;"></div>
      <div>
        <div style="font-size:13px;font-weight:600;color:#333;">Buscando en Odoo...</div>
        <div style="font-size:12px;color:#999;">${escapeHtml(digits)}</div>
      </div>
    </div>
  `;

  lookupNumber(digits, (contacts) => {
    if (currentInboxNumber !== digits) return;
    if (contacts && contacts.length > 0) {
      renderInboxDrawerContact(contacts, 0);
    } else {
      const errorMsg = lookupErrors[digits] || '';
      setInboxDrawerStatusColor(errorMsg ? '#d93025' : '#9aa0a6');
      drawer.querySelector('#ucontact-odoo-drawer-body').innerHTML = `
        <div style="text-align:center;padding:24px 8px;">
          <div style="font-size:14px;font-weight:600;color:${errorMsg ? '#b03a2e' : '#5f6368'};margin-bottom:6px;">
            ${errorMsg ? 'Error al consultar Odoo' : 'Cliente no encontrado'}
          </div>
          <div style="font-size:12px;color:${errorMsg ? '#b03a2e' : '#9aa0a6'};word-wrap:break-word;">
            ${errorMsg ? escapeHtml(errorMsg) : `El número ${escapeHtml(digits)} no está registrado en Odoo`}
          </div>
        </div>
      `;
    }
  });
}

function monitorUnifiedInboxChat() {
  const scan = () => {
    const digits = findActiveInboxChatNumber();
    if (!digits) {
      if (currentInboxNumber) {
        currentInboxNumber = '';
        hideInboxDrawer();
      }
      return;
    }
    if (digits !== currentInboxNumber) {
      console.log('[uContact Odoo] Unified Inbox active chat number:', digits);
      currentInboxNumber = digits;
      loadInboxDrawerForNumber(digits);
    } else if (inboxDrawerEl) {
      updateInboxDrawerLayout();
    }
  };

  const scheduleScan = () => {
    if (inboxScanTimer) return;
    inboxScanTimer = setTimeout(() => {
      inboxScanTimer = null;
      scan();
    }, 300);
  };

  const obs = new MutationObserver(scheduleScan);
  obs.observe(document.body, { childList: true, subtree: true });
  window.addEventListener('resize', updateInboxDrawerLayout);
  setInterval(scan, 1000);
  scan();
}

// Opción B: chip en la barra del chat + popup flotante arrastrable al hacer clic
function removeInboxChip() {
  if (inboxChipEl && inboxChipEl.isConnected) inboxChipEl.remove();
  inboxChipEl = null;
}

function renderInboxChipStyle() {
  if (!inboxChipEl) return;
  let dot = '#9aa0a6', bg = 'rgba(255,255,255,0.14)', border = 'rgba(255,255,255,0.35)', text = '#fff', label = 'Odoo';

  if (inboxChipState === 'loading') {
    dot = '#64b5f6';
    label = 'Odoo · ...';
  } else if (inboxChipState === 'found' && inboxChipContacts && inboxChipContacts.length > 0) {
    const c = inboxChipContacts[0];
    const debt = c._debt ? Number(c._debt.totalDebt || 0) : 0;
    const partial = debt > 0 && ((c._debt && c._debt.invoices) || []).some(i => i.payment_state === 'partial');
    if (debt <= 0) {
      dot = '#1e8e3e'; bg = '#e6f4ea'; border = '#1e8e3e'; text = '#137333';
      label = 'Odoo · Sin deuda';
    } else if (partial) {
      dot = '#f29900'; bg = '#fef7e0'; border = '#f29900'; text = '#b06000';
      label = `Odoo · S/ ${debt.toFixed(2)} (Parcial)`;
    } else {
      dot = '#d93025'; bg = '#fce8e6'; border = '#d93025'; text = '#c5221f';
      label = `Odoo · S/ ${debt.toFixed(2)}`;
    }
  } else if (inboxChipState === 'error') {
    dot = '#d93025'; bg = '#fce8e6'; border = '#d93025'; text = '#c5221f';
    label = 'Odoo · Error';
  } else if (inboxChipState === 'not_found') {
    dot = '#9aa0a6'; bg = '#f1f3f4'; border = '#dadce0'; text = '#5f6368';
    label = 'Odoo · No registrado';
  }

  inboxChipEl.style.background = bg;
  inboxChipEl.style.borderColor = border;
  inboxChipEl.style.color = text;
  inboxChipEl.innerHTML = `<span style="width:7px;height:7px;border-radius:50%;background:${dot};flex-shrink:0;"></span><span>${escapeHtml(label)}</span>`;
}

function openPopupFromInboxChip() {
  if (!currentInboxNumber) return;
  if (activePopups.length > 0 && activePopupNumber === currentInboxNumber) {
    hideCustomerPopup();
    return;
  }
  const dialerOffset = getVisibleDialerOffset();
  const popupWidth = Math.min(340, window.innerWidth - 24);
  const r = inboxChipEl ? inboxChipEl.getBoundingClientRect() : { top: 96, bottom: 120, left: 320, right: 440 };
  const maxRightEdge = Math.max(popupWidth + 12, window.innerWidth - dialerOffset - 12);
  const clampedLeft = Math.max(12, Math.min(r.left, maxRightEdge - popupWidth));
  const anchorRect = { top: r.top, bottom: r.bottom, left: clampedLeft, right: clampedLeft + popupWidth, width: popupWidth, height: r.height || 24 };

  if (inboxChipState === 'loading') {
    showLoadingPopup(currentInboxNumber, anchorRect);
  } else if (inboxChipContacts && inboxChipContacts.length > 0) {
    showCustomerPopup(inboxChipContacts, currentInboxNumber, anchorRect);
  } else {
    showNotFoundPopup(currentInboxNumber, anchorRect);
  }
}

function positionFloatingInboxChip(chip, anchorEl, chatRect) {
  const ar = anchorEl.getBoundingClientRect();
  let headerBottom = ar.bottom;
  let cur = anchorEl.parentElement;
  for (let i = 0; cur && cur !== document.body && i < 5; i++, cur = cur.parentElement) {
    const cr = cur.getBoundingClientRect();
    if (cr.height >= ar.height && cr.height <= 110 && cr.bottom >= headerBottom && cr.bottom <= 220) {
      headerBottom = cr.bottom;
    }
  }
  const dialerOffset = getVisibleDialerOffset();
  const chatRight = chatRect ? Math.min(chatRect.right, window.innerWidth - dialerOffset) : (window.innerWidth - dialerOffset);
  const rightPx = Math.max(10, Math.round(window.innerWidth - chatRight + 10));
  chip.style.top = `${Math.max(48, Math.round(headerBottom + 6))}px`;
  chip.style.right = `${rightPx}px`;
}

function findChatHeaderLongIdAnchor(anchorEl) {
  let header = anchorEl.parentElement;
  for (let i = 0; header && header !== document.body && i < 4; i++) {
    const r = header.getBoundingClientRect();
    if (r.height > 120) break;
    const candidates = header.querySelectorAll('span, div, p, a, b, strong, label, small, li');
    for (const el of candidates) {
      if (el.closest('#ucontact-odoo-inbox-chip, .ucontact-odoo-popup')) continue;
      if (el.children.length > 2) continue;
      const txt = (el.textContent || '').trim();
      if (/^[A-Z]{2}\.\d{8,}$/i.test(txt) || /^\d{12,}$/.test(txt)) {
        if (isElementVisible(el)) return el;
      }
    }
    header = header.parentElement;
  }
  return null;
}

function ensureInboxChip(anchorEl, chatRect) {
  const longIdAnchor = findChatHeaderLongIdAnchor(anchorEl);
  const targetAnchor = longIdAnchor || anchorEl;
  const isNarrow = !longIdAnchor && !!(chatRect && chatRect.width < 500);
  const mode = isNarrow ? 'floating' : 'inline';

  if (inboxChipEl && inboxChipEl.isConnected && inboxChipEl.dataset.mode === mode) {
    if (mode === 'inline' && inboxChipEl.previousElementSibling === targetAnchor) return inboxChipEl;
    if (mode === 'floating') {
      positionFloatingInboxChip(inboxChipEl, targetAnchor, chatRect);
      return inboxChipEl;
    }
  }
  removeInboxChip();
  const chip = document.createElement('button');
  chip.id = 'ucontact-odoo-inbox-chip';
  chip.type = 'button';
  chip.dataset.mode = mode;
  chip.title = 'Ver ficha del cliente en Odoo';
  chip.style.cssText = mode === 'floating' ? `
    position: fixed; z-index: 2147483630;
    display: inline-flex; align-items: center; gap: 5px;
    padding: 3px 9px; border-radius: 999px;
    border: 1px solid rgba(255,255,255,0.35); background: rgba(30,36,48,0.92);
    color: #fff; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    font-size: 11px; font-weight: 700; line-height: 1.4; cursor: pointer;
    white-space: nowrap; box-shadow: 0 2px 8px rgba(0,0,0,0.3); transition: filter 0.15s;
  ` : `
    display: inline-flex; align-items: center; gap: 6px;
    margin-left: 8px; padding: 2px 9px; border-radius: 999px;
    border: 1px solid rgba(255,255,255,0.35); background: rgba(255,255,255,0.14);
    color: #fff; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    font-size: 11px; font-weight: 700; line-height: 1.5; cursor: pointer;
    vertical-align: middle; white-space: nowrap; transition: filter 0.15s;
  `;
  chip.addEventListener('mouseenter', () => { chip.style.filter = 'brightness(0.95)'; });
  chip.addEventListener('mouseleave', () => { chip.style.filter = ''; });
  chip.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openPopupFromInboxChip();
  });
  if (mode === 'floating') {
    document.body.appendChild(chip);
    positionFloatingInboxChip(chip, targetAnchor, chatRect);
  } else {
    targetAnchor.insertAdjacentElement('afterend', chip);
  }
  inboxChipEl = chip;
  renderInboxChipStyle();
  return chip;
}

function monitorUnifiedInboxChip() {
  const scan = () => {
    const match = findActiveInboxChatMatch();
    if (!match) {
      if (currentInboxNumber || inboxChipEl) {
        currentInboxNumber = '';
        inboxChipContacts = null;
        inboxChipState = 'idle';
        removeInboxChip();
      }
      return;
    }

    ensureInboxChip(match.element, match.chatRect);

    if (match.digits !== currentInboxNumber) {
      console.log('[uContact Odoo] Unified Inbox chip number:', match.digits);
      const prevNumber = currentInboxNumber;
      const wasOpenForPrev = prevNumber && activePopups.length > 0 && activePopupNumber === prevNumber;
      currentInboxNumber = match.digits;
      inboxChipContacts = null;
      inboxChipState = 'loading';
      renderInboxChipStyle();
      if (wasOpenForPrev) hideCustomerPopup();

      lookupNumber(match.digits, (contacts) => {
        if (currentInboxNumber !== match.digits) return;
        if (contacts && contacts.length > 0) {
          inboxChipContacts = contacts;
          inboxChipState = 'found';
        } else {
          inboxChipContacts = null;
          inboxChipState = lookupErrors[match.digits] ? 'error' : 'not_found';
        }
        renderInboxChipStyle();
      });
    }
  };

  const scheduleScan = () => {
    if (inboxScanTimer) return;
    inboxScanTimer = setTimeout(() => {
      inboxScanTimer = null;
      scan();
    }, 300);
  };

  const obs = new MutationObserver(scheduleScan);
  obs.observe(document.body, { childList: true, subtree: true });
  window.addEventListener('resize', scheduleScan);
  setInterval(scan, 1000);
  scan();
}

function isUcontactPage() {
  return window.location.hostname.includes('ucontactcloud') ||
    window.location.hostname.includes('ucontact') ||
    window.location.hostname.includes('uphone');
}

function listenForPostMessages() {
  window.addEventListener('message', (event) => {
    const data = event.data || {};
    if (typeof data === 'object' && Object.keys(data).length > 0) {
      console.log('[uContact Odoo] postMessage from', event.origin, 'action:', data.action || data.event || data.type || '(no action/event/type)', 'keys:', Object.keys(data).join(','));
      console.log('[uContact Odoo] postMessage data:', JSON.stringify(data).substring(0, 300));

      if (data.action === 'gettingCall' && data.params?.number) {
        console.log('[uContact Odoo] Incoming call detected:', data.params.number);
        handleIncomingCall(data.params.number, data);
      }
      else if (data.action === 'finishedCall') {
        console.log('[uContact Odoo] Call ended');
        handleCallEnded(data);
      }
      else if (data.action === 'agentLogin') {
        console.log('[uContact Odoo] Agent logged in:', data.params?.fullname);
      }
      else if (data.event === 'assignedInteraction') {
        const interaction = data.data || {};
        const number = interaction.number || interaction.callerId || interaction.from || '';
        if (number) {
          console.log('[uContact Odoo] Assigned interaction:', number);
          handleIncomingCall(number, data);
        }
      }
      else if (data.event === 'finishedInteraction') {
        handleCallEnded(data);
      }
    }
  });
}

function handleIncomingCall(number, rawData) {
  const digits = normalizePhone(number);
  // Evita que el monitor del textarea/dialer dispare un segundo popup para el mismo número
  lastOutputNumber = digits;
  hideCustomerPopup();
  const rect = getDialerAnchorRect(document.getElementById('output') || document.querySelector('textarea#output'));
  showLoadingPopup(number, rect);
  lookupNumber(number, (contacts) => {
    console.log('[uContact Odoo] handleIncomingCall: lookup result:', contacts?.length || 0, 'contacts');
    if (contacts && contacts.length > 0) {
      showCustomerPopup(contacts, number, rect);
    } else {
      showNotFoundPopup(number, rect);
    }
    // El background reutiliza el resultado en caché para el badge, el log y la notificación
    chrome.runtime.sendMessage({ action: 'handleIncomingCall', number, extraData: rawData }).catch(() => { });
  });
}

function handleCallEnded(data) {
  broadcastToPopup({ type: 'callEnded' });
  setTimeout(hideCustomerPopup, 500);
}

function findSoftphoneRect() {
  const softphone = document.querySelector('[class*="softphone"], [class*="Softphone"], [class*="uphone"], [class*="Uphone"], [id*="softphone"], [id*="uphone"], [class*="phone-box"], [class*="dialer"]');
  if (softphone) return softphone.getBoundingClientRect();
  return null;
}

function removeLoadingPopups() {
  for (let i = activePopups.length - 1; i >= 0; i--) {
    const p = activePopups[i];
    if (p.querySelector('.ucontact-spinner')) {
      removePopup(p);
    }
  }
}

function lookupNumber(number, onResult) {
  if (pendingLookups[number]) {
    pendingLookups[number].push(onResult);
    return;
  }
  pendingLookups[number] = [onResult];
  chrome.runtime.sendMessage({ action: 'lookupInOdoo', number }).then((contacts) => {
    const cbs = pendingLookups[number] || [];
    delete pendingLookups[number];
    if (contacts && contacts.error) {
      // Guardar el error para que showNotFoundPopup lo muestre en vez de "no encontrado"
      console.error('[uContact Odoo] Lookup error:', contacts.error);
      lookupErrors[number] = contacts.error;
      cbs.forEach(cb => cb(null));
      return;
    }
    delete lookupErrors[number];
    cbs.forEach(cb => cb(contacts));
  }).catch((err) => {
    console.error('[uContact Odoo] Lookup error:', err);
    lookupErrors[number] = 'No se pudo comunicar con la extensión. Recarga la página.';
    const cbs = pendingLookups[number] || [];
    delete pendingLookups[number];
    cbs.forEach(cb => cb(null));
  });
}

function buildContactHeaderHtml(contact) {
  const docType = Array.isArray(contact.l10n_latam_identification_type_id) ? contact.l10n_latam_identification_type_id[1] : 'DNI';
  return `<div style="font-size:15px;font-weight:600;">${escapeHtml(contact.name)}</div>
    ${contact.vat ? `<div style="font-size:12px;color:#5f6368;margin-top:2px;">${escapeHtml(`${docType} ${contact.vat}`)}</div>` : ''}
    ${formatPhonesHtml(contact)}
    ${Array.isArray(contact.commercial_partner_id) && contact.commercial_partner_id[0] !== contact.id
      ? `<div style="font-size:12px;color:#5f6368;margin-top:2px;">Cliente: <b>${escapeHtml(contact.commercial_partner_id[1])}</b></div>` : ''}`;
}

function buildContactBodyHtml(contact) {
  const ld = (v) => { if (!v) return ''; const m = v.match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[3]}/${m[2]}/${m[1]}` : ''; };
  const label = 'font-size:11px;color:#9aa0a6;text-transform:uppercase;letter-spacing:.4px;margin-bottom:4px;';

  const invoiceCard = (inv) => {
    const st = invoiceStatus(inv.payment_state);
    const lines = inv.lines || [];
    const terms = htmlToText(inv.narration);
    const s = inv.sub || {};
    const subId = s.subscriptionId || s.orderId;
    const subModel = s.subscriptionId ? 'sale.subscription' : 'sale.order';
    return `<div data-invoice-id="${inv.id}" ${subId ? `data-sub-id="${subId}" data-sub-model="${subModel}"` : ''} title="${subId ? 'Abrir suscripción en Odoo' : 'Abrir factura en Odoo'}" style="background:#f8f9fb;border:1px solid #e3e6eb;border-radius:10px;padding:10px 12px;margin-top:8px;cursor:pointer;transition:background .15s;">
      <div style="display:flex;align-items:center;gap:8px;">
        <span title="${st.label}" style="width:8px;height:8px;border-radius:50%;background:${st.text};flex-shrink:0;"></span>
        <span style="flex:1;min-width:0;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(inv.name)}</span>
        <span style="font-weight:700;">S/ ${Number(inv.amount_total || 0).toFixed(2)}</span>
      </div>
      ${lines.map(l => `<div style="color:#5f6368;font-size:12px;margin:4px 0 0 16px;">${escapeHtml(l)}</div>`).join('')}
      ${terms ? `<div style="color:#1967d2;font-size:11px;font-weight:500;margin:4px 0 0 16px;">${escapeHtml(terms)}</div>` : ''}
    </div>`;
  };

  // Agrupa las facturas por suscripción: los datos de la suscripción se muestran una sola vez
  const groupInvoices = (invoices) => {
    const groups = [];
    const byKey = {};
    invoices.forEach(inv => {
      const s = inv.sub || {};
      const key = s.code ? `c${s.code}|${s.subOrder || ''}` : s.orderId ? `o${s.orderId}` : `i${inv.id}`;
      if (!byKey[key]) groups.push(byKey[key] = { sub: s, invoices: [] });
      byKey[key].invoices.push(inv);
    });
    return groups;
  };

  const subscriptionCard = ({ sub, invoices }) => {
    const owed = invoices.reduce((t, i) => t + Number(i.amount_residual != null ? i.amount_residual : i.amount_total || 0), 0);
    const cell = (v, c = '#202124') => `<div style="min-width:0;font-weight:700;color:${c};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(String(v || '—'))}</div>`;
    const showReason = sub.reason && !/activ|progres|curso/i.test(sub.state || '');
    const details = [
      ['Inicio', ld(sub.startDate) || '—'],
      ['Susp/Baja', ld(sub.suspDate) || '—'],
      ['Meses', subscriptionMonths(sub)],
      ...(showReason ? [['Motivo de baja', sub.reason]] : [])
    ];
    const cols = 'grid-template-columns:.65fr 1fr 1.25fr 1fr;gap:6px;';
    const stateBadge = (state) => {
      const raw = String(state || '').trim();
      if (!raw) return cell('—');
      const s = raw.toLowerCase();
      let bg = '#e3e6eb', color = '#3c4043';
      if (/activ|progres|curso/.test(s)) { bg = '#22c55e'; color = '#111827'; }
      else if (/baja|cancel|cerrad|inactiv/.test(s)) { bg = '#c0392b'; color = '#ffffff'; }
      else if (/susp|paus|bloq|cort/.test(s)) { bg = '#f5a600'; color = '#111827'; }
      return `<div style="min-width:0;overflow:hidden;"><span title="${escapeHtml(raw)}" style="display:inline-block;max-width:100%;padding:2px 7px;border-radius:999px;background:${bg};color:${color};font-size:10px;font-weight:700;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;vertical-align:middle;">${escapeHtml(raw)}</span></div>`;
    };
    const subId = sub.subscriptionId || sub.orderId;
    const subModel = sub.subscriptionId ? 'sale.subscription' : 'sale.order';
    return `<div ${subId ? `data-sub-card-id="${subId}" data-sub-card-model="${subModel}" title="Abrir suscripción en Odoo"` : ''} style="border:1px solid #e3e6eb;border-radius:12px;padding:10px 12px;margin-bottom:10px;background:#fff;${subId ? 'cursor:pointer;transition:border-color .15s,box-shadow .15s;' : ''}">
      <div style="display:grid;${cols}font-size:10px;color:#9aa0a6;text-transform:uppercase;letter-spacing:.3px;line-height:1.25;padding-bottom:6px;border-bottom:1px solid #e3e6eb;">
        <div>Sub order</div><div>Cod suscripción</div><div>Estado sus.</div><div>Importe adeudado</div>
      </div>
      <div style="display:grid;${cols}font-size:12px;padding-top:6px;align-items:center;">
        ${cell(sub.subOrder)}${cell(sub.code)}${stateBadge(sub.state)}${cell(`S/ ${owed.toFixed(2)}`, owed > 0 ? '#d93025' : '#1e8e3e')}
      </div>
      ${sub.address ? `<div style="margin-top:8px;background:#f8f9fb;border:1px solid #e3e6eb;border-radius:10px;padding:8px 12px;">
        <div style="font-size:10px;color:#9aa0a6;text-transform:uppercase;letter-spacing:.3px;margin-bottom:2px;">Dirección</div>
        <div style="font-size:12px;color:#202124;">${escapeHtml(sub.address)}</div>
      </div>` : ''}
      ${invoices.map(invoiceCard).join('')}
      <div style="margin-top:8px;background:#f8f9fb;border:1px solid #e3e6eb;border-radius:10px;padding:8px 12px;font-size:12px;">
        ${details.map(([k, v]) => `<div style="display:flex;justify-content:space-between;gap:10px;padding:2px 0;">
          <span style="color:#5f6368;white-space:nowrap;">${k}</span>
          <span style="font-weight:700;text-align:right;min-width:0;">${escapeHtml(String(v))}</span>
        </div>`).join('')}
      </div>
    </div>`;
  };

  const addresses = serviceAddresses(contact);
  const totalDebt = contact._debt ? Number(contact._debt.totalDebt || 0) : 0;
  const invoices = contact._lastInvoices || [];
  const subs = contact._subscriptions || [];
  const groups = invoices.length ? groupInvoices(invoices) : subs.map(sub => ({ sub, invoices: [] }));
  const hasSubAddresses = groups.some(g => g.sub && g.sub.address);
  const legend = invoices.length ? `
    <div style="display:flex;gap:12px;margin-top:6px;font-size:11px;color:#9aa0a6;">
      ${['partial', 'not_paid'].map(k => { const s = invoiceStatus(k); return `<span><span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:${s.text};margin-right:4px;vertical-align:middle;"></span>${s.label}</span>`; }).join('')}
    </div>` : '';

  return `
    ${addresses.length && !hasSubAddresses ? `
      <div style="padding:10px 0;border-top:1px solid #f1f3f4;">
        <div style="${label}">${addresses.length > 1 ? `Direcciones (${addresses.length})` : 'Dirección'}</div>
        ${addresses.map(a => `<div>${escapeHtml(a)}</div>`).join('')}
      </div>` : ''}

    ${(() => {
      // Rojo: debe · Amarillo: pago parcial · Verde: sin deuda
      const partial = totalDebt > 0 && ((contact._debt && contact._debt.invoices) || []).some(i => i.payment_state === 'partial');
      const c = totalDebt <= 0 ? { line: '#1e8e3e', bg: '#e6f4ea', text: '#1e8e3e', tag: '' }
        : partial ? { line: '#f29900', bg: '#fef7e0', text: '#b06000', tag: 'Parcial' }
          : { line: '#d93025', bg: '#fce8e6', text: '#d93025', tag: '' };
      return `<div style="margin:10px 0;padding:10px 12px;border:2px solid ${c.line};background:${c.bg};border-radius:10px;display:flex;justify-content:space-between;align-items:center;">
        <div style="${label}margin:0;color:${c.text};">Deuda${c.tag ? ` · ${c.tag}` : ''}</div>
        <span style="font-size:16px;font-weight:700;color:${c.text};">S/ ${totalDebt.toFixed(2)}</span>
      </div>`;
    })()}

    <div style="padding-top:10px;border-top:1px solid #f1f3f4;">
      <div style="${label}">${invoices.length ? 'Facturas pendientes' : (groups.length ? 'Suscripciones' : 'Facturas pendientes')}</div>
      ${groups.length
      ? groups.map(subscriptionCard).join('')
      : `<div style="font-size:12px;color:${contact._invoicesError ? '#d93025' : '#9aa0a6'};padding-bottom:6px;">${contact._invoicesError ? 'No se pudieron cargar las facturas: ' + escapeHtml(contact._invoicesError) : 'Sin facturas pendientes'}</div>`}
    </div>
    ${legend}`;
}

function bindInvoiceRowClicks(container) {
  container.querySelectorAll('[data-invoice-id]').forEach(row => {
    row.addEventListener('mouseenter', () => { row.style.background = '#eef1f5'; });
    row.addEventListener('mouseleave', () => { row.style.background = '#f8f9fb'; });
    row.addEventListener('click', (e) => {
      e.stopPropagation();
      const subId = parseInt(row.dataset.subId);
      chrome.runtime.sendMessage(subId
        ? { action: 'openSubscription', model: row.dataset.subModel, id: subId }
        : { action: 'openInOdoo', model: 'account.move', id: parseInt(row.dataset.invoiceId), viewType: 'form' });
    });
  });
  container.querySelectorAll('[data-sub-card-id]').forEach(card => {
    card.addEventListener('mouseenter', () => { card.style.borderColor = '#1967d2'; card.style.boxShadow = '0 2px 8px rgba(25,103,210,.12)'; });
    card.addEventListener('mouseleave', () => { card.style.borderColor = '#e3e6eb'; card.style.boxShadow = 'none'; });
    card.addEventListener('click', () => {
      chrome.runtime.sendMessage({ action: 'openSubscription', model: card.dataset.subCardModel, id: parseInt(card.dataset.subCardId, 10) });
    });
  });
}

function formatOdooDate(val) {
  const m = String(val || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
}

function formatOdooDateTime(val) {
  const s = String(val || '').trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
  if (!m) return '';
  if (m[4] === undefined) return `${m[3]}/${m[2]}/${m[1]}`;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])));
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function daysAgoLabel(val) {
  const m = String(val || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return '';
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diff = Math.round((today - d) / 86400000);
  if (diff === 0) return 'hoy';
  if (diff === 1) return 'hace 1 día';
  if (diff > 1) return `hace ${diff} días`;
  if (diff === -1) return 'mañana';
  return `en ${Math.abs(diff)} días`;
}

function taskProjectStyle(project, name) {
  const s = `${project || ''} ${name || ''}`.toLowerCase();
  if (/retiro/.test(s)) return { bg: '#d93025', color: '#fff', label: 'R', full: project || 'Retiro' };
  if (/instalaci/.test(s)) return { bg: '#1e8e3e', color: '#fff', label: 'I', full: project || 'Instalaciones' };
  if (/mantenim/.test(s)) return { bg: '#1967d2', color: '#fff', label: 'M', full: project || 'Mantenimiento' };
  if (/visita|t[eé]cnic|traslado|alarmad|averia|soporte|migraci/.test(s)) return { bg: '#f5a600', color: '#111827', label: 'VT', full: project || 'Visita Técnica' };
  return { bg: '#1967d2', color: '#fff', label: (project || 'T').slice(0, 2).toUpperCase(), full: project || 'Tarea' };
}

function taskStageStyle(stage) {
  const s = String(stage || '').toLowerCase();
  if (/hecho|done|complet|finaliz/.test(s)) return { bg: '#e6f4ea', color: '#137333', border: '#a8dab5' };
  if (/cancel/.test(s)) return { bg: '#fce8e6', color: '#c5221f', border: '#f5c2c0' };
  if (/reprogram/.test(s)) return { bg: '#fef7e0', color: '#b06000', border: '#f8d27a' };
  if (/program/.test(s)) return { bg: '#e8f0fe', color: '#1967d2', border: '#aecbfa' };
  return { bg: '#f1f3f4', color: '#3c4043', border: '#dadce0' };
}

function buildTaskCardHtml(task, showRelativeDate) {
  const proj = taskProjectStyle(task.project, task.name);
  const st = taskStageStyle(task.stage);
  const dateStr = formatOdooDate(task.date);
  const rel = showRelativeDate ? daysAgoLabel(task.date || task.writeDate) : '';
  const obs = [
    task.obsReprog ? ['Reprog.', task.obsReprog] : null,
    task.obsTech ? ['Técnica', task.obsTech] : null,
    task.obsPlan ? ['Planif.', task.obsPlan] : null,
    task.obsOpe ? ['Oper.', task.obsOpe] : null
  ].filter(Boolean);
  const tagsHtml = (task.tags || []).map(tg =>
    `<span style="display:inline-block;font-size:10px;font-weight:700;padding:1px 6px;border-radius:6px;background:#e8f0fe;color:#1967d2;border:1px solid #d2e3fc;white-space:nowrap;">${escapeHtml(tg)}</span>`
  ).join('');

  return `<div data-task-id="${task.id}" title="Abrir tarea en Odoo" style="background:#f8f9fb;border:1px solid #e3e6eb;border-radius:10px;padding:9px 11px;margin-bottom:8px;cursor:pointer;transition:background .15s;">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:5px;margin-bottom:5px;flex-wrap:wrap;">
      <span title="${escapeHtml(proj.full)}" style="display:inline-block;padding:2px 8px;border-radius:999px;background:${proj.bg};color:${proj.color};font-size:10px;font-weight:800;letter-spacing:.3px;white-space:nowrap;">${escapeHtml(proj.label)}</span>
      <div style="display:flex;align-items:center;gap:4px;flex-wrap:wrap;justify-content:flex-end;">
        ${task.stage ? `<span style="display:inline-block;padding:1px 7px;border-radius:999px;background:${st.bg};color:${st.color};border:1px solid ${st.border};font-size:10px;font-weight:700;white-space:nowrap;">${escapeHtml(task.stage)}</span>` : ''}
        ${tagsHtml}
      </div>
    </div>
    <div style="font-size:12px;font-weight:700;color:#202124;line-height:1.35;word-break:break-word;">${escapeHtml(task.name)}</div>
    <div style="display:flex;flex-wrap:wrap;gap:5px 10px;margin-top:5px;font-size:11px;color:#5f6368;">
      ${dateStr ? `<span>📅 <b>${escapeHtml(dateStr)}</b>${rel ? ` <span style="color:#1967d2;">(${escapeHtml(rel)})</span>` : ''}</span>` : ''}
      ${task.horario ? `<span>🕒 ${escapeHtml(task.horario)}</span>` : ''}
      ${task.subCode ? `<span>#️⃣ ${escapeHtml(task.subCode)}</span>` : ''}
    </div>
    ${(task.technician || task.encargado) ? `<div style="display:flex;flex-wrap:wrap;gap:4px 10px;margin-top:4px;font-size:11px;color:#5f6368;">
      ${task.technician ? `<span title="Jefe técnico (Técnico asignado)">👷 <b>Jefe:</b> ${escapeHtml(task.technician)}</span>` : ''}
      ${task.encargado ? `<span title="Encargado de actividad">🔧 <b>Enc.:</b> ${escapeHtml(task.encargado)}</span>` : ''}
    </div>` : ''}
    ${obs.length ? `<div style="margin-top:6px;padding-top:5px;border-top:1px dashed #e3e6eb;font-size:11px;color:#3c4043;">
      ${obs.slice(0, 2).map(([lbl, txt]) => {
    const clean = String(txt).replace(/\s+/g, ' ').trim();
    const short = clean.length > 130 ? clean.slice(0, 130) + '…' : clean;
    return `<div title="${escapeHtml(clean)}" style="margin-top:2px;"><b style="color:#5f6368;">${lbl}:</b> ${escapeHtml(short)}</div>`;
  }).join('')}
    </div>` : ''}
  </div>`;
}

function buildTasksTabHtml(tasksState) {
  const label = 'font-size:11px;color:#9aa0a6;text-transform:uppercase;letter-spacing:.4px;margin-bottom:6px;font-weight:700;display:flex;align-items:center;justify-content:space-between;';
  if (!tasksState || tasksState.loading) {
    return `<div style="display:flex;align-items:center;gap:10px;padding:18px 4px;color:#5f6368;font-size:12px;">
      <div class="ucontact-spinner" style="width:18px;height:18px;border:2.5px solid #e0e0e0;border-top-color:#009ddf;border-radius:50%;flex-shrink:0;"></div>
      <span>Cargando tareas de Odoo...</span>
    </div>`;
  }
  if (tasksState.error) {
    return `<div style="padding:14px 10px;text-align:center;color:#d93025;font-size:12px;">
      No se pudieron cargar las tareas: ${escapeHtml(tasksState.error)}
    </div>`;
  }

  const inProg = tasksState.inProgress || [];
  const proc = tasksState.processed || [];
  const latestProc = proc[0] || null;
  const olderProc = proc.slice(1, 5);

  return `
    <div style="padding-top:10px;">
      <div style="${label}">
        <span>Tareas en proceso</span>
        <span style="padding:1px 7px;border-radius:999px;background:${inProg.length ? '#e8f0fe' : '#f1f3f4'};color:${inProg.length ? '#1967d2' : '#9aa0a6'};font-size:10px;">${inProg.length}</span>
      </div>
      ${inProg.length
      ? inProg.map(t => buildTaskCardHtml(t, false)).join('')
      : `<div style="font-size:12px;color:#9aa0a6;background:#f8f9fb;border:1px dashed #e3e6eb;border-radius:8px;padding:10px;text-align:center;margin-bottom:10px;">Sin tareas en proceso</div>`}
    </div>

    <div style="padding-top:10px;border-top:1px solid #f1f3f4;">
      <div style="${label}">
        <span>Última tarea procesada</span>
      </div>
      ${latestProc
      ? buildTaskCardHtml(latestProc, true)
      : `<div style="font-size:12px;color:#9aa0a6;background:#f8f9fb;border:1px dashed #e3e6eb;border-radius:8px;padding:10px;text-align:center;">Sin tareas procesadas</div>`}
      ${olderProc.length ? `
        <button type="button" class="ucontact-older-tasks-btn" style="width:100%;background:#fff;border:1px solid #dadce0;border-radius:8px;padding:6px 10px;font-size:11px;font-weight:600;color:#1967d2;cursor:pointer;margin-top:2px;">
          Ver anteriores (${olderProc.length})
        </button>
        <div class="ucontact-older-tasks-list" style="display:none;margin-top:8px;">
          ${olderProc.map(t => buildTaskCardHtml(t, true)).join('')}
        </div>` : ''}
    </div>
  `;
}

function bindTaskCardClicks(container) {
  container.querySelectorAll('[data-task-id]').forEach(row => {
    row.addEventListener('mouseenter', () => { row.style.background = '#eef1f5'; });
    row.addEventListener('mouseleave', () => { row.style.background = '#f8f9fb'; });
    row.addEventListener('click', () => {
      chrome.runtime.sendMessage({ action: 'openInOdoo', model: 'project.task', id: parseInt(row.dataset.taskId, 10), viewType: 'form' });
    });
  });
  const olderBtn = container.querySelector('.ucontact-older-tasks-btn');
  const olderList = container.querySelector('.ucontact-older-tasks-list');
  if (olderBtn && olderList) {
    olderBtn.addEventListener('click', () => {
      const open = olderList.style.display !== 'none';
      olderList.style.display = open ? 'none' : 'block';
      olderBtn.textContent = open ? `Ver anteriores (${olderList.querySelectorAll('[data-task-id]').length})` : 'Ocultar anteriores';
    });
  }
}

function ticketStageStyle(stage) {
  const s = String(stage || '').toLowerCase();
  if (/solucionad|resuelt|hecho|done/.test(s)) return { bg: '#e6f4ea', color: '#137333', border: '#a8dab5' };
  if (/finalizad|cerrad|closed/.test(s)) return { bg: '#f1f3f4', color: '#3c4043', border: '#dadce0' };
  if (/cancel/.test(s)) return { bg: '#fce8e6', color: '#c5221f', border: '#f5c2c0' };
  if (/proceso|atend/.test(s)) return { bg: '#fef7e0', color: '#b06000', border: '#f8d27a' };
  return { bg: '#e8f0fe', color: '#1967d2', border: '#aecbfa' };
}

function buildTicketCardHtml(ticket, showRelativeDate, accent = '#7b1fa2', fallbackTeam = 'Mesa de Ayuda', isNocMode = false) {
  const st = ticketStageStyle(ticket.stage);
  const dateStr = formatOdooDateTime(ticket.createDate || ticket.date);
  const rel = showRelativeDate ? daysAgoLabel(ticket.createDate || ticket.date || ticket.writeDate) : '';
  const descClean = htmlToText(ticket.description);
  const descShort = descClean.length > 140 ? descClean.slice(0, 140) + '…' : descClean;
  const actDate = ticket.activityDate ? daysAgoLabel(ticket.activityDate) : '';

  const subHeader = isNocMode
    ? ((ticket.motivo || ticket.affectedCount) ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:2px;">
        <div style="font-size:10px;font-weight:700;color:${accent};text-transform:uppercase;letter-spacing:.3px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(ticket.motivo || '')}</div>
        ${ticket.affectedCount ? `<span title="Clientes afectados en esta incidencia" style="flex-shrink:0;padding:1px 6px;border-radius:999px;background:${ticket.affectedCount > 1 ? '#fff3e0' : '#f1f3f4'};color:${ticket.affectedCount > 1 ? '#e65100' : '#5f6368'};border:1px solid ${ticket.affectedCount > 1 ? '#ffcc80' : '#dadce0'};font-size:10px;font-weight:700;white-space:nowrap;">👥 ${Number(ticket.affectedCount).toLocaleString('es-PE')} ${ticket.affectedCount === 1 ? 'afectado' : 'afectados'}</span>` : ''}
      </div>` : '')
    : (ticket.motivo ? `<div style="font-size:10px;font-weight:700;color:${accent};text-transform:uppercase;letter-spacing:.3px;margin-bottom:2px;">${escapeHtml(ticket.motivo)}</div>` : '');

  const nocObsEntries = isNocMode ? [
    ticket.obsAacc ? ['Obs. AACC', htmlToText(ticket.obsAacc)] : null,
    ticket.obsNoc ? ['Observación', htmlToText(ticket.obsNoc)] : null
  ].filter(e => e && e[1]) : [];

  const obsHtml = isNocMode
    ? (nocObsEntries.length
      ? `<div style="margin-top:6px;padding-top:5px;border-top:1px dashed #e3e6eb;font-size:11px;color:#3c4043;display:flex;flex-direction:column;gap:3px;">
          ${nocObsEntries.map(([lbl, txt]) => {
        const short = txt.length > 140 ? txt.slice(0, 140) + '…' : txt;
        return `<div title="${escapeHtml(txt)}"><b style="color:#5f6368;">${lbl}:</b> ${escapeHtml(short)}</div>`;
      }).join('')}
        </div>`
      : (descShort ? `<div title="${escapeHtml(descClean)}" style="margin-top:6px;padding-top:5px;border-top:1px dashed #e3e6eb;font-size:11px;color:#3c4043;">${escapeHtml(descShort)}</div>` : ''))
    : (descShort ? `<div title="${escapeHtml(descClean)}" style="margin-top:6px;padding-top:5px;border-top:1px dashed #e3e6eb;font-size:11px;color:#3c4043;">${escapeHtml(descShort)}</div>` : '');

  return `<div data-ticket-id="${ticket.id}" title="Abrir en Odoo" style="background:#f8f9fb;border:1px solid #e3e6eb;border-radius:10px;padding:9px 11px;margin-bottom:8px;cursor:pointer;transition:background .15s;">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:5px;">
      <span style="display:inline-block;padding:2px 7px;border-radius:999px;background:${accent};color:#fff;font-size:10px;font-weight:700;max-width:58%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(ticket.team || fallbackTeam)}</span>
      ${ticket.stage ? `<span style="display:inline-block;padding:1px 7px;border-radius:999px;background:${st.bg};color:${st.color};border:1px solid ${st.border};font-size:10px;font-weight:700;white-space:nowrap;">${escapeHtml(ticket.stage)}</span>` : ''}
    </div>
    ${subHeader}
    <div style="font-size:12px;font-weight:700;color:#202124;line-height:1.35;word-break:break-word;">${escapeHtml(ticket.name)}</div>
    ${ticket.activity ? `<div style="margin-top:5px;padding:4px 8px;border-radius:6px;background:#fef7e0;border:1px solid #f8d27a;color:#9a5200;font-size:11px;font-weight:600;">⏰ ${actDate ? `${escapeHtml(actDate)}: ` : ''}${escapeHtml(ticket.activity)}</div>` : ''}
    <div style="display:flex;flex-wrap:wrap;gap:5px 10px;margin-top:5px;font-size:11px;color:#5f6368;">
      ${dateStr ? `<span>📅 <b>${escapeHtml(dateStr)}</b>${rel ? ` <span style="color:${accent};">(${escapeHtml(rel)})</span>` : ''}</span>` : ''}
      ${ticket.assignee ? `<span>👤 ${escapeHtml(ticket.assignee)}</span>` : ''}
      ${isNocMode && ticket.canal ? `<span>📞 ${escapeHtml(ticket.canal)}</span>` : ''}
    </div>
    ${(ticket.diagnostico || ticket.solucion) ? `<div style="margin-top:5px;font-size:11px;color:#3c4043;display:flex;flex-direction:column;gap:2px;">
      ${ticket.diagnostico ? `<div><b style="color:#5f6368;">Diagnóstico:</b> ${escapeHtml(ticket.diagnostico)}</div>` : ''}
      ${ticket.solucion ? `<div><b style="color:#5f6368;">Solución:</b> ${escapeHtml(ticket.solucion)}</div>` : ''}
    </div>` : ''}
    ${(ticket.router || ticket.ponLog || ticket.nameMk) ? `<div style="display:flex;flex-wrap:wrap;gap:4px 8px;margin-top:4px;font-size:10px;color:#5f6368;">
      ${ticket.router ? `<span>🌐 <b>${escapeHtml(ticket.router)}</b></span>` : ''}
      ${ticket.ponLog ? `<span>🔌 ${escapeHtml(ticket.ponLog)}</span>` : ''}
      ${ticket.nameMk ? `<span>🏷️ ${escapeHtml(ticket.nameMk)}</span>` : ''}
    </div>` : ''}
    ${obsHtml}
  </div>`;
}

function buildTicketsTabHtml(ticketsState, opts = {}) {
  const accent = opts.accent || '#7b1fa2';
  const softBg = opts.softBg || '#f3e5f5';
  const loadingText = opts.loadingText || 'Cargando tickets de Odoo...';
  const errorPrefix = opts.errorPrefix || 'No se pudieron cargar los tickets: ';
  const inProgTitle = opts.inProgTitle || 'Tickets en proceso';
  const emptyInProg = opts.emptyInProg || 'Sin tickets en proceso';
  const procTitle = opts.procTitle || 'Último ticket procesado';
  const emptyProc = opts.emptyProc || 'Sin tickets procesados';
  const fallbackTeam = opts.fallbackTeam || 'Mesa de Ayuda';
  const isNocMode = !!opts.isNoc;

  const label = 'font-size:11px;color:#9aa0a6;text-transform:uppercase;letter-spacing:.4px;margin-bottom:6px;font-weight:700;display:flex;align-items:center;justify-content:space-between;';
  if (!ticketsState || ticketsState.loading) {
    return `<div style="display:flex;align-items:center;gap:10px;padding:18px 4px;color:#5f6368;font-size:12px;">
      <div class="ucontact-spinner" style="width:18px;height:18px;border:2.5px solid #e0e0e0;border-top-color:${accent};border-radius:50%;flex-shrink:0;"></div>
      <span>${loadingText}</span>
    </div>`;
  }
  if (ticketsState.error) {
    return `<div style="padding:14px 10px;text-align:center;color:#d93025;font-size:12px;">
      ${errorPrefix}${escapeHtml(ticketsState.error)}
    </div>`;
  }

  const inProg = ticketsState.inProgress || [];
  const proc = ticketsState.processed || [];
  const latestProc = proc[0] || null;
  const olderProc = proc.slice(1, 5);

  return `
    <div style="padding-top:10px;">
      <div style="${label}">
        <span>${inProgTitle}</span>
        <span style="padding:1px 7px;border-radius:999px;background:${inProg.length ? softBg : '#f1f3f4'};color:${inProg.length ? accent : '#9aa0a6'};font-size:10px;">${inProg.length}</span>
      </div>
      ${inProg.length
      ? inProg.map(t => buildTicketCardHtml(t, false, accent, fallbackTeam, isNocMode)).join('')
      : `<div style="font-size:12px;color:#9aa0a6;background:#f8f9fb;border:1px dashed #e3e6eb;border-radius:8px;padding:10px;text-align:center;margin-bottom:10px;">${emptyInProg}</div>`}
    </div>

    <div style="padding-top:10px;border-top:1px solid #f1f3f4;">
      <div style="${label}">
        <span>${procTitle}</span>
      </div>
      ${latestProc
      ? buildTicketCardHtml(latestProc, true, accent, fallbackTeam, isNocMode)
      : `<div style="font-size:12px;color:#9aa0a6;background:#f8f9fb;border:1px dashed #e3e6eb;border-radius:8px;padding:10px;text-align:center;">${emptyProc}</div>`}
      ${olderProc.length ? `
        <button type="button" class="ucontact-older-tickets-btn" style="width:100%;background:#fff;border:1px solid #dadce0;border-radius:8px;padding:6px 10px;font-size:11px;font-weight:600;color:${accent};cursor:pointer;margin-top:2px;">
          Ver anteriores (${olderProc.length})
        </button>
        <div class="ucontact-older-tickets-list" style="display:none;margin-top:8px;">
          ${olderProc.map(t => buildTicketCardHtml(t, true, accent, fallbackTeam, isNocMode)).join('')}
        </div>` : ''}
    </div>
  `;
}

function bindTicketCardClicks(container) {
  container.querySelectorAll('[data-ticket-id]').forEach(row => {
    row.addEventListener('mouseenter', () => { row.style.background = '#eef1f5'; });
    row.addEventListener('mouseleave', () => { row.style.background = '#f8f9fb'; });
    row.addEventListener('click', () => {
      chrome.runtime.sendMessage({ action: 'openInOdoo', model: 'helpdesk.ticket', id: parseInt(row.dataset.ticketId, 10), viewType: 'form' });
    });
  });
  const olderBtn = container.querySelector('.ucontact-older-tickets-btn');
  const olderList = container.querySelector('.ucontact-older-tickets-list');
  if (olderBtn && olderList) {
    olderBtn.addEventListener('click', () => {
      const open = olderList.style.display !== 'none';
      olderList.style.display = open ? 'none' : 'block';
      olderBtn.textContent = open ? `Ver anteriores (${olderList.querySelectorAll('[data-ticket-id]').length})` : 'Ocultar anteriores';
    });
  }
}

function showCustomerPopup(contacts, number, anchorRect) {
  if (!contacts || contacts.length === 0) {
    showNotFoundPopup(number, anchorRect);
    return;
  }
  hideCustomerPopup();
  activePopupNumber = normalizePhone(number);

  const shown = contacts.slice(0, 2);

  // Una ventana independiente por cliente (máx. 2), cada una movible y con su propio cierre
  const popups = shown.map((contact) => {
    const hasDebt = contact._debt && Number(contact._debt.totalDebt || 0) > 0;
    const popup = document.createElement('div');
    popup.className = 'ucontact-odoo-popup';
    popup.style.cssText = `
      position: fixed; z-index: 2147483647; width: min(340px, calc(100vw - 24px)); max-height: calc(100vh - 40px);
      display: flex; flex-direction: column;
      background: #fff; border-radius: 10px; border-top: 3px solid ${hasDebt ? '#d93025' : '#1e8e3e'};
      box-shadow: 0 6px 24px rgba(0,0,0,.16);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 13px; color: #202124; line-height: 1.4;
      overflow: hidden; animation: ucontactPopupIn .2s ease-out;
    `;

    const tabBtnBase = 'position:relative;flex:1;min-width:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;padding:6px 4px;border:none;border-bottom:2px solid transparent;background:transparent;font-family:inherit;font-size:10px;font-weight:700;color:#5f6368;cursor:pointer;white-space:nowrap;transition:color .15s,border-color .15s,background .15s;';
    const badgeBase = 'display:none;position:absolute;top:2px;right:6px;min-width:15px;height:15px;padding:0 4px;border-radius:999px;color:#fff;font-size:9px;font-weight:700;line-height:15px;text-align:center;';

    popup.innerHTML = `
      <div class="ucontact-popup-header" style="flex-shrink:0;cursor:move;user-select:none;padding:12px 16px 8px;display:flex;gap:8px;align-items:flex-start;">
        <div style="flex:1;min-width:0;">${buildContactHeaderHtml(contact)}</div>
        <button class="ucontact-popup-close" title="Cerrar" style="background:none;border:none;color:#9aa0a6;font-size:16px;cursor:pointer;padding:0 2px;line-height:1;">✕</button>
      </div>
      <div class="ucontact-popup-tabs" style="flex-shrink:0;display:flex;border-top:1px solid #eef0f3;border-bottom:1px solid #e3e6eb;background:#f8f9fb;padding:0 4px;">
        <button type="button" class="ucontact-tab-btn" data-tab="billing" style="${tabBtnBase}">
          <span style="font-size:13px;line-height:1;">💳</span><span>Fact.</span>
        </button>
        <button type="button" class="ucontact-tab-btn" data-tab="tasks" style="${tabBtnBase}">
          <span style="font-size:13px;line-height:1;">🛠️</span><span>Tareas</span>
          <span class="ucontact-tab-badge" data-badge="tasks" style="${badgeBase}background:#1967d2;"></span>
        </button>
        <button type="button" class="ucontact-tab-btn" data-tab="tickets" style="${tabBtnBase}">
          <span style="font-size:13px;line-height:1;">🛟</span><span>Tickets</span>
          <span class="ucontact-tab-badge" data-badge="tickets" style="${badgeBase}background:#7b1fa2;"></span>
        </button>
        <button type="button" class="ucontact-tab-btn" data-tab="noc" style="${tabBtnBase}">
          <span style="font-size:13px;line-height:1;">📞</span><span>NOC</span>
          <span class="ucontact-tab-badge" data-badge="noc" style="${badgeBase}background:#e65100;"></span>
        </button>
      </div>
      <div class="ucontact-popup-body" style="flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;padding:0 16px 14px;">
        <div class="ucontact-tab-panel" data-panel="billing">${buildContactBodyHtml(contact)}</div>
        <div class="ucontact-tab-panel" data-panel="tasks" style="display:none;"></div>
        <div class="ucontact-tab-panel" data-panel="tickets" style="display:none;"></div>
        <div class="ucontact-tab-panel" data-panel="noc" style="display:none;"></div>
      </div>
    `;

    let activeTab = 'billing';
    let tasksState = contact._tasksCache || { loading: true };
    let ticketsState = contact._ticketsCache || { loading: true };
    let nocState = contact._nocCache || { loading: true };

    const tabAccents = { billing: '#1967d2', tasks: '#1967d2', tickets: '#7b1fa2', noc: '#e65100' };
    const updateTabStyles = () => {
      popup.querySelectorAll('.ucontact-tab-btn').forEach(btn => {
        const on = btn.dataset.tab === activeTab;
        const accent = tabAccents[btn.dataset.tab] || '#1967d2';
        btn.style.color = on ? accent : '#5f6368';
        btn.style.borderBottomColor = on ? accent : 'transparent';
        btn.style.background = on ? '#fff' : 'transparent';
      });
      popup.querySelectorAll('.ucontact-tab-panel').forEach(p => {
        p.style.display = p.dataset.panel === activeTab ? 'block' : 'none';
      });
    };

    const setBadge = (name, state) => {
      const badge = popup.querySelector(`[data-badge="${name}"]`);
      if (!badge) return;
      const count = state && !state.loading && !state.error ? (state.totalInProgress || 0) : 0;
      if (count > 0) {
        badge.textContent = String(count);
        badge.style.display = 'inline-block';
      } else {
        badge.style.display = 'none';
      }
    };

    const renderTasksPanel = () => {
      const panel = popup.querySelector('[data-panel="tasks"]');
      if (!panel) return;
      panel.innerHTML = buildTasksTabHtml(tasksState);
      bindTaskCardClicks(panel);
      setBadge('tasks', tasksState);
    };

    const renderTicketsPanel = () => {
      const panel = popup.querySelector('[data-panel="tickets"]');
      if (!panel) return;
      panel.innerHTML = buildTicketsTabHtml(ticketsState);
      bindTicketCardClicks(panel);
      setBadge('tickets', ticketsState);
    };

    const renderNocPanel = () => {
      const panel = popup.querySelector('[data-panel="noc"]');
      if (!panel) return;
      panel.innerHTML = buildTicketsTabHtml(nocState, {
        isNoc: true,
        accent: '#e65100',
        softBg: '#fff3e0',
        loadingText: 'Cargando incidencias NOC...',
        errorPrefix: 'No se pudieron cargar incidencias NOC: ',
        inProgTitle: 'Incidencias NOC en proceso',
        emptyInProg: 'Sin incidencias NOC en proceso',
        procTitle: 'Última incidencia procesada',
        emptyProc: 'Sin incidencias NOC procesadas',
        fallbackTeam: 'NOC'
      });
      bindTicketCardClicks(panel);
      setBadge('noc', nocState);
    };

    popup.querySelectorAll('.ucontact-tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        activeTab = btn.dataset.tab;
        updateTabStyles();
        if (activeTab === 'tasks') renderTasksPanel();
        if (activeTab === 'tickets') renderTicketsPanel();
        if (activeTab === 'noc') renderNocPanel();
      });
    });

    updateTabStyles();

    const commercialId = Array.isArray(contact.commercial_partner_id) ? contact.commercial_partner_id[0] : contact.id;

    // Carga tareas y tickets/NOC en segundo plano para mostrar los badges sin demorar Facturación
    if (contact._tasksCache) {
      renderTasksPanel();
    } else {
      chrome.runtime.sendMessage({ action: 'fetchPartnerTasks', partnerId: contact.id, commercialPartnerId: commercialId }).then((res) => {
        tasksState = res || { error: 'Sin respuesta' };
        contact._tasksCache = tasksState;
        if (popup.isConnected) renderTasksPanel();
      }).catch(() => {
        tasksState = { error: 'No se pudo consultar Odoo' };
        if (popup.isConnected) renderTasksPanel();
      });
    }

    if (contact._ticketsCache && contact._nocCache) {
      renderTicketsPanel();
      renderNocPanel();
    } else {
      chrome.runtime.sendMessage({ action: 'fetchPartnerTickets', partnerId: contact.id, commercialPartnerId: commercialId }).then((res) => {
        if (!res || res.error) {
          const err = { error: res?.error || 'Sin respuesta' };
          ticketsState = err;
          nocState = err;
        } else {
          ticketsState = res;
          nocState = res.noc || { inProgress: [], processed: [], totalInProgress: 0 };
        }
        contact._ticketsCache = ticketsState;
        contact._nocCache = nocState;
        if (popup.isConnected) {
          renderTicketsPanel();
          renderNocPanel();
        }
      }).catch(() => {
        const err = { error: 'No se pudo consultar Odoo' };
        ticketsState = err;
        nocState = err;
        if (popup.isConnected) {
          renderTicketsPanel();
          renderNocPanel();
        }
      });
    }

    popup.querySelector('.ucontact-popup-close').addEventListener('click', (e) => {
      e.stopPropagation();
      removePopup(popup);
    });

    bindInvoiceRowClicks(popup);

    document.body.appendChild(popup);
    makePopupDraggable(popup);
    activePopups.push(popup);
    return popup;
  });

  // Más de 2 contactos con el mismo número: ventana aparte con la lista completa
  if (contacts.length > 2) popups.push(contactListPopup(contacts, number, shown.length));

  // La primera junto al softphone (o a la derecha del modal); las demás a su lado sin tapar el modal
  positionPopup(popups[0], anchorRect);
  const gap = 12;
  for (let i = 1; i < popups.length; i++) {
    const prev = popups[i - 1].getBoundingClientRect();
    const w = popups[i].offsetWidth;
    let left;
    if (anchorRect && anchorRect.placeRight && i === 1 && anchorRect.left - w - gap >= gap) {
      left = anchorRect.left - w - gap;
    } else {
      left = prev.left - w - gap;
      if (left < gap) left = Math.min(prev.right + gap, window.innerWidth - w - gap);
    }
    popups[i].style.top = `${prev.top}px`;
    popups[i].style.left = `${Math.max(gap, left)}px`;
  }
}

function contactListPopup(contacts, number, shownCount) {
  const popup = document.createElement('div');
  popup.className = 'ucontact-odoo-popup';
  popup.style.cssText = `
    position: fixed; z-index: 2147483647; width: 300px; max-height: calc(100vh - 40px);
    background: #fff; border-radius: 10px; border-top: 3px solid #f29900;
    box-shadow: 0 6px 24px rgba(0,0,0,.16);
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    font-size: 13px; color: #202124; line-height: 1.4;
    overflow-y: auto; overflow-x: hidden; animation: ucontactPopupIn .2s ease-out;
  `;
  const rows = contacts.map((c, i) => {
    const docType = Array.isArray(c.l10n_latam_identification_type_id) ? c.l10n_latam_identification_type_id[1] : 'DNI';
    const tags = [i < shownCount ? 'En pantalla' : '', c._hasInvoices ? 'Con facturas' : ''].filter(Boolean);
    return `<div data-partner-id="${c.id}" title="Abrir contacto en Odoo" style="background:#f8f9fb;border:1px solid #e3e6eb;border-radius:10px;padding:8px 10px;margin-bottom:6px;cursor:pointer;transition:background .15s;">
      <div style="font-weight:700;">${escapeHtml(c.name || '')}</div>
      ${c.vat ? `<div style="font-size:12px;color:#5f6368;">${escapeHtml(`${docType} ${c.vat}`)}</div>` : ''}
      ${formatPhonesHtml(c)}
      ${tags.length ? `<div style="margin-top:4px;display:flex;gap:4px;">${tags.map(t => `<span style="font-size:10px;padding:1px 6px;border-radius:8px;background:${t === 'En pantalla' ? '#e8f0fe;color:#1967d2' : '#e6f4ea;color:#1e8e3e'};">${t}</span>`).join('')}</div>` : ''}
    </div>`;
  }).join('');

  popup.innerHTML = `
    <div class="ucontact-popup-header" style="cursor:move;user-select:none;padding:14px 16px 10px;display:flex;gap:8px;align-items:flex-start;">
      <div style="flex:1;min-width:0;">
        <div style="font-size:15px;font-weight:600;">${contacts.length} contactos con este número</div>
        <div style="font-size:12px;color:#5f6368;margin-top:2px;">${escapeHtml(number || '')}</div>
      </div>
      <button class="ucontact-popup-close" title="Cerrar" style="background:none;border:none;color:#9aa0a6;font-size:16px;cursor:pointer;padding:0 2px;line-height:1;">✕</button>
    </div>
    <div style="padding:0 16px 14px;">${rows}</div>
  `;
  popup.querySelector('.ucontact-popup-close').addEventListener('click', (e) => { e.stopPropagation(); removePopup(popup); });
  popup.querySelectorAll('[data-partner-id]').forEach(row => {
    row.addEventListener('mouseenter', () => { row.style.background = '#eef1f5'; });
    row.addEventListener('mouseleave', () => { row.style.background = '#f8f9fb'; });
    row.addEventListener('click', () => chrome.runtime.sendMessage({ action: 'openInOdoo', model: 'res.partner', id: parseInt(row.dataset.partnerId), viewType: 'form' }));
  });
  document.body.appendChild(popup);
  makePopupDraggable(popup);
  activePopups.push(popup);
  return popup;
}

function makePopupDraggable(popup, headerSelector = '.ucontact-popup-header', closeSelector = '.ucontact-popup-close') {
  const header = popup.querySelector(headerSelector);
  if (!header) return;
  let isDragging = false, dragStartX, dragStartY, origX, origY;
  const pad = 8;
  header.addEventListener('mousedown', (e) => {
    if (e.target.closest(closeSelector)) return;
    isDragging = true;
    const rect = popup.getBoundingClientRect();
    origX = rect.left; origY = rect.top;
    dragStartX = e.clientX; dragStartY = e.clientY;
    popup.style.transition = 'none';
    popup.style.animation = 'none';
    e.preventDefault();
  });
  const onMouseMove = (e) => {
    if (!isDragging) return;
    const rawLeft = origX + (e.clientX - dragStartX);
    const rawTop = origY + (e.clientY - dragStartY);
    const maxLeft = Math.max(pad, window.innerWidth - popup.offsetWidth - pad);
    const headerHeight = Math.max(header.offsetHeight || 48, 48);
    const maxTop = Math.max(pad, window.innerHeight - headerHeight - pad);
    popup.style.left = Math.min(Math.max(pad, rawLeft), maxLeft) + 'px';
    popup.style.top = Math.min(Math.max(pad, rawTop), maxTop) + 'px';
  };
  const onMouseUp = () => {
    if (!isDragging) return;
    isDragging = false;
    popup.style.transition = '';
  };
  document.addEventListener('mousemove', onMouseMove);
  document.addEventListener('mouseup', onMouseUp);
  popup._cleanupDrag = () => {
    document.removeEventListener('mousemove', onMouseMove);
    document.removeEventListener('mouseup', onMouseUp);
  };
}

function positionPopup(popup, anchorRect) {
  const pad = 12;
  let top = 80;
  let left = Math.max(pad, window.innerWidth - popup.offsetWidth - pad);

  if (anchorRect && anchorRect.placeRight) {
    top = Math.max(pad, anchorRect.top);
    const rightPos = anchorRect.right + pad;
    if (rightPos + popup.offsetWidth + pad <= window.innerWidth) {
      left = rightPos;
    } else if (anchorRect.left - popup.offsetWidth - pad >= pad) {
      left = anchorRect.left - popup.offsetWidth - pad;
    } else {
      left = Math.max(pad, window.innerWidth - popup.offsetWidth - pad);
    }
  } else if (anchorRect && anchorRect.placeLeft) {
    top = Math.max(pad, anchorRect.top);
    const leftPos = anchorRect.left - popup.offsetWidth - pad;
    if (leftPos >= pad) {
      left = leftPos;
    } else if (anchorRect.right + popup.offsetWidth + pad <= window.innerWidth) {
      left = anchorRect.right + pad;
    } else {
      left = pad;
    }
  } else if (anchorRect) {
    const spaceBelow = window.innerHeight - anchorRect.bottom;
    const spaceAbove = anchorRect.top;
    if (spaceBelow > popup.offsetHeight + 20) {
      top = anchorRect.bottom + 8;
    } else if (spaceAbove > popup.offsetHeight + 20) {
      top = anchorRect.top - popup.offsetHeight - 8;
    } else {
      top = Math.max(pad, anchorRect.top);
    }
    left = Math.min(anchorRect.left, window.innerWidth - popup.offsetWidth - pad);
    left = Math.max(pad, left);
  }

  popup.style.top = `${top}px`;
  popup.style.left = `${left}px`;
}

function removePopup(popup) {
  if (!popup || !popup.parentNode) return;
  if (popup._autoTimeout) clearTimeout(popup._autoTimeout);
  if (popup._cleanupDrag) popup._cleanupDrag();
  popup.remove();
  const idx = activePopups.indexOf(popup);
  if (idx >= 0) activePopups.splice(idx, 1);
  if (activePopups.length === 0) activePopupNumber = '';
}

function hideCustomerPopup() {
  while (activePopups.length > 0) {
    const p = activePopups[0];
    removePopup(p);
  }
}

function showNotFoundPopup(number, anchorRect) {
  hideCustomerPopup();
  activePopupNumber = normalizePhone(number);
  const errorMsg = lookupErrors[number] || '';
  const popup = document.createElement('div');
  popup.id = 'ucontact-odoo-popup';
  popup.style.cssText = `
    position: fixed; z-index: 2147483647;
    background: white; border-radius: 12px;
    box-shadow: 0 8px 40px rgba(0,0,0,0.18), 0 2px 8px rgba(0,0,0,0.08);
    padding: 0; min-width: 280px; max-width: 360px;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    font-size: 14px; color: #1a1a1a; line-height: 1.4;
    overflow: hidden; animation: ucontactPopupIn 0.25s ease-out;
    cursor: default;
  `;

  popup.innerHTML = `
    <div id="ucontact-popup-header" style="cursor: move; background: ${errorMsg ? 'linear-gradient(135deg, #e06666, #b03a2e)' : 'linear-gradient(135deg, #888, #555)'}; padding: 14px 20px; display: flex; align-items: center; gap: 12px; user-select: none;">
      <div style="width: 36px; height: 36px; border-radius: 50%; background: rgba(255,255,255,0.2); display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="white">
          <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/>
        </svg>
      </div>
      <div style="flex:1;">
        <div style="font-size: 15px; font-weight: 600; color: white;">${errorMsg ? 'Error al consultar Odoo' : 'Cliente no encontrado'}</div>
        <div style="font-size: 12px; color: rgba(255,255,255,0.7); margin-top: 1px;">${escapeHtml(number)}</div>
      </div>
      <button id="ucontact-popup-close" style="background: rgba(255,255,255,0.15); border: none; border-radius: 50%; width: 26px; height: 26px; color: white; font-size: 14px; cursor: pointer; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">✕</button>
    </div>
    <div style="padding: 20px; text-align: center;">
      ${errorMsg ? `<div style="font-size: 13px; color: #b03a2e; word-wrap: break-word;">${escapeHtml(errorMsg)}</div>` : `
      <div style="font-size: 13px; color: #888; margin-bottom: 4px;">El número no está registrado</div>
      <div style="font-size: 12px; color: #aaa;">en Odoo como contacto</div>`}
    </div>
  `;

  popup.querySelector('#ucontact-popup-close').addEventListener('click', (e) => {
    e.stopPropagation();
    removePopup(popup);
  });

  makePopupDraggable(popup, '#ucontact-popup-header', '#ucontact-popup-close');

  document.body.appendChild(popup);
  positionPopupSimple(popup, anchorRect && (anchorRect.placeRight || anchorRect.placeLeft) ? anchorRect : null);

  activePopups.push(popup);
}

function showLoadingPopup(number, anchorRect) {
  hideCustomerPopup();
  const popup = document.createElement('div');
  popup.id = 'ucontact-odoo-popup';
  popup.style.cssText = `
    position: fixed; z-index: 2147483647;
    background: white; border-radius: 12px;
    box-shadow: 0 8px 40px rgba(0,0,0,0.18), 0 2px 8px rgba(0,0,0,0.08);
    padding: 0; min-width: 260px;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    font-size: 14px; color: #1a1a1a; line-height: 1.4;
    overflow: hidden; animation: ucontactPopupIn 0.25s ease-out;
    cursor: default;
  `;

  popup.innerHTML = `
    <div style="padding: 20px 24px; display: flex; align-items: center; gap: 14px;">
      <div class="ucontact-spinner" style="width: 22px; height: 22px; border: 3px solid #e0e0e0; border-top-color: #009ddf; border-radius: 50%; flex-shrink: 0;"></div>
      <div>
        <div style="font-size: 14px; font-weight: 600; color: #333;">Buscando en Odoo...</div>
        <div style="font-size: 12px; color: #999; margin-top: 2px;">${escapeHtml(number)}</div>
      </div>
    </div>
  `;

  document.body.appendChild(popup);
  positionPopupSimple(popup, anchorRect);

  activePopups.push(popup);
}

function positionPopupSimple(popup, anchorRect) {
  const pad = 12;
  popup.style.top = `${80}px`;
  popup.style.left = `${Math.max(pad, window.innerWidth - popup.offsetWidth - pad)}px`;
  if (anchorRect && anchorRect.placeRight) {
    popup.style.top = `${Math.max(pad, anchorRect.top)}px`;
    const rightPos = anchorRect.right + pad;
    if (rightPos + popup.offsetWidth + pad <= window.innerWidth) {
      popup.style.left = `${rightPos}px`;
    } else if (anchorRect.left - popup.offsetWidth - pad >= pad) {
      popup.style.left = `${anchorRect.left - popup.offsetWidth - pad}px`;
    }
  } else if (anchorRect && anchorRect.placeLeft) {
    popup.style.top = `${Math.max(pad, anchorRect.top)}px`;
    const leftPos = anchorRect.left - popup.offsetWidth - pad;
    if (leftPos >= pad) {
      popup.style.left = `${leftPos}px`;
    } else if (anchorRect.right + popup.offsetWidth + pad <= window.innerWidth) {
      popup.style.left = `${anchorRect.right + pad}px`;
    } else {
      popup.style.left = `${pad}px`;
    }
  } else if (anchorRect) {
    const spaceBelow = window.innerHeight - anchorRect.bottom;
    if (spaceBelow > popup.offsetHeight + 20) popup.style.top = `${anchorRect.bottom + 8}px`;
    else popup.style.top = `${Math.max(pad, anchorRect.top)}px`;
    popup.style.left = `${Math.max(pad, Math.min(anchorRect.left, window.innerWidth - popup.offsetWidth - pad))}px`;
  }
}

function broadcastToPopup(msg) {
  chrome.runtime.sendMessage(msg).catch(() => { });
}

function formatPhonesHtml(contact) {
  const phones = [contact.phone, contact.mobile].map(v => String(v || '').trim()).filter(Boolean);
  if (!phones.length) return '';
  const baseStyle = 'display:inline-block;font-size:12px;padding:2px 8px;border-radius:6px;line-height:1.4;word-break:break-word;';
  const lines = phones.map(p => {
    const hasLetters = /\p{L}/u.test(p);
    const style = hasLetters
      ? `${baseStyle}color:#d93025;background:#fce8e6;border:1px solid #d93025;font-weight:600;`
      : `${baseStyle}color:#5f6368;background:#f8f9fb;border:1px solid #d2d6dc;`;
    return `<div><span style="${style}">${escapeHtml(p)}</span></div>`;
  });
  return `<div style="display:flex;flex-direction:column;gap:4px;margin-top:6px;">${lines.join('')}</div>`;
}

function htmlToText(html) {
  if (!html || html === false) return '';
  const spaced = String(html).replace(/<\/(?:p|div|li|tr)>|<br\s*\/?>/gi, ' ');
  const doc = new DOMParser().parseFromString(spaced, 'text/html');
  return (doc.body.textContent || '').replace(/\s+/g, ' ').trim();
}

function escapeHtml(text) {
  if (!text) return '';
  const div = document.createElement('div');
  div.textContent = String(text);
  return div.innerHTML;
}

// Direcciones del servicio (entrega de las suscripciones); si no hay, la de la ficha
function serviceAddresses(contact) {
  const out = [];
  for (const o of contact._saleOrders || []) {
    const ps = o.partner_shipping_id;
    if (!Array.isArray(ps) || ps[0] === contact.id) continue;
    const addr = String(ps[1] || '').replace(/^[^,]+,\s*/, '').trim();
    if (addr && !out.includes(addr)) out.push(addr);
  }
  if (out.length) return out.slice(0, 3);
  const name = (v) => Array.isArray(v) ? v[1] : (v || '');
  const own = [contact.street, contact.street2, contact.city, name(contact.state_id).replace(/\s*\([A-Z]{2}\)$/, '')]
    .filter(p => p && p !== contact.name).join(', ');
  return own ? [own] : [];
}

// Meses completos desde el inicio hasta la suspensión/baja (o hasta hoy si sigue activa)
function subscriptionMonths(sub) {
  const parse = v => { const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? [+m[1], +m[2], +m[3]] : null; };
  const start = parse(sub && sub.startDate);
  if (!start) return '—';
  const t = new Date();
  const end = parse(sub.suspDate) || [t.getFullYear(), t.getMonth() + 1, t.getDate()];
  let months = (end[0] - start[0]) * 12 + (end[1] - start[1]);
  if (end[2] < start[2]) months--;
  months = Math.max(0, months);
  return `${months} mes${months === 1 ? '' : 'es'}`;
}

function invoiceStatus(paymentState) {
  switch (paymentState) {
    case 'paid': return { label: 'Pagada', bg: '#e6f4ea', text: '#1e8e3e' };
    case 'in_payment': return { label: 'En pago', bg: '#e8f4fd', text: '#0064b4' };
    case 'partial': return { label: 'Parcial', bg: '#fef7e0', text: '#f29900' };
    case 'reversed': return { label: 'Revertida', bg: '#f0f0f0', text: '#777' };
    default: return { label: 'Pendiente', bg: '#fce8e6', text: '#d93025' };
  }
}

function injectCustomerPopupStyles() {
  const style = document.createElement('style');
  style.id = 'ucontact-odoo-styles';
  style.textContent = `
    @keyframes ucontactPopupIn {
      from { opacity: 0; transform: translateY(-12px) scale(0.96); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    @keyframes ucontactSpinner {
      to { transform: rotate(360deg); }
    }
    #ucontact-odoo-popup {
      animation: ucontactPopupIn 0.25s ease-out;
    }
    .ucontact-spinner {
      animation: ucontactSpinner 0.8s linear infinite !important;
    }
    .ucontact-odoo-btn:hover {
      opacity: 0.9;
    }
    .ucontact-odoo-btn:active {
      transform: scale(0.97);
    }
  `;
  document.head.appendChild(style);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
