const crypto = require('crypto');

function env(name, fallback = '') {
  return String(process.env[name] || fallback || '').trim();
}

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

async function readRawBody(req) {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body);
  if (req.body && typeof req.body === 'object') return Buffer.from(JSON.stringify(req.body));
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function readJsonBody(req) {
  const raw = await readRawBody(req);
  if (!raw.length) return {};
  return JSON.parse(raw.toString('utf8'));
}

function supabaseBase() {
  return env('SUPABASE_URL').replace(/\/$/, '');
}

function serviceKey() {
  return env('SUPABASE_SERVICE_ROLE_KEY') || env('SUPABASE_SECRET_KEY');
}

function serviceHeaders(extra = {}) {
  const key = serviceKey();
  const headers = { apikey: key, ...extra };
  // Chaves legadas JWT usam Bearer; chaves sb_secret_ usam somente apikey.
  if (/^eyJ/.test(key)) headers.Authorization = `Bearer ${key}`;
  return headers;
}

async function supabaseFetch(path, options = {}) {
  const base = supabaseBase();
  if (!base || !serviceKey()) throw new Error('Supabase não configurado na Vercel.');
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: serviceHeaders(options.headers || {})
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  if (!response.ok) {
    const detail = typeof data === 'object' ? (data.message || data.error || JSON.stringify(data)) : data;
    throw new Error(`Supabase ${response.status}: ${detail || 'erro desconhecido'}`);
  }
  return data;
}

async function restSelect(table, query) {
  return supabaseFetch(`/rest/v1/${table}?${query}`, { method: 'GET' });
}

async function restInsert(table, row, { upsert = false, onConflict = '' } = {}) {
  const suffix = upsert && onConflict ? `?on_conflict=${encodeURIComponent(onConflict)}` : '';
  const prefer = upsert
    ? 'resolution=merge-duplicates,return=representation'
    : 'return=representation';
  const data = await supabaseFetch(`/rest/v1/${table}${suffix}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Prefer: prefer },
    body: JSON.stringify(row)
  });
  return Array.isArray(data) ? data[0] : data;
}

async function restUpdate(table, query, patch) {
  const data = await supabaseFetch(`/rest/v1/${table}?${query}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify(patch)
  });
  return Array.isArray(data) ? data : [];
}

async function restDelete(table, query) {
  const data = await supabaseFetch(`/rest/v1/${table}?${query}`, {
    method: 'DELETE',
    headers: { Prefer: 'return=representation' }
  });
  return Array.isArray(data) ? data : [];
}

async function requireActiveUser(req) {
  const auth = String(req.headers.authorization || '');
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token) {
    const error = new Error('Faça login para continuar.');
    error.statusCode = 401;
    throw error;
  }
  const base = supabaseBase();
  const anon = env('SUPABASE_ANON_KEY') || env('SUPABASE_PUBLISHABLE_KEY');
  if (!base || !anon) throw new Error('SUPABASE_URL e SUPABASE_ANON_KEY precisam estar na Vercel.');
  const response = await fetch(`${base}/auth/v1/user`, {
    headers: { apikey: anon, Authorization: `Bearer ${token}` }
  });
  if (!response.ok) {
    const error = new Error('Sessão expirada. Entre novamente.');
    error.statusCode = 401;
    throw error;
  }
  const authUser = await response.json();
  const rows = await restSelect(
    'wa_users',
    `select=id,email,name,role,active&id=eq.${encodeURIComponent(authUser.id)}&limit=1`
  );
  const profile = rows && rows[0];
  if (!profile || !profile.active) {
    const error = new Error('Seu usuário ainda não foi ativado pelo administrador.');
    error.statusCode = 403;
    throw error;
  }
  return { ...profile, authUser };
}

function timingSafeEqualText(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function hmacHex(secret, rawBody) {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

function verifyHmac(rawBody, headerValue, secret) {
  if (!secret) return false;
  const header = String(headerValue || '').trim();
  if (!header) return false;
  const received = header.replace(/^sha256=/i, '').trim().toLowerCase();
  const expected = hmacHex(secret, rawBody).toLowerCase();
  return timingSafeEqualText(received, expected);
}

function onlyDigits(value) {
  return String(value || '').replace(/\D/g, '');
}

function normalizePhone(value) {
  let digits = onlyDigits(value);
  if (!digits) return '';
  if (digits.startsWith('00')) digits = digits.slice(2);
  // Número brasileiro digitado sem DDI.
  if ((digits.length === 10 || digits.length === 11) && !digits.startsWith('55')) {
    digits = `55${digits}`;
  }
  return digits;
}

function previewFor(type, body, caption) {
  if (body) return String(body).slice(0, 180);
  if (caption) return String(caption).slice(0, 180);
  const labels = {
    image: 'Foto', audio: 'Áudio', video: 'Vídeo', document: 'Documento',
    sticker: 'Figurinha', location: 'Localização', contacts: 'Contato',
    template: 'Modelo de mensagem', reaction: 'Reação', button: 'Botão',
    interactive: 'Resposta interativa', order: 'Pedido', unknown: 'Mensagem'
  };
  return labels[type] || 'Mensagem';
}

async function upsertContact({ waId, phone, name, profileName, preview, messageAt, inbound }) {
  const cleanWaId = String(waId || phone || '').trim();
  if (!cleanWaId) throw new Error('Contato sem identificador do WhatsApp.');
  const existingRows = await restSelect(
    'wa_contacts',
    `select=*&wa_id=eq.${encodeURIComponent(cleanWaId)}&limit=1`
  );
  const existing = existingRows && existingRows[0];
  const at = messageAt || new Date().toISOString();
  if (!existing) {
    return restInsert('wa_contacts', {
      wa_id: cleanWaId,
      phone: phone || (onlyDigits(cleanWaId) || null),
      name: name || profileName || null,
      profile_name: profileName || null,
      unread_count: inbound ? 1 : 0,
      last_message_at: at,
      last_inbound_at: inbound ? at : null,
      last_message_preview: preview || null
    });
  }
  const patch = {
    phone: phone || existing.phone,
    name: name || existing.name || profileName || null,
    profile_name: profileName || existing.profile_name,
    last_message_at: at,
    last_message_preview: preview || existing.last_message_preview,
    archived_at: null
  };
  if (inbound) {
    patch.last_inbound_at = at;
    patch.unread_count = Number(existing.unread_count || 0) + 1;
  }
  const rows = await restUpdate('wa_contacts', `id=eq.${existing.id}`, patch);
  return rows[0] || { ...existing, ...patch };
}

async function insertMessage(message) {
  if (message.provider_message_id) {
    const existing = await restSelect(
      'wa_messages',
      `select=*&provider_message_id=eq.${encodeURIComponent(message.provider_message_id)}&limit=1`
    );
    if (existing && existing[0]) return { message: existing[0], duplicate: true };
  }
  if (message.client_message_id) {
    const existing = await restSelect(
      'wa_messages',
      `select=*&client_message_id=eq.${encodeURIComponent(message.client_message_id)}&limit=1`
    );
    if (existing && existing[0]) return { message: existing[0], duplicate: true };
  }
  const inserted = await restInsert('wa_messages', message);
  return { message: inserted, duplicate: false };
}

async function updateMessageByProviderId(providerMessageId, patch) {
  if (!providerMessageId) return [];
  return restUpdate(
    'wa_messages',
    `provider_message_id=eq.${encodeURIComponent(providerMessageId)}`,
    patch
  );
}

async function updateMessageByAnyId(ids, patch) {
  const uniqueIds = [...new Set((ids || []).filter(Boolean).map(String))];
  for (const id of uniqueIds) {
    let rows = await updateMessageByProviderId(id, patch);
    if (rows.length) return rows;
    rows = await restUpdate(
      'wa_messages',
      `client_message_id=eq.${encodeURIComponent(id)}`,
      patch
    );
    if (rows.length) return rows;
  }
  return [];
}

async function uploadStorage(path, buffer, mime) {
  const encodedPath = path.split('/').map(encodeURIComponent).join('/');
  await supabaseFetch(`/storage/v1/object/wa-media/${encodedPath}`, {
    method: 'POST',
    headers: {
      'Content-Type': mime || 'application/octet-stream',
      'x-upsert': 'true'
    },
    body: buffer
  });
  return path;
}

async function downloadStorage(path) {
  const encodedPath = path.split('/').map(encodeURIComponent).join('/');
  const base = supabaseBase();
  const response = await fetch(`${base}/storage/v1/object/wa-media/${encodedPath}`, {
    headers: serviceHeaders()
  });
  if (!response.ok) throw new Error(`Não consegui ler o arquivo no Supabase (${response.status}).`);
  return {
    buffer: Buffer.from(await response.arrayBuffer()),
    mime: response.headers.get('content-type') || 'application/octet-stream'
  };
}

async function signedStorageUrl(path, expiresIn = 3600) {
  const encodedPath = path.split('/').map(encodeURIComponent).join('/');
  const data = await supabaseFetch(`/storage/v1/object/sign/wa-media/${encodedPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expiresIn })
  });
  const signed = data && (data.signedURL || data.signedUrl);
  if (!signed) throw new Error('Supabase não devolveu o link temporário da mídia.');
  if (signed.startsWith('http')) return signed;
  return signed.startsWith('/storage/v1/')
    ? `${supabaseBase()}${signed}`
    : `${supabaseBase()}/storage/v1${signed}`;
}

async function deleteStorage(paths) {
  const prefixes = [...new Set((paths || []).filter(Boolean).map(String))];
  if (!prefixes.length) return;
  await supabaseFetch('/storage/v1/object/wa-media', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prefixes })
  });
}

function extensionForMime(mime) {
  const map = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
    'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
    'audio/aac': 'aac', 'audio/amr': 'amr', 'video/mp4': 'mp4',
    'application/pdf': 'pdf'
  };
  return map[String(mime || '').split(';')[0].trim()] || 'bin';
}

module.exports = {
  env,
  json,
  readRawBody,
  readJsonBody,
  supabaseFetch,
  restSelect,
  restInsert,
  restUpdate,
  restDelete,
  requireActiveUser,
  verifyHmac,
  hmacHex,
  onlyDigits,
  normalizePhone,
  previewFor,
  upsertContact,
  insertMessage,
  updateMessageByProviderId,
  updateMessageByAnyId,
  uploadStorage,
  downloadStorage,
  signedStorageUrl,
  deleteStorage,
  extensionForMime
};
