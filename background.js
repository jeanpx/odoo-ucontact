const STORAGE_KEYS = { CONFIG: 'ucontact_config', CALL_LOG: 'call_log' };
const CALL_STATE = { IDLE: 'idle', CALLING: 'calling', ON_CALL: 'on_call', RINGING: 'ringing' };

let state = {
  callState: CALL_STATE.IDLE,
  currentCallId: null,
  callStartTime: null,
  currentDestination: null,
  callerInfo: null,
  lastNumberLookup: null,
  lastLookupResult: null,
  lastLookupTime: 0,
  lastOdooAuth: null,
  lastOdooAuthTime: 0,
  partnerFields: null,
  subscriptionFields: null,
  lastAuthError: null
};

async function getConfig() {
  const r = await chrome.storage.sync.get(STORAGE_KEYS.CONFIG);
  return r[STORAGE_KEYS.CONFIG] || {};
}

async function saveConfig(config) {
  await chrome.storage.sync.set({ [STORAGE_KEYS.CONFIG]: config });
}

async function getCallLog() {
  const r = await chrome.storage.local.get(STORAGE_KEYS.CALL_LOG);
  return r[STORAGE_KEYS.CALL_LOG] || [];
}

async function addCallLogEntry(entry) {
  const log = await getCallLog();
  log.unshift({ ...entry, timestamp: new Date().toISOString() });
  if (log.length > 100) log.length = 100;
  await chrome.storage.local.set({ [STORAGE_KEYS.CALL_LOG]: log });
}

function getAuthHeaders(config) {
  if (config.authMethod === 'token' && config.apiToken)
    return { 'Authorization': `Bearer ${config.apiToken}` };
  return {};
}

async function apiRequest(config, endpoint, params) {
  const base = config.instance
    ? `https://${config.instance}/Integra/resources`
    : `${config.customUrl}/Integra/resources`;
  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    ...getAuthHeaders(config)
  };
  if (config.authMethod === 'credentials' && config.sessionToken)
    headers['Authorization'] = `Basic ${btoa(`${config.username}:${config.sessionToken}`)}`;
  const body = params ? new URLSearchParams(params).toString() : '';
  const res = await fetch(`${base}${endpoint}`, { method: 'POST', headers, body });
  return res.text();
}

async function authenticate(config) {
  if (config.authMethod === 'token' && config.apiToken)
    return { success: true };
  if (config.authMethod === 'credentials' && config.username && config.password) {
    try {
      const r = await apiRequest(config, '/auth/getUserToken', { user: config.username, password: config.password });
      if (r && r !== '0') { config.sessionToken = r.trim(); await saveConfig(config); return { success: true }; }
      return { success: false, error: 'Credenciales inválidas' };
    } catch (e) { return { success: false, error: e.message }; }
  }
  return { success: false, error: 'Configuración incompleta' };
}

async function makeCall(destination) {
  const config = await getConfig();
  if (!config.instance && !config.customUrl) return { success: false, error: 'Servidor no configurado' };
  const auth = await authenticate(config);
  if (!auth.success) return auth;
  try {
    const params = {
      callerid: config.callerId || config.agentPhone || '',
      agent: config.agentName || '',
      phone: config.agentPhone || '',
      tech: config.tech || 'SIP',
      context: config.context || '',
      outqueue: config.outqueue || '',
      destination
    };
    const result = await apiRequest(config, '/Agents/AgentCall', params);
    if (result && result !== '0') {
      state.callState = CALL_STATE.CALLING;
      state.currentCallId = result.trim();
      state.currentDestination = destination;
      state.callStartTime = Date.now();
      await addCallLogEntry({ type: 'outbound', direction: 'outbound', number: destination, status: 'initiated', callId: state.currentCallId });
      updateBadge();
      broadcast({ type: 'callState', state: state.callState, destination, callId: state.currentCallId });
      setTimeout(() => { if (state.callState === CALL_STATE.CALLING) { state.callState = CALL_STATE.ON_CALL; updateBadge(); broadcast({ type: 'callState', state: state.callState }); } }, 5000);
      return { success: true, callId: result.trim() };
    }
    return { success: false, error: 'No se obtuvo ID de llamada' };
  } catch (err) { state.callState = CALL_STATE.IDLE; updateBadge(); return { success: false, error: err.message }; }
}

async function hangUp() {
  const config = await getConfig();
  if (state.currentCallId) {
    try { await apiRequest(config, '/Agents/HangupPhone', { callId: state.currentCallId }); } catch (e) { }
    const duration = state.callStartTime ? Math.round((Date.now() - state.callStartTime) / 1000) : 0;
    await addCallLogEntry({ type: 'outbound', direction: 'outbound', number: state.currentDestination, status: 'completed', callId: state.currentCallId, duration });
  }
  state.callState = CALL_STATE.IDLE;
  state.currentCallId = null;
  state.currentDestination = null;
  state.callStartTime = null;
  updateBadge();
  broadcast({ type: 'callState', state: state.callState });
  return { success: true };
}

async function getStatus() {
  const config = await getConfig();
  return {
    connected: !!(config.instance || config.customUrl),
    callState: state.callState,
    currentCall: state.currentCallId ? { id: state.currentCallId, destination: state.currentDestination, startTime: state.callStartTime } : null,
    config: { instance: config.instance || config.customUrl || '', authMethod: config.authMethod || 'token' }
  };
}

// Quita el prefijo internacional de Perú con el que uContact entrega algunas llamadas:
// 01151919630893 / 00151919630893 / 0051919630893 / 51919630893 -> 919630893
// Tras el "51" quedan 9 dígitos (celular) u 8 (fijo con código de área).
function normalizePhone(number) {
  const digits = String(number || '').replace(/[^0-9]/g, '');
  const m = digits.match(/^(?:0+1*)?51(\d{8,9})$/);
  return m ? m[1] : digits;
}

async function lookupInOdoo(number) {
  const config = await getConfig();
  const clean = normalizePhone(number);
  console.log('[Odoo Lookup] Looking up number:', number, 'cleaned:', clean);
  if (clean.length < 7) {
    console.log('[Odoo Lookup] Number too short');
    return null;
  }

  if (state.lastNumberLookup === clean && state.lastLookupResult && (Date.now() - state.lastLookupTime < 60000)) {
    console.log('[Odoo Lookup] Using cached result');
    return state.lastLookupResult;
  }

  let records = null;

  if (config.odooUrl && config.odooDb) {
    console.log('[Odoo Lookup] Calling lookupViaJsonRpc');
    records = await lookupViaJsonRpc(config, clean);
  } else {
    console.log('[Odoo Lookup] Odoo not configured');
    return { error: 'Odoo no está configurado. Abre las opciones de la extensión.' };
  }

  if (records && records.error) {
    console.log('[Odoo Lookup] Error:', records.error);
    return records;
  }

  if (records && records.length > 0) {
    console.log('[Odoo Lookup] Found records:', records.length);
    state.lastNumberLookup = clean;
    state.lastLookupResult = records;
    state.lastLookupTime = Date.now();
    return records;
  }

  console.log('[Odoo Lookup] No records found');
  return null;
}

async function postJson(url, payload) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      redirect: 'follow',
      signal: controller.signal,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'call', params: payload })
    });
    const text = await res.text();
    try { return JSON.parse(text); } catch (e) {
      return { error: { message: `Respuesta inválida de Odoo (HTTP ${res.status})` } };
    }
  } catch (e) {
    return { error: { message: e.name === 'AbortError' ? 'Odoo no respondió a tiempo' : e.message } };
  } finally {
    clearTimeout(timeout);
  }
}

function rpcError(data) {
  return data?.error ? (data.error.data?.message || data.error.message || 'Error desconocido') : null;
}

// Devuelve { uid, db, login, mode: 'apikey'|'session', key? } o null (motivo en state.lastAuthError)
async function authenticateOdoo(config, force) {
  const baseUrl = config.odooUrl.replace(/\/+$/, '');

  // Use cached auth if less than 5 minutes old
  if (!force && state.lastOdooAuth && (Date.now() - state.lastOdooAuthTime < 300000)) {
    console.log('[Odoo Auth] Using cached session');
    return state.lastOdooAuth;
  }

  const login = config.odooUsername || 'admin';
  const db = config.odooDb;
  const errors = [];
  let auth = null;

  // 1) API Key: solo es válida en la API externa (/jsonrpc), NO en el login web
  if (config.odooApiKey) {
    const data = await postJson(`${baseUrl}/jsonrpc`, { service: 'common', method: 'authenticate', args: [db, login, config.odooApiKey, {}] });
    if (data.result) auth = { uid: data.result, db, login, mode: 'apikey', key: config.odooApiKey };
    else errors.push(`API Key: ${rpcError(data) || 'usuario o API Key inválidos'}`);
  }

  // 2) Usuario y contraseña: login web
  if (!auth && config.odooPassword) {
    const data = await postJson(`${baseUrl}/web/session/authenticate`, { db, login, password: config.odooPassword });
    if (data.result?.uid) auth = { uid: data.result.uid, db, login, mode: 'session' };
    else errors.push(`Contraseña: ${rpcError(data) || 'usuario o contraseña inválidos'}`);
  }

  // 3) Sesión de Odoo ya abierta en este navegador
  if (!auth) {
    const data = await postJson(`${baseUrl}/web/session/get_session_info`, {});
    if (data.result?.uid) auth = { uid: data.result.uid, db: data.result.db || db, login: data.result.username || login, mode: 'session' };
    else errors.push('No hay una sesión de Odoo abierta en el navegador');
  }

  if (!auth) {
    state.lastAuthError = errors.join(' · ');
    console.log('[Odoo Auth] Failed:', state.lastAuthError);
    return null;
  }
  console.log('[Odoo Auth] Authenticated as uid:', auth.uid, 'mode:', auth.mode);
  state.lastAuthError = null;
  state.lastOdooAuth = auth;
  state.lastOdooAuthTime = Date.now();
  return auth;
}

async function odooCall(config, model, method, args, kwargs, retried) {
  const baseUrl = config.odooUrl.replace(/\/+$/, '');
  const auth = state.lastOdooAuth;
  const send = (kw) => auth?.mode === 'apikey'
    ? postJson(`${baseUrl}/jsonrpc`, { service: 'object', method: 'execute_kw', args: [auth.db, auth.uid, auth.key, model, method, args, kw] })
    : postJson(`${baseUrl}/web/dataset/call_kw`, { model, method, args, kwargs: kw });

  // Idioma del usuario de Odoo: sin él, Odoo devuelve los textos traducibles en inglés (p. ej. motivos de baja)
  if (auth?.uid && auth.lang === undefined) {
    auth.lang = null;
    const u = await (auth.mode === 'apikey'
      ? postJson(`${baseUrl}/jsonrpc`, { service: 'object', method: 'execute_kw', args: [auth.db, auth.uid, auth.key, 'res.users', 'read', [[auth.uid]], { fields: ['lang'] }] })
      : postJson(`${baseUrl}/web/dataset/call_kw`, { model: 'res.users', method: 'read', args: [[auth.uid]], kwargs: { fields: ['lang'] } })).catch(() => null);
    auth.lang = u?.result?.[0]?.lang || 'es_PE';
    console.log('[Odoo Auth] Idioma para consultas:', auth.lang);
  }
  const kw = { ...(kwargs || {}) };
  if (auth?.lang) kw.context = { lang: auth.lang, ...(kw.context || {}) };

  const data = await send(kw);

  const msg = rpcError(data);
  if (msg) {
    console.log('[Odoo Call] Error response:', model, method, msg);
    // La sesión del navegador pudo expirar o cambiar: re-autenticar una vez
    if (!retried && auth?.mode !== 'apikey' && /session/i.test(data.error.data?.name || '')) {
      if (await authenticateOdoo(config, true)) return odooCall(config, model, method, args, kwargs, true);
    }
    return { error: { message: msg } };
  }
  return data;
}

async function testOdooConnection(config) {
  if (!config.odooUrl || !config.odooDb) return { success: false, error: 'Completa URL y base de datos primero' };
  state.lastOdooAuth = null;
  state.partnerFields = null; state.subscriptionFields = null; state.modelFields = null;
  const auth = await authenticateOdoo(config, true);
  if (!auth) return { success: false, error: state.lastAuthError || 'No se pudo iniciar sesión' };
  const data = await odooCall(config, 'res.partner', 'search_read', [[]], { fields: ['id'], limit: 1 });
  if (data.error) return { success: false, error: `Sesión OK, pero falló la búsqueda: ${data.error.message}` };
  // La prueba usa la config del formulario (quizá sin guardar): no dejarla en caché
  state.lastOdooAuth = null;
  state.partnerFields = null; state.subscriptionFields = null; state.modelFields = null;
  const how = auth.mode === 'apikey' ? 'API Key' : 'sesión web';
  return { success: true, message: `Conexión exitosa (${how}, usuario ${auth.login})` };
}

async function odooSearch(config, session, model, domain, fields, limit, order) {
  const data = await odooCall(config, model, 'search_read', [domain], order ? { fields, limit, order } : { fields, limit });
  if (!data.error) console.log('[Odoo Search] Results count:', model, data.result?.length || 0);
  return data;
}

// Detecta qué campos existen en res.partner (p. ej. `mobile` ya no existe en versiones recientes de Odoo)
async function getPartnerFields(config) {
  if (state.partnerFields) return state.partnerFields;
  const data = await odooCall(config, 'res.partner', 'fields_get', [], { attributes: ['type'] });
  if (data.error) return { error: data.error.message };
  state.partnerFields = Object.keys(data.result || {});
  console.log('[Odoo Lookup] res.partner phone fields:', ['phone', 'mobile', 'phone_mobile_search'].filter(f => state.partnerFields.includes(f)));
  return state.partnerFields;
}

async function fetchSaleOrders(config, session, partnerId) {
  try {
    const data = await odooSearch(config, session, 'sale.order',
      [['partner_id', '=', partnerId], ['state', '!=', 'cancel']],
      ['partner_shipping_id'], 10
    );
    if (data.result?.length > 0) return data.result;
  } catch (e) { console.error('[Odoo Orders] Error:', e); }
  return [];
}

async function fetchDebt(config, session, partnerId) {
  try {
    const data = await odooSearch(config, session, 'account.move',
      [['commercial_partner_id', '=', partnerId], ['move_type', '=', 'out_invoice'], ['state', '=', 'posted'], ['payment_state', 'not in', ['paid', 'reversed']], ['amount_residual', '>', 0]],
      ['name', 'amount_residual', 'amount_total', 'invoice_date', 'payment_state'], 50
    );
    if (data.result?.length > 0) {
      const total = data.result.reduce((sum, inv) => {
        const residual = Number(inv.amount_residual || inv.amount_total || 0);
        console.log('[Odoo Debt] Invoice:', inv.name, 'state:', inv.payment_state, 'residual:', residual);
        return sum + residual;
      }, 0);
      console.log('[Odoo Debt] Found', data.result.length, 'invoices, total debt:', total);
      return { invoices: data.result, invoiceCount: data.result.length, totalDebt: total };
    }
    console.log('[Odoo Debt] No unpaid invoices found');
    return { invoices: [], invoiceCount: 0, totalDebt: 0 };
  } catch (e) { console.error('[Odoo Debt] Error:', e); }
  return { invoices: [], invoiceCount: 0, totalDebt: 0 };
}

async function fetchLastInvoices(config, session, partnerId) {
  try {
    const moveFields = await modelFields(config, 'account.move');
    // "Estado sus" de la factura (campo Studio): se detecta por su etiqueta
    const stateField = moveFields && Object.keys(moveFields).find(f => /^estado\s*sus/i.test(moveFields[f].string || ''));
    const fields = ['name', 'invoice_date', 'invoice_date_due', 'amount_total', 'amount_residual', 'payment_state', 'narration', 'invoice_line_ids', 'invoice_origin', 'x_studio_nro_suscripcion', stateField]
      .filter(f => f && (!moveFields || moveFields[f]));
    const data = await odooSearch(config, session, 'account.move',
      // Solo las que debe: sin pagar o con pago parcial
      [['commercial_partner_id', '=', partnerId], ['move_type', '=', 'out_invoice'], ['state', '=', 'posted'],
      ['payment_state', 'not in', ['paid', 'in_payment', 'reversed']], ['amount_residual', '>', 0]],
      fields, 10, 'invoice_date desc, id desc'
    );
    if (data.error) { console.error('[Odoo Last Invoices] Error:', data.error.message); return { error: data.error.message }; }
    if (!data.result?.length) { console.log('[Odoo Last Invoices] Sin facturas publicadas para partner', partnerId); return []; }
    const invoices = data.result;

    // Líneas: descripción (p. ej. "BAJA INTERNET: 01-11-26 - 24-11-26") y enlace a suscripción / pedido
    const lineFields = await modelFields(config, 'account.move.line');
    const lineIds = invoices.flatMap(inv => inv.invoice_line_ids || []);
    const subIdsByMove = {}, saleLinesByMove = {}, descByMove = {};
    if (lineIds.length) {
      const lf = ['name', 'move_id', 'display_type', 'subscription_id', 'sale_line_ids'].filter(f => !lineFields || lineFields[f]);
      const lines = await odooCall(config, 'account.move.line', 'read', [lineIds], { fields: lf });
      (lines.result || []).forEach(l => {
        const moveId = m2oId(l.move_id);
        if (m2oId(l.subscription_id)) (subIdsByMove[moveId] = subIdsByMove[moveId] || []).push(m2oId(l.subscription_id));
        if (l.sale_line_ids?.length) (saleLinesByMove[moveId] = saleLinesByMove[moveId] || []).push(...l.sale_line_ids);
        if (!l.name || ['line_section', 'line_note'].includes(l.display_type)) return;
        (descByMove[moveId] = descByMove[moveId] || []).push(l.name.trim());
      });
    }
    invoices.forEach(inv => { inv.lines = descByMove[inv.id] || []; });

    try { await attachSubscriptions(config, invoices, subIdsByMove, saleLinesByMove); }
    catch (e) { console.error('[Odoo Subscriptions] Error:', e); }

    invoices.forEach(inv => {
      inv.sub = inv.sub || { subOrder: '', code: '', state: '', reason: '' };
      if (!inv.sub.code) inv.sub.code = inv.x_studio_nro_suscripcion || '';
    });
    try { await fillSubOrderFromSaleOrder(config, invoices); }
    catch (e) { console.error('[Odoo Subscriptions] Sub order error:', e); }

    invoices.forEach(inv => {
      if (stateField) {
        const v = inv[stateField];
        const shown = Array.isArray(v) ? v[1]
          : moveFields[stateField].type === 'selection' ? ((moveFields[stateField].selection || []).find(([k]) => k === v)?.[1] || v) : v;
        if (shown) inv.sub.state = String(shown);
        delete inv[stateField];
      }
      delete inv.invoice_line_ids; delete inv.invoice_origin; delete inv.x_studio_nro_suscripcion;
    });
    // Orden por sub order (1, 2, 3…); las que no tienen van al final. Dentro de cada uno, la más reciente primero.
    const subNum = inv => { const n = parseInt(inv.sub?.subOrder, 10); return Number.isNaN(n) ? Infinity : n; };
    invoices.sort((a, b) => (subNum(a) - subNum(b)) || String(b.invoice_date || '').localeCompare(String(a.invoice_date || '')) || (b.id - a.id));
    return invoices;
  } catch (e) { console.error('[Odoo Last Invoices] Error:', e); }
  return [];
}

const m2oId = v => Array.isArray(v) ? v[0] : (v || null);

function shippingAddress(ps, partnerId) {
  if (!Array.isArray(ps) || (partnerId && ps[0] === partnerId)) return '';
  return String(ps[1] || '').replace(/^[^,]+,\s*/, '').trim();
}

// Sub order (x_studio_subs_order) y dirección de entrega viven en el pedido de la suscripción (sale.order)
async function fillSubOrderFromSaleOrder(config, invoices) {
  const soFields = await modelFields(config, 'sale.order');
  if (!soFields || (!soFields.x_studio_subs_order && !soFields.partner_shipping_id)) {
    console.log('[Odoo Subscriptions] sale.order sin x_studio_subs_order/partner_shipping_id (o sin acceso):', !!soFields);
    return;
  }
  const pending = invoices.filter(inv => (!inv.sub.subOrder || !inv.sub.orderId || !inv.sub.address) && (inv.sub.code || inv.invoice_origin));
  if (!pending.length) return;
  const codes = [...new Set(pending.map(inv => String(inv.sub.code || '')).filter(Boolean))];
  const origins = [...new Set(pending.map(inv => inv.invoice_origin).filter(Boolean))];
  const leaves = [...codes.map(c => ['name', 'ilike', c]), ...(soFields.client_order_ref ? codes.map(c => ['client_order_ref', 'ilike', c]) : []), ...(origins.length ? [['name', 'in', origins]] : [])];
  if (!leaves.length) return;
  const domain = [...Array(leaves.length - 1).fill('|'), ...leaves];
  const fields = ['name', 'x_studio_subs_order', 'client_order_ref', 'partner_shipping_id', 'partner_id'].filter(f => soFields[f]);
  console.log('[Odoo Subscriptions] Buscando sale.order para códigos', codes, 'orígenes', origins);
  const data = await odooCall(config, 'sale.order', 'search_read', [domain], { fields, limit: 50 });
  if (data.error) { console.log('[Odoo Subscriptions] Sub order search error:', data.error.message); return; }
  const byName = {};
  (data.result || []).forEach(o => { byName[o.name] = o; });
  const find = (inv) => byName[inv.invoice_origin]
    || (data.result || []).find(o => inv.sub.code && [o.name, o.client_order_ref].some(n => n && String(n).includes(String(inv.sub.code))));
  pending.forEach(inv => {
    const o = find(inv);
    if (!o) return;
    if (!inv.sub.orderId) inv.sub.orderId = o.id;
    if (!inv.sub.subOrder && o.x_studio_subs_order !== false && o.x_studio_subs_order != null) inv.sub.subOrder = String(o.x_studio_subs_order);
    if (!inv.sub.address) inv.sub.address = shippingAddress(o.partner_shipping_id, m2oId(o.partner_id));
  });
  console.log('[Odoo Subscriptions] Sub order desde sale.order:', (data.result || []).map(o => `${o.name}=${o.x_studio_subs_order}`));
}

// Campos existentes de un modelo (null si el modelo no existe o no hay acceso). Cacheado.
async function modelFields(config, model) {
  state.modelFields = state.modelFields || {};
  if (model in state.modelFields) return state.modelFields[model];
  const data = await odooCall(config, model, 'fields_get', [], { attributes: ['string', 'type', 'selection', 'relation'] });
  state.modelFields[model] = data.error ? null : (data.result || {});
  return state.modelFields[model];
}

// Lee de una suscripción (sale.subscription o sale.order) los datos que muestra la tarjeta
async function readSubscriptionRecords(config, model, ids) {
  const meta = await modelFields(config, model);
  if (!meta || !ids.length) return {};
  const stateField = Object.keys(meta).find(f => /^estado\s*sus/i.test(meta[f].string || ''));
  const wanted = ['x_code', 'code', 'name', 'stage_id', 'close_reason_id', 'x_studio_subs_order', 'subscription_state', 'start_date', 'x_studio_fecha_suspension', 'partner_shipping_id', 'partner_id', 'x_studio_nro_suscripcion', 'client_order_ref', stateField]
    .filter((f, idx, arr) => f && meta[f] && arr.indexOf(f) === idx);
  const data = await odooCall(config, model, 'read', [ids], { fields: wanted });
  const show = (f, v) => {
    if (!f || v === false || v == null) return '';
    if (Array.isArray(v)) return String(v[1] ?? '');
    if (meta[f]?.type === 'selection') return (meta[f].selection || []).find(([k]) => k === v)?.[1] || String(v);
    return String(v);
  };
  const out = {};
  (data.result || []).forEach(r => {
    const code = show('x_code', r.x_code) || show('code', r.code) || show('x_studio_nro_suscripcion', r.x_studio_nro_suscripcion) || show('client_order_ref', r.client_order_ref) || show('name', r.name);
    out[r.id] = {
      subOrder: show('x_studio_subs_order', r.x_studio_subs_order),
      code,
      state: (stateField && show(stateField, r[stateField])) || show('stage_id', r.stage_id) || show('subscription_state', r.subscription_state),
      reason: show('close_reason_id', r.close_reason_id),
      orderId: model === 'sale.order' ? r.id : null,
      subscriptionId: model === 'sale.subscription' ? r.id : null,
      startDate: r.start_date || '',
      suspDate: r.x_studio_fecha_suspension || '',
      address: shippingAddress(r.partner_shipping_id, m2oId(r.partner_id))
    };
  });
  console.log('[Odoo Subscriptions]', model, 'valores leídos:', JSON.stringify(data.result || data.error));
  return out;
}

// Trae las suscripciones del cliente (para mostrarlas también cuando tiene deuda S/ 0.00)
async function fetchPartnerSubscriptions(config, partnerId, commercialPartnerId) {
  try {
    const targetId = commercialPartnerId || partnerId;
    const partnerDomain = targetId && partnerId && targetId !== partnerId
      ? ['|', ['partner_id', 'child_of', targetId], ['partner_id', '=', partnerId]]
      : [['partner_id', 'child_of', targetId || partnerId]];

    const subMeta = await modelFields(config, 'sale.subscription');
    let list = [];

    if (subMeta) {
      const found = await odooCall(config, 'sale.subscription', 'search_read', [partnerDomain], { fields: ['id'], limit: 20, order: 'id desc' });
      const ids = (found.result || []).map(r => r.id);
      if (ids.length) {
        const subs = await readSubscriptionRecords(config, 'sale.subscription', ids);
        const soFields = await modelFields(config, 'sale.order');
        const solFields = await modelFields(config, 'sale.order.line');
        if (solFields?.subscription_id && (soFields?.x_studio_subs_order || soFields?.partner_shipping_id)) {
          const fields = ['x_studio_subs_order', 'partner_shipping_id', 'partner_id'].filter(f => soFields[f]);
          for (const id of ids) {
            if (!subs[id] || (subs[id].subOrder && subs[id].address)) continue;
            const so = await odooCall(config, 'sale.order', 'search_read',
              [[['order_line.subscription_id', '=', id], ['state', '!=', 'cancel']]], { fields, limit: 1, order: 'id desc' });
            const r = so.result?.[0];
            if (!r) continue;
            if (!subs[id].subOrder && r.x_studio_subs_order !== undefined && r.x_studio_subs_order !== false) subs[id].subOrder = String(r.x_studio_subs_order);
            if (!subs[id].address) subs[id].address = shippingAddress(r.partner_shipping_id, m2oId(r.partner_id));
          }
        }
        list = ids.map(id => subs[id]).filter(Boolean);
      }
    } else {
      const soMeta = await modelFields(config, 'sale.order');
      if (soMeta) {
        const domain = [...partnerDomain, ['state', '!=', 'cancel']];
        if (soMeta.is_subscription) domain.push(['is_subscription', '=', true]);
        else if (soMeta.subscription_state) domain.push(['subscription_state', '!=', false]);
        const found = await odooCall(config, 'sale.order', 'search_read', [domain], { fields: ['id'], limit: 20, order: 'id desc' });
        const ids = (found.result || []).map(r => r.id);
        if (ids.length) {
          const orders = await readSubscriptionRecords(config, 'sale.order', ids);
          list = ids.map(id => orders[id]).filter(Boolean);
        }
      }
    }

    const subNum = s => { const n = parseInt(s?.subOrder, 10); return Number.isNaN(n) ? Infinity : n; };
    list.sort((a, b) => (subNum(a) - subNum(b)) || ((b.subscriptionId || b.orderId || 0) - (a.subscriptionId || a.orderId || 0)));
    console.log('[Odoo Subscriptions] Partner', targetId, '→', list.length, 'suscripciones');
    return list;
  } catch (e) {
    console.error('[Odoo Subscriptions] Partner fetch error:', e);
    return [];
  }
}

async function attachSubscriptions(config, invoices, subIdsByMove, saleLinesByMove) {
  // account.move.line.subscription_id apunta a sale.subscription (Odoo ≤15) o a sale.order (Odoo 16+)
  const lineMeta = await modelFields(config, 'account.move.line');
  const subRelation = lineMeta?.subscription_id?.relation || 'sale.subscription';
  const hasSubModel = subRelation === 'sale.subscription' && !!(await modelFields(config, 'sale.subscription'));
  const subIdByInv = {};
  const orderIdByInv = {};

  // 1) Enlace directo desde las líneas de la factura
  invoices.forEach(inv => {
    const id = subIdsByMove[inv.id]?.[0];
    if (!id) return;
    if (subRelation === 'sale.order') orderIdByInv[inv.id] = id; else subIdByInv[inv.id] = id;
  });

  // 2) Si no, por el nro. de suscripción u origen de la factura
  if (hasSubModel) {
    const missing = invoices.filter(inv => !subIdByInv[inv.id]);
    const keys = [...new Set(missing.flatMap(inv => [inv.x_studio_nro_suscripcion, inv.invoice_origin]).filter(Boolean).map(String))];
    if (keys.length) {
      const found = await odooCall(config, 'sale.subscription', 'search_read',
        [['|', ['code', 'in', keys], ['name', 'in', keys]]], { fields: ['code', 'name'] });
      const byKey = {};
      (found.result || []).forEach(s => { byKey[s.code] = s.id; byKey[s.name] = s.id; });
      missing.forEach(inv => {
        const id = byKey[inv.x_studio_nro_suscripcion] || byKey[inv.invoice_origin];
        if (id) subIdByInv[inv.id] = id;
      });
    }
  }

  const subIds = [...new Set(Object.values(subIdByInv))];
  const subs = hasSubModel ? await readSubscriptionRecords(config, 'sale.subscription', subIds) : {};

  // Sub order y dirección de entrega viven en sale.order: el pedido vinculado a la suscripción
  const soFields = await modelFields(config, 'sale.order');
  const solFields = await modelFields(config, 'sale.order.line');
  if (solFields?.subscription_id && (soFields?.x_studio_subs_order || soFields?.partner_shipping_id)) {
    const fields = ['x_studio_subs_order', 'partner_shipping_id', 'partner_id'].filter(f => soFields[f]);
    for (const id of subIds) {
      if (!subs[id] || (subs[id].subOrder && subs[id].address)) continue;
      const so = await odooCall(config, 'sale.order', 'search_read',
        [[['order_line.subscription_id', '=', id], ['state', '!=', 'cancel']]], { fields, limit: 1, order: 'id desc' });
      const r = so.result?.[0];
      if (!r) continue;
      if (!subs[id].subOrder && r.x_studio_subs_order !== undefined && r.x_studio_subs_order !== false) subs[id].subOrder = String(r.x_studio_subs_order);
      if (!subs[id].address) subs[id].address = shippingAddress(r.partner_shipping_id, m2oId(r.partner_id));
    }
  }

  // 3) Sin sale.subscription: la suscripción es el propio pedido (sale.order)
  const missing = invoices.filter(inv => !subs[subIdByInv[inv.id]] && !orderIdByInv[inv.id]);
  const solIds = [...new Set(missing.flatMap(inv => saleLinesByMove[inv.id] || []))];
  if (solIds.length) {
    const sol = await odooCall(config, 'sale.order.line', 'read', [solIds], { fields: ['order_id'] });
    const orderBySol = {};
    (sol.result || []).forEach(l => { orderBySol[l.id] = m2oId(l.order_id); });
    missing.forEach(inv => {
      const id = (saleLinesByMove[inv.id] || []).map(s => orderBySol[s]).find(Boolean);
      if (id) orderIdByInv[inv.id] = id;
    });
  }
  const orders = await readSubscriptionRecords(config, 'sale.order', [...new Set(Object.values(orderIdByInv))]);

  invoices.forEach(inv => {
    const s = subs[subIdByInv[inv.id]] || orders[orderIdByInv[inv.id]];
    if (s) inv.sub = { ...s, code: inv.x_studio_nro_suscripcion || s.code };
  });
  console.log('[Odoo Subscriptions] Factura → suscripción:', subIdByInv, 'Factura → pedido:', orderIdByInv);
}

function orDomain(fields, op, value) {
  const leaves = fields.map(f => [f, op, value]);
  return [...Array(Math.max(0, leaves.length - 1)).fill('|'), ...leaves];
}

// Menor = mejor coincidencia; null = no coincide. Revisa TODOS los teléfonos del contacto.
function phoneMatchScore(rec, phoneFields, clean) {
  let best = null;
  for (const f of phoneFields) {
    const d = String(rec[f] || '').replace(/[^0-9]/g, '');
    if (d.length < 7) continue;
    let score = null;
    if (d === clean) score = 0;
    else if (d.endsWith(clean) || clean.endsWith(d)) score = Math.abs(d.length - clean.length);
    if (score !== null && score <= 4 && (best === null || score < best)) best = score;
  }
  return best;
}

async function lookupViaJsonRpc(config, cleanNumber) {
  try {
    const session = await authenticateOdoo(config);
    if (!session) {
      console.log('[Odoo Lookup] Auth failed');
      return { error: `No se pudo iniciar sesión en Odoo. ${state.lastAuthError || ''}`.trim() };
    }

    const available = await getPartnerFields(config);
    if (available.error) return { error: `Error al leer contactos de Odoo: ${available.error}` };

    const phoneFields = ['phone', 'mobile'].filter(f => available.includes(f));
    const wanted = ['id', 'name', 'phone', 'mobile', 'vat', 'commercial_partner_id', 'l10n_latam_identification_type_id', 'street', 'street2', 'city', 'state_id'];
    const fields = wanted.filter(f => available.includes(f));

    // Búsquedas en orden de preferencia
    const domains = [];
    if (available.includes('phone_mobile_search')) {
      // Campo de Odoo que ignora espacios, guiones y "+" (p. ej. "+51 917 669 478")
      domains.push([['phone_mobile_search', 'ilike', cleanNumber.slice(-9)]]);
    }
    if (phoneFields.length > 0) {
      for (const pattern of buildGroupedPatterns(cleanNumber)) {
        domains.push(orDomain(phoneFields, '=like', pattern));
      }
    }

    let lastError = null;
    for (const domain of domains) {
      console.log('[Odoo Lookup] Domain:', JSON.stringify(domain));
      const data = await odooSearch(config, session, 'res.partner', domain, fields, 20);
      if (data.error) { lastError = data.error.message; continue; }
      if (!data.result?.length) continue;

      const valid = data.result
        .map(r => ({ r, score: phoneMatchScore(r, phoneFields, cleanNumber) }))
        .filter(x => x.score !== null)
        .sort((a, b) => a.score - b.score)
        .map(x => x.r);
      if (valid.length === 0) {
        console.log('[Odoo Lookup] Results did not match closely, trying next');
        continue;
      }

      // Con varios contactos, primero los que tienen facturas (clientes reales), luego por coincidencia del número
      const invCount = {};
      if (valid.length > 1) {
        const cids = [...new Set(valid.map(c => m2oId(c.commercial_partner_id) || c.id))];
        const grp = await odooCall(config, 'account.move', 'read_group',
          [[['commercial_partner_id', 'in', cids], ['move_type', '=', 'out_invoice'], ['state', '=', 'posted']], ['commercial_partner_id'], ['commercial_partner_id']], { lazy: false });
        (grp.result || []).forEach(g => { invCount[m2oId(g.commercial_partner_id)] = g.__count || g.commercial_partner_id_count || 0; });
        const rank = new Map(valid.map((c, i) => [c.id, i]));
        valid.sort((a, b) => ((invCount[m2oId(b.commercial_partner_id) || b.id] ? 1 : 0) - (invCount[m2oId(a.commercial_partner_id) || a.id] ? 1 : 0)) || (rank.get(a.id) - rank.get(b.id)));
      }
      console.log('[Odoo Lookup] Found', valid.length, 'matches:', valid.map(c => `${c.name} (#${c.id}, facturas: ${invCount[m2oId(c.commercial_partner_id) || c.id] || 0})`));
      // Se devuelven todos; solo los 2 primeros se cargan con su deuda y facturas
      const top = valid.slice(0, 2);
      valid.forEach(c => { c._hasInvoices = !!invCount[m2oId(c.commercial_partner_id) || c.id]; });
      await Promise.all(top.map(async (c) => {
        const commId = m2oId(c.commercial_partner_id) || c.id;
        const [orders, debt, lastInvoices, subscriptions] = await Promise.all([
          fetchSaleOrders(config, session, c.id).catch(e => { console.error('[Odoo] Orders error:', e); return []; }),
          fetchDebt(config, session, commId).catch(e => { console.error('[Odoo] Debt error:', e); return { invoiceCount: 0, totalDebt: 0 }; }),
          fetchLastInvoices(config, session, commId).catch(e => { console.error('[Odoo] Last invoices error:', e); return []; }),
          fetchPartnerSubscriptions(config, c.id, commId).catch(e => { console.error('[Odoo] Subscriptions error:', e); return []; })
        ]);
        c._saleOrders = orders || [];
        c._debt = debt || { invoiceCount: 0, totalDebt: 0 };
        c._invoicesError = lastInvoices?.error || null;
        c._lastInvoices = Array.isArray(lastInvoices) ? lastInvoices : [];
        c._subscriptions = Array.isArray(subscriptions) ? subscriptions : [];
      }));
      return valid;
    }

    console.log('[Odoo Lookup] No matches found');
    // Si las búsquedas fallaron con error, no es "cliente no encontrado"
    if (lastError) return { error: `Error al buscar en Odoo: ${lastError}` };
  } catch (e) {
    console.error('[Odoo Lookup] Error:', e);
    return { error: `Error al buscar en Odoo: ${e.message}` };
  }
  return [];
}

function buildGroupedPatterns(digits) {
  const patterns = [];
  const n = digits.length;

  // 1) SUFFIX: numbers that END with these digits (most common for dialed numbers)
  patterns.push(`%${digits}`);

  // 2) Suffix with grouped wildcards (for formatted storage like "+51 994 340 7")
  if (n >= 6) {
    patterns.push(`%${digits.substring(0, 3)}%${digits.substring(3)}`);  // e.g. %994%3407
    patterns.push(`%${digits.substring(0, 4)}%${digits.substring(4)}`);  // e.g. %9943%407
  }

  // 3) Exact consecutive anywhere (fallback)
  patterns.push(`%${digits}%`);

  // 4) Grouped anywhere (fallback for formatted numbers)
  if (n >= 7) {
    patterns.push('%' + digits.substring(0, 3) + '%' + digits.substring(3, 6) + '%' + digits.substring(6) + '%');
    patterns.push('%' + digits.substring(0, 3) + '%' + digits.substring(3, 7) + '%' + digits.substring(7) + '%');
    patterns.push('%' + digits.substring(0, 4) + '%' + digits.substring(4, 7) + '%' + digits.substring(7) + '%');
  }
  if (n >= 8 && digits.length >= 10) {
    patterns.push('%' + digits.substring(0, 2) + '%' + digits.substring(2, 5) + '%' + digits.substring(5, 8) + '%' + digits.substring(8) + '%');
  }

  // Deduplicate while preserving order
  const seen = new Set();
  return patterns.filter(p => { if (seen.has(p)) return false; seen.add(p); return true; });
}

async function handleIncomingCall(number, extraData) {
  state.callState = CALL_STATE.RINGING;
  state.currentDestination = number;
  updateBadge();

  const contacts = await lookupInOdoo(number);
  const callerInfo = contacts && contacts.length > 0 ? contacts[0] : null;
  state.callerInfo = callerInfo;

  if (callerInfo) {
    await addCallLogEntry({ type: 'inbound', direction: 'inbound', number, status: 'ringing', contactName: callerInfo.name });
    broadcast({ type: 'incomingCallWithData', number, callerInfo });
    showPopupNotification(number, callerInfo);
  } else {
    await addCallLogEntry({ type: 'inbound', direction: 'inbound', number, status: 'ringing' });
    broadcast({ type: 'incomingCall', number, callerInfo: null });
    showPopupNotification(number, null);
  }
}

async function handleNumberTyped(number) {
  const contacts = await lookupInOdoo(number);
  if (contacts && contacts.length > 0) {
    broadcast({ type: 'numberLookupResult', number, contacts });
    return contacts;
  }
  broadcast({ type: 'numberLookupResult', number, contacts: [] });
  return [];
}

// Dirección del servicio: la de entrega de las suscripciones; si no hay, la de la ficha
function formatAddress(c) {
  if (!c) return '';
  for (const o of c._saleOrders || []) {
    const ps = o.partner_shipping_id;
    if (Array.isArray(ps) && ps[0] !== c.id) {
      const addr = String(ps[1] || '').replace(/^[^,]+,\s*/, '').trim();
      if (addr) return addr;
    }
  }
  const name = (v) => Array.isArray(v) ? v[1] : (v || '');
  return [c.street, c.street2, c.city, name(c.state_id).replace(/\s*\([A-Z]{2}\)$/, '')]
    .filter(p => p && p !== c.name).join(', ');
}

function showPopupNotification(number, callerInfo) {
  const name = callerInfo?.name || 'Número desconocido';
  const lines = [number];
  const address = formatAddress(callerInfo);
  if (address) lines.push(address);
  if (callerInfo?._debt) {
    const d = Number(callerInfo._debt.totalDebt || 0);
    lines.push(d > 0 ? `Deuda: S/ ${d.toFixed(2)} (${callerInfo._debt.invoiceCount} fact.)` : 'Sin deuda');
  }

  chrome.notifications.create('incoming-call', {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: `📞 Llamada entrante`,
    message: `${name}`,
    contextMessage: lines.join(' · '),
    priority: 2,
    buttons: [{ title: 'Abrir en Odoo' }, { title: 'Ignorar' }]
  }).catch(() => { });
}

chrome.notifications.onButtonClicked.addListener((id, idx) => {
  if (id === 'incoming-call' && idx === 0) {
    const config = chrome.storage.sync.get(STORAGE_KEYS.CONFIG, (cfg) => {
      const c = cfg[STORAGE_KEYS.CONFIG] || {};
      if (c.odooUrl && state.callerInfo?.id) {
        chrome.tabs.create({ url: `${c.odooUrl.replace(/\/+$/, '')}/web#id=${state.callerInfo.id}&model=res.partner&view_type=form` });
      }
    });
  }
  chrome.notifications.clear(id);
});

function updateBadge() {
  const map = { [CALL_STATE.IDLE]: '', [CALL_STATE.CALLING]: '...', [CALL_STATE.ON_CALL]: 'ACT', [CALL_STATE.RINGING]: 'RING' };
  const colors = { [CALL_STATE.IDLE]: '', [CALL_STATE.CALLING]: '#FF9800', [CALL_STATE.ON_CALL]: '#4CAF50', [CALL_STATE.RINGING]: '#F44336' };
  const t = map[state.callState] || '';
  if (t) { chrome.action.setBadgeText({ text: t }); chrome.action.setBadgeBackgroundColor({ color: colors[state.callState] }); }
  else chrome.action.setBadgeText({ text: '' });
}

function broadcast(msg) {
  chrome.runtime.sendMessage(msg).catch(() => { });
  chrome.tabs.query({}, (tabs) => {
    for (const t of tabs) chrome.tabs.sendMessage(t.id, msg).catch(() => { });
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg.action) {
    case 'makeCall': makeCall(msg.destination).then(sendResponse); return true;
    case 'hangUp': hangUp().then(sendResponse); return true;
    case 'getStatus': getStatus().then(sendResponse); return true;
    case 'getCallLog': getCallLog().then(sendResponse); return true;
    case 'authenticate': (async () => { const c = await getConfig(); sendResponse(await authenticate(c)); })(); return true;
    case 'updateConfig': (async () => { await saveConfig(msg.config); state.lastOdooAuth = null; state.partnerFields = null; state.subscriptionFields = null; state.modelFields = null; sendResponse({ success: true }); })(); return true;
    case 'testOdoo': (async () => { sendResponse(await testOdooConnection(msg.config)); })(); return true;
    case 'getConfig': (async () => { sendResponse(await getConfig()); })(); return true;
    case 'lookupInOdoo': (async () => { sendResponse(await lookupInOdoo(msg.number)); })(); return true;
    case 'handleNumberTyped': (async () => { sendResponse(await handleNumberTyped(msg.number)); })(); return true;
    case 'handleIncomingCall': (async () => { await handleIncomingCall(msg.number, msg.extraData); sendResponse({ success: true }); })(); return true;
    case 'callState': sendResponse(state); return true;
    case 'openInOdoo': openInOdoo(msg.model, msg.id, msg.viewType); return true;
    case 'openSubscription': openSubscription(msg.model, msg.id); return true;
    case 'fetchPartnerTasks': (async () => { sendResponse(await fetchPartnerTasks(msg.partnerId, msg.commercialPartnerId)); })(); return true;
    case 'fetchPartnerTickets': (async () => { sendResponse(await fetchPartnerTickets(msg.partnerId, msg.commercialPartnerId)); })(); return true;
  }
});

async function fetchPartnerTickets(partnerId, commercialPartnerId) {
  try {
    const config = await getConfig();
    if (!config.odooUrl || !config.odooDb) return { error: 'Odoo no configurado' };
    const auth = await authenticateOdoo(config);
    if (!auth) return { error: state.lastAuthError || 'No se pudo iniciar sesión en Odoo' };

    const meta = await modelFields(config, 'helpdesk.ticket');
    if (!meta) return { error: 'Sin acceso a tickets (helpdesk.ticket)' };

    const findField = (re, excludeTypes = []) =>
      Object.keys(meta).find(f => !excludeTypes.includes(meta[f].type) && re.test(meta[f].string || ''));

    const fNumber = findField(/nro\.?\s*(?:de\s*)?ticket/i, ['boolean']) || (meta.ticket_ref ? 'ticket_ref' : null);
    const fCanal = findField(/^canal$/i, ['boolean']);
    const fPersonal = findField(/^personal$/i, ['boolean']) || findField(/^asesor$/i, ['boolean']);
    const fFechaAtencion = findField(/fecha\s*de\s*atenci/i, ['boolean']);
    const fAddr = findField(/nombre\s*direcci/i, ['boolean']);
    const fDistrict = findField(/^distrito$/i, ['boolean']);
    const fTipoOp = findField(/tipo\s*operaci/i, ['boolean']);
    const fMotivo = findField(/^(?:tipo|motivo|categor[ií]a)$/i, ['boolean']) || (meta.ticket_type_id ? 'ticket_type_id' : null);
    const fDiag = meta.x_studio_diagnostico_noc_id ? 'x_studio_diagnostico_noc_id' : findField(/^diagn[oó]stico$/i, ['boolean']);
    const fSolucion = findField(/^soluci[oó]n$/i, ['boolean']);
    const fObsAacc = meta.x_studio_observacion_aacc ? 'x_studio_observacion_aacc' : findField(/observaci[oó]n\s*aacc/i, ['boolean']);
    const fObsNoc = meta.x_studio_observacion_noc ? 'x_studio_observacion_noc' : findField(/^observaci[oó]n$/i, ['boolean']);
    const fObs = findField(/detalle|observaci[oó]n/i, ['boolean', 'one2many', 'many2many']);

    const fields = [
      'name', 'team_id', 'stage_id', 'user_id', 'partner_id',
      'create_date', 'write_date', 'close_date', 'description',
      'ticket_ref', 'ticket_type_id', 'activity_summary', 'activity_date_deadline',
      fNumber, fCanal, fPersonal, fFechaAtencion, fAddr, fDistrict, fTipoOp, fMotivo, fDiag, fSolucion, fObsAacc, fObsNoc, fObs
    ].filter((f, idx, arr) => f && meta[f] && arr.indexOf(f) === idx);

    const targetId = commercialPartnerId || partnerId;
    const partnerIds = [...new Set([partnerId, commercialPartnerId].filter(Boolean))];
    const domain = targetId && partnerId && targetId !== partnerId
      ? ['|', ['partner_id', 'child_of', targetId], ['partner_id', '=', partnerId]]
      : [['partner_id', 'child_of', targetId || partnerId]];

    // 1) Tickets directos del cliente + 2) Tickets NOC donde figura en x_detalle_de_ticket (en paralelo)
    const fetchDirect = odooCall(config, 'helpdesk.ticket', 'search_read', [domain], {
      fields, limit: 25, order: 'write_date desc, id desc'
    });

    const fetchFromDetail = (async () => {
      try {
        const dMeta = await modelFields(config, 'x_detalle_de_ticket');
        if (!dMeta) return { ids: [], byTicket: {} };
        const dPartner = dMeta.x_studio_partner_id ? 'x_studio_partner_id'
          : Object.keys(dMeta).find(f => dMeta[f].type === 'many2one' && dMeta[f].relation === 'res.partner');
        const dTicket = dMeta.x_studio_helpdesk_id ? 'x_studio_helpdesk_id'
          : Object.keys(dMeta).find(f => dMeta[f].type === 'many2one' && dMeta[f].relation === 'helpdesk.ticket');
        if (!dPartner || !dTicket) {
          console.log('[Odoo NOC Detalle] Campos no encontrados en x_detalle_de_ticket:', { dPartner, dTicket });
          return { ids: [], byTicket: {} };
        }
        const findD = (re) => Object.keys(dMeta).find(f => dMeta[f].type !== 'boolean' && re.test(dMeta[f].string || ''));
        const fOp = findD(/^operaci[oó]n$/i);
        const fFechaOp = findD(/fecha\s*de\s*operaci/i);
        const fRouter = findD(/^router$/i);
        const fPon = findD(/pon\s*log/i);
        const fNameMk = findD(/name\s*mk/i);
        const dFields = [dTicket, fOp, fFechaOp, fRouter, fPon, fNameMk].filter((f, i, a) => f && dMeta[f] && a.indexOf(f) === i);

        // Búsqueda indexada por ID exacto (x_detalle_de_ticket tiene >2.7M filas)
        const dRes = await odooCall(config, 'x_detalle_de_ticket', 'search_read',
          [[[dPartner, 'in', partnerIds]]], { fields: dFields, limit: 20, order: 'id desc' });
        if (dRes.error) {
          console.log('[Odoo NOC Detalle] Error:', dRes.error.message);
          return { ids: [], byTicket: {} };
        }
        const showD = (f, v) => {
          if (!f || v === false || v == null) return '';
          if (Array.isArray(v)) return String(v[1] ?? '').trim();
          if (dMeta[f]?.type === 'selection') return (dMeta[f].selection || []).find(([k]) => k === v)?.[1] || String(v);
          return String(v).trim();
        };
        const byTicket = {};
        const ids = [];
        for (const r of (dRes.result || [])) {
          const tid = m2oId(r[dTicket]);
          if (!tid) continue;
          if (!byTicket[tid]) {
            ids.push(tid);
            byTicket[tid] = {
              operacion: showD(fOp, r[fOp]),
              fechaOp: showD(fFechaOp, r[fFechaOp]),
              router: showD(fRouter, r[fRouter]),
              ponLog: showD(fPon, r[fPon]),
              nameMk: showD(fNameMk, r[fNameMk])
            };
          }
        }
        console.log('[Odoo NOC Detalle] x_detalle_de_ticket encontró', ids.length, 'tickets para partner', partnerIds);
        return { ids, byTicket, dTicket };
      } catch (e) {
        console.log('[Odoo NOC Detalle] Skip:', e);
        return { ids: [], byTicket: {}, dTicket: null };
      }
    })();

    const [directRes, detailInfo] = await Promise.all([fetchDirect, fetchFromDetail]);
    if (directRes.error && !detailInfo.ids.length) return { error: directRes.error.message };

    const byId = new Map();
    for (const t of (directRes.result || [])) byId.set(t.id, t);

    const missingDetailIds = detailInfo.ids.filter(id => !byId.has(id));
    if (missingDetailIds.length) {
      const extraRes = await odooCall(config, 'helpdesk.ticket', 'read', [missingDetailIds], { fields });
      for (const t of (extraRes?.result || [])) byId.set(t.id, t);
    }

    const show = (f, v) => {
      if (!f || v === false || v == null) return '';
      if (Array.isArray(v)) return String(v[1] ?? '').trim();
      if (meta[f]?.type === 'selection') {
        return (meta[f].selection || []).find(([k]) => k === v)?.[1] || String(v);
      }
      return String(v).trim();
    };

    const raw = Array.from(byId.values());
    const mapped = raw.map(t => {
      const stage = show('stage_id', t.stage_id);
      const isClosed = /solucionad|finalizad|cerrad|cancel|resuelt|hecho|done|closed/i.test(stage);
      const created = t.create_date || '';
      const det = detailInfo.byTicket[t.id] || null;
      const closedDate = (fFechaAtencion && t[fFechaAtencion]) || (det && det.fechaOp) || t.close_date || t.write_date || created;
      const addrParts = [show(fAddr, t[fAddr]), show(fDistrict, t[fDistrict])].filter(Boolean);
      const number = show(fNumber, t[fNumber]) || show('ticket_ref', t.ticket_ref) || `#${t.id}`;
      const team = show('team_id', t.team_id);
      const tipoOp = show(fTipoOp, t[fTipoOp]) || (det && det.operacion) || '';
      const canal = show(fCanal, t[fCanal]);
      const isNoc = /^noc/i.test(number) || /\bnoc\b|ope\s*incidencias/i.test(team) || /\bnoc\b/i.test(canal) || !!det;
      return {
        id: t.id,
        number,
        name: t.name || 'Sin título',
        team,
        stage,
        isClosed,
        isNoc,
        tipoOp,
        router: det ? det.router : '',
        ponLog: det ? det.ponLog : '',
        nameMk: det ? det.nameMk : '',
        date: isClosed ? (typeof closedDate === 'string' ? closedDate : '') : (typeof created === 'string' ? created : ''),
        createDate: created,
        writeDate: t.write_date || '',
        assignee: show(fPersonal, t[fPersonal]) || show('user_id', t.user_id),
        canal: show(fCanal, t[fCanal]),
        motivo: tipoOp || show(fMotivo, t[fMotivo]) || show('ticket_type_id', t.ticket_type_id),
        diagnostico: show(fDiag, t[fDiag]),
        solucion: show(fSolucion, t[fSolucion]),
        obsAacc: show(fObsAacc, t[fObsAacc]),
        obsNoc: show(fObsNoc, t[fObsNoc]),
        address: addrParts.join(' · '),
        activity: show('activity_summary', t.activity_summary),
        activityDate: typeof t.activity_date_deadline === 'string' ? t.activity_date_deadline : '',
        description: show(fObs, t[fObs]) || show('description', t.description)
      };
    });

    const byDateDesc = (a, b) => String(b.date || b.writeDate || '').localeCompare(String(a.date || a.writeDate || '')) || (b.id - a.id);
    const regular = mapped.filter(t => !t.isNoc);
    const nocAll = mapped.filter(t => t.isNoc);

    // Conteo total de clientes afectados por cada ticket NOC (1 sola consulta read_group)
    if (nocAll.length && detailInfo.dTicket) {
      try {
        const nocIds = nocAll.map(t => t.id);
        const grp = await odooCall(config, 'x_detalle_de_ticket', 'read_group',
          [[[detailInfo.dTicket, 'in', nocIds]], [detailInfo.dTicket], [detailInfo.dTicket]], { lazy: false });
        const countByTicket = {};
        (grp?.result || []).forEach(g => {
          const tid = m2oId(g[detailInfo.dTicket]);
          if (tid) countByTicket[tid] = g.__count || g[`${detailInfo.dTicket}_count`] || 0;
        });
        nocAll.forEach(t => { if (countByTicket[t.id]) t.affectedCount = countByTicket[t.id]; });
      } catch (e) { console.log('[Odoo NOC Affected Count] Skip:', e); }
    }

    const tickets = {
      inProgress: regular.filter(t => !t.isClosed).sort(byDateDesc),
      processed: regular.filter(t => t.isClosed).sort(byDateDesc)
    };
    tickets.totalInProgress = tickets.inProgress.length;

    const noc = {
      inProgress: nocAll.filter(t => !t.isClosed).sort(byDateDesc),
      processed: nocAll.filter(t => t.isClosed).sort(byDateDesc)
    };
    noc.totalInProgress = noc.inProgress.length;

    console.log('[Odoo Tickets/NOC] Partner', targetId, '→ Tickets:', tickets.totalInProgress, '/', tickets.processed.length, '| NOC:', noc.totalInProgress, '/', noc.processed.length);
    return { ...tickets, noc };
  } catch (e) {
    console.error('[Odoo Tickets/NOC] Error:', e);
    return { error: e.message || 'Error al cargar tickets' };
  }
}

async function fetchPartnerTasks(partnerId, commercialPartnerId) {
  try {
    const config = await getConfig();
    if (!config.odooUrl || !config.odooDb) return { error: 'Odoo no configurado' };
    const auth = await authenticateOdoo(config);
    if (!auth) return { error: state.lastAuthError || 'No se pudo iniciar sesión en Odoo' };

    const meta = await modelFields(config, 'project.task');
    if (!meta) return { error: 'Sin acceso a tareas (project.task)' };

    const findField = (re, excludeTypes = []) =>
      Object.keys(meta).find(f => !excludeTypes.includes(meta[f].type) && re.test(meta[f].string || ''));

    const fPlanned = meta.x_studio_fecha_planificada ? 'x_studio_fecha_planificada'
      : (findField(/fecha\s*plan\/ejecut/i, ['boolean']) || findField(/fecha\s*plan/i, ['boolean']) || (meta.planned_date_begin ? 'planned_date_begin' : (meta.date_deadline ? 'date_deadline' : null)));
    const fHorario = findField(/^horario$/i, ['boolean']) || findField(/horario/i, ['boolean']);
    const fObsPlan = findField(/observ.*planif/i, ['boolean']);
    const fObsTech = findField(/observaci[oó]n\s*t[eé]cnica/i, ['boolean']);
    const fObsReprog = findField(/observ.*reprog/i, ['boolean']);
    const fObsOpe = findField(/observ.*oper/i, ['boolean']);
    const fTech = meta.x_studio_empleado_id ? 'x_studio_empleado_id' : findField(/t[eé]cnico\s*asignado/i, ['boolean']);
    const fEncargado = meta.x_encargado_solucion_tec ? 'x_encargado_solucion_tec' : findField(/encargado.*actividad/i, ['boolean']);
    const fAddr = findField(/nombre\s*direcci/i, ['boolean']) || findField(/direcci[oó]n\s*de\s*entrega/i, ['boolean']);
    const fDistrict = findField(/^distrito$/i, ['boolean']);
    const fSubCode = findField(/cod\s*suscri/i, ['boolean']);
    const fSubOrder = findField(/subs\s*order/i, ['boolean']);

    const fields = [
      'name', 'project_id', 'stage_id', 'tag_ids', 'partner_id',
      'date_deadline', 'create_date', 'write_date',
      fPlanned, fHorario, fObsPlan, fObsTech, fObsReprog, fObsOpe,
      fTech, fEncargado, fAddr, fDistrict, fSubCode, fSubOrder
    ].filter((f, idx, arr) => f && meta[f] && arr.indexOf(f) === idx);

    const targetId = commercialPartnerId || partnerId;
    const domain = targetId && partnerId && targetId !== partnerId
      ? ['|', ['partner_id', 'child_of', targetId], ['partner_id', '=', partnerId]]
      : [['partner_id', 'child_of', targetId || partnerId]];

    const data = await odooCall(config, 'project.task', 'search_read', [domain], {
      fields, limit: 25, order: 'write_date desc, id desc'
    });
    if (data.error) return { error: data.error.message };

    const raw = data.result || [];
    const tagIds = [...new Set(raw.flatMap(t => Array.isArray(t.tag_ids) ? t.tag_ids : []))];
    const tagMap = {};
    if (tagIds.length) {
      const tagRes = await odooCall(config, 'project.tags', 'read', [tagIds], { fields: ['name'] }).catch(() => null);
      (tagRes?.result || []).forEach(tg => { tagMap[tg.id] = tg.name; });
    }

    const show = (f, v) => {
      if (!f || v === false || v == null) return '';
      if (Array.isArray(v)) return String(v[1] ?? '').trim();
      if (meta[f]?.type === 'selection') {
        return (meta[f].selection || []).find(([k]) => k === v)?.[1] || String(v);
      }
      return String(v).trim();
    };

    const tasks = raw.map(t => {
      const stage = show('stage_id', t.stage_id);
      const isClosed = /hecho|cancel|cerrad|finaliz|terminad|done|completad/i.test(stage);
      const dateVal = (fPlanned && t[fPlanned]) || t.date_deadline || t.write_date || t.create_date || '';
      const addrParts = [show(fAddr, t[fAddr]), show(fDistrict, t[fDistrict])].filter(Boolean);
      return {
        id: t.id,
        name: t.name || 'Sin título',
        project: show('project_id', t.project_id),
        stage,
        isClosed,
        date: typeof dateVal === 'string' ? dateVal : '',
        writeDate: t.write_date || '',
        horario: show(fHorario, t[fHorario]),
        tags: (Array.isArray(t.tag_ids) ? t.tag_ids : []).map(id => tagMap[id]).filter(Boolean),
        technician: show(fTech, t[fTech]),
        encargado: show(fEncargado, t[fEncargado]),
        address: addrParts.join(' · '),
        obsPlan: show(fObsPlan, t[fObsPlan]),
        obsTech: show(fObsTech, t[fObsTech]),
        obsReprog: show(fObsReprog, t[fObsReprog]),
        obsOpe: show(fObsOpe, t[fObsOpe]),
        subCode: show(fSubCode, t[fSubCode]),
        subOrder: show(fSubOrder, t[fSubOrder])
      };
    });

    const byDateDesc = (a, b) => String(b.date || b.writeDate || '').localeCompare(String(a.date || a.writeDate || '')) || (b.id - a.id);
    const inProgress = tasks.filter(t => !t.isClosed).sort(byDateDesc);
    const processed = tasks.filter(t => t.isClosed).sort(byDateDesc);

    console.log('[Odoo Tasks] Partner', targetId, '→ en proceso:', inProgress.length, 'procesadas:', processed.length);
    return { inProgress, processed, totalInProgress: inProgress.length };
  } catch (e) {
    console.error('[Odoo Tasks] Error:', e);
    return { error: e.message || 'Error al cargar tareas' };
  }
}

// Abre la suscripción dentro de la app Suscripciones (su acción), no como pedido del módulo Ventas
async function openSubscription(model, id) {
  const config = await getConfig();
  if (!config.odooUrl || !id) return;
  let actionId = null;
  try { actionId = await subscriptionActionId(config, model); }
  catch (e) { console.log('[Odoo Subscriptions] No se pudo obtener la acción de suscripciones:', e); }
  chrome.tabs.create({ url: `${config.odooUrl.replace(/\/+$/, '')}/web#id=${id}&model=${model}&view_type=form${actionId ? `&action=${actionId}` : ''}` });
}

async function subscriptionActionId(config, model) {
  state.subActions = state.subActions || {};
  if (model in state.subActions) return state.subActions[model];
  let id = null;
  // 1) La acción estándar del módulo sale_subscription
  const xml = await odooCall(config, 'ir.model.data', 'search_read',
    [[['module', '=', 'sale_subscription'], ['model', '=', 'ir.actions.act_window'], ['name', 'in', ['sale_subscription_action', 'sale_subscription_action_view']]]],
    { fields: ['res_id'], limit: 1 });
  if (xml.result?.[0]?.res_id) id = xml.result[0].res_id;
  // 2) Si no, cualquier acción del modelo llamada "Suscripciones"
  if (!id) {
    const act = await odooCall(config, 'ir.actions.act_window', 'search_read',
      [[['res_model', '=', model], ['name', 'ilike', 'suscrip']]], { fields: ['id', 'name'], limit: 1, order: 'id' });
    id = act.result?.[0]?.id || null;
  }
  console.log('[Odoo Subscriptions] Acción de suscripciones para', model, '→', id);
  state.subActions[model] = id;
  return id;
}

async function openInOdoo(model, id, viewType) {
  const config = await getConfig();
  if (config.odooUrl && id) {
    chrome.tabs.create({ url: `${config.odooUrl.replace(/\/+$/, '')}/web#id=${id}&model=${model || 'res.partner'}&view_type=${viewType || 'form'}` });
  }
}

chrome.storage.onChanged.addListener((changes) => {
  if (changes[STORAGE_KEYS.CONFIG]) { state.lastOdooAuth = null; state.partnerFields = null; state.subscriptionFields = null; state.modelFields = null; state.lastLookupResult = null; }
});

chrome.runtime.onStartup.addListener(() => { state.callState = CALL_STATE.IDLE; updateBadge(); });
updateBadge();
