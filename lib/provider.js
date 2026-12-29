const { randomUUID } = require('crypto');
const {
  env,
  normalizePhone,
  downloadStorage
} = require('./core');

function providerName() {
  return (env('WHATSAPP_PROVIDER', 'meta') || 'meta').toLowerCase();
}

function graphVersion() {
  return env('META_GRAPH_VERSION', 'v23.0');
}

function metaToken() {
  if (providerName() === 'dualhook') return env('DUALHOOK_API_KEY');
  return env('META_WHATSAPP_TOKEN') || env('WHATSAPP_ACCESS_TOKEN');
}

function metaPhoneNumberId() {
  if (providerName() === 'dualhook') return env('DUALHOOK_PHONE_NUMBER_ID');
  return env('META_PHONE_NUMBER_ID') || env('WHATSAPP_PHONE_NUMBER_ID');
}

function graphBaseUrl() {
  if (providerName() === 'dualhook') {
    return `${(env('DUALHOOK_BASE_URL', 'https://api.dualhook.com') || '').replace(/\/$/, '')}/v25.0`;
  }
  return `https://graph.facebook.com/${graphVersion()}`;
}

async function parseProviderResponse(response, label) {
  const text = await response.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
  }
  if (!response.ok) {
    const detail =
      data?.error?.message ||
      data?.error?.error_user_msg ||
      data?.message ||
      data?.raw ||
      `HTTP ${response.status}`;
    const error = new Error(`${label}: ${detail}`);
    error.statusCode = response.status >= 400 && response.status < 500 ? 400 : 502;
    error.providerData = data;
    throw error;
  }
  return data;
}

async function metaFetch(path, options = {}) {
  const token = metaToken();
  if (!token) {
    throw new Error(providerName() === 'dualhook'
      ? 'DUALHOOK_API_KEY não configurada na Vercel.'
      : 'META_WHATSAPP_TOKEN não configurado na Vercel.');
  }
  const response = await fetch(`${graphBaseUrl()}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.headers || {})
    }
  });
  return parseProviderResponse(response, 'Meta WhatsApp');
}

async function metaUploadMedia(buffer, mime, filename) {
  const phoneNumberId = metaPhoneNumberId();
  if (!phoneNumberId) throw new Error('ID do número do WhatsApp não configurado na Vercel.');
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mime);
  form.append('file', new Blob([buffer], { type: mime }), filename || 'arquivo');
  const data = await metaFetch(`/${phoneNumberId}/media`, {
    method: 'POST',
    body: form
  });
  if (!data?.id) throw new Error('A Meta não devolveu o ID da mídia enviada.');
  return data.id;
}

async function metaSend(payload) {
  const phoneNumberId = metaPhoneNumberId();
  if (!phoneNumberId) throw new Error('ID do número do WhatsApp não configurado na Vercel.');
  const data = await metaFetch(`/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', ...payload })
  });
  return {
    providerMessageId: data?.messages?.[0]?.id || null,
    raw: data
  };
}

async function sendMeta({ to, type, body, caption, mediaPath, mediaMime, mediaFilename, template }) {
  const recipient = normalizePhone(to) || String(to || '').trim();
  if (!recipient) throw new Error('Destinatário inválido.');

  if (type === 'text') {
    return metaSend({
      to: recipient,
      type: 'text',
      text: { body: String(body || ''), preview_url: false }
    });
  }

  if (type === 'template') {
    const parameters = Array.isArray(template?.parameters)
      ? template.parameters.filter(Boolean).map((text) => ({ type: 'text', text: String(text) }))
      : [];
    return metaSend({
      to: recipient,
      type: 'template',
      template: {
        name: template?.name,
        language: { code: template?.language || 'pt_BR' },
        ...(parameters.length
          ? { components: [{ type: 'body', parameters }] }
          : {})
      }
    });
  }

  if (['image', 'audio', 'video', 'document'].includes(type)) {
    if (!mediaPath) throw new Error('Arquivo de mídia não informado.');
    const downloaded = await downloadStorage(mediaPath);
    const mime = String(mediaMime || downloaded.mime || '').split(';')[0].trim();
    const mediaId = await metaUploadMedia(downloaded.buffer, mime, mediaFilename);
    const media = { id: mediaId };
    if (caption && type !== 'audio') media.caption = String(caption).slice(0, 1024);
    if (type === 'document' && mediaFilename) media.filename = mediaFilename;
    if (type === 'audio' && mime === 'audio/ogg') media.voice = true;
    return metaSend({ to: recipient, type, [type]: media });
  }

  throw new Error(`Tipo de mensagem não suportado: ${type}`);
}

async function markMetaRead(providerMessageId) {
  if (!providerMessageId) return null;
  return metaSend({
    status: 'read',
    message_id: providerMessageId
  });
}

async function downloadMetaMedia(mediaId) {
  if (!mediaId) return null;
  const metadata = await metaFetch(`/${encodeURIComponent(mediaId)}`, { method: 'GET' });
  if (!metadata?.url) throw new Error('A Meta não devolveu o endereço da mídia recebida.');
  const response = await fetch(metadata.url, {
    headers: { Authorization: `Bearer ${metaToken()}` }
  });
  if (!response.ok) throw new Error(`Não consegui baixar a mídia da Meta (${response.status}).`);
  return {
    buffer: Buffer.from(await response.arrayBuffer()),
    mime: metadata.mime_type || response.headers.get('content-type') || 'application/octet-stream',
    filename: metadata.filename || null,
    size: metadata.file_size || null
  };
}

function actionConfig() {
  return {
    apiKey: env('ACTION_CONNECT_API_KEY'),
    accountId: env('ACTION_CONNECT_ACCOUNT_ID'),
    baseUrl: (env('ACTION_CONNECT_BASE_URL', 'https://actionconnect.com.br') || '').replace(/\/$/, '')
  };
}

async function actionFetch(path, options = {}) {
  const config = actionConfig();
  if (!config.apiKey) throw new Error('ACTION_CONNECT_API_KEY não configurada na Vercel.');
  const response = await fetch(`${config.baseUrl}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      ...(options.headers || {})
    }
  });
  return parseProviderResponse(response, 'Action Connect');
}

let discoveredActionAccountId = null;
let discoveringActionAccountId = null;

function actionAccountCandidates(payload) {
  const collections = [
    payload,
    payload?.data,
    payload?.accounts,
    payload?.items,
    payload?.results,
    payload?.data?.accounts,
    payload?.data?.items
  ];
  const candidates = [];
  for (const collection of collections) {
    const rows = Array.isArray(collection) ? collection : collection ? [collection] : [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const id = row.account_id || row.id;
      if (!id) continue;
      if (!candidates.some((candidate) => String(candidate.id) === String(id))) {
        candidates.push({ ...row, id: String(id) });
      }
    }
  }
  return candidates;
}

async function resolveActionAccountId() {
  const configuredAccountId = actionConfig().accountId;
  if (configuredAccountId) return configuredAccountId;
  if (discoveredActionAccountId) return discoveredActionAccountId;
  if (!discoveringActionAccountId) {
    discoveringActionAccountId = (async () => {
      const payload = await actionFetch('/v1/accounts', { method: 'GET' });
      const candidates = actionAccountCandidates(payload);
      if (!candidates.length) {
        throw new Error('A Action Connect não devolveu nenhum número conectado para esta chave de API.');
      }

      const preferred = candidates.filter((candidate) => {
        const status = String(candidate.status || candidate.state || candidate.situation || '').toLowerCase();
        const mode = String(candidate.mode || candidate.type || candidate.connection_type || '').toLowerCase();
        const active = !status || ['active', 'ativo', 'connected', 'conectado', 'open'].includes(status);
        const coexistence = !mode || mode.includes('coexist');
        return active && coexistence;
      });
      const choices = preferred.length ? preferred : candidates;
      if (choices.length !== 1) {
        throw new Error('Há mais de um número ativo na Action Connect. Configure ACTION_CONNECT_ACCOUNT_ID na Vercel para escolher qual usar.');
      }
      discoveredActionAccountId = choices[0].id;
      return discoveredActionAccountId;
    })().finally(() => {
      discoveringActionAccountId = null;
    });
  }
  return discoveringActionAccountId;
}

// O adaptador da Action Connect é preenchido conforme a documentação pública
// do provedor. A tela, o banco e o restante do sistema não dependem dele.
async function sendActionConnect(input) {
  const accountId = await resolveActionAccountId();
  const recipient = normalizePhone(input.to);
  const payload = {
    account_id: accountId,
    to: recipient ? `+${recipient}` : String(input.to || ''),
    type: input.type,
    ...(input.clientMessageId ? { reference: String(input.clientMessageId) } : {})
  };

  if (input.type === 'text') {
    payload.text = { body: String(input.body || ''), preview_url: false };
  } else if (input.type === 'template') {
    const parameters = Array.isArray(input.template?.parameters)
      ? input.template.parameters.filter(Boolean).map((text) => ({ type: 'text', text: String(text) }))
      : [];
    payload.template = {
      name: input.template?.name,
      language: input.template?.language || 'pt_BR',
      ...(parameters.length
        ? { components: [{ type: 'body', parameters }] }
        : {})
    };
  } else if (['image', 'audio', 'video', 'document'].includes(input.type)) {
    if (!input.mediaPath) throw new Error('Arquivo de mídia não informado.');
    const downloaded = await downloadStorage(input.mediaPath);
    const mime = String(input.mediaMime || downloaded.mime || '').split(';')[0].trim();
    const form = new FormData();
    form.append('account_id', accountId);
    form.append(
      'file',
      new Blob([downloaded.buffer], { type: mime }),
      input.mediaFilename || 'arquivo'
    );
    const uploaded = await actionFetch('/v1/whatsapp/media', {
      method: 'POST',
      headers: {
        // Cada tentativa usa uma chave própria. Reaproveitar a do cliente
        // faz a Action Connect recusar o reenvio de foto/áudio.
        'Idempotency-Key': randomUUID()
      },
      body: form
    });
    if (!uploaded?.id) throw new Error('A Action Connect não devolveu o ID da mídia enviada.');
    payload[input.type] = {
      media_id: uploaded.id,
      ...(input.caption && input.type !== 'audio' ? { caption: String(input.caption).slice(0, 1024) } : {}),
      ...(input.type === 'document' && input.mediaFilename ? { filename: input.mediaFilename } : {}),
      ...(input.type === 'audio' && uploaded.voice_compatible ? { voice: true } : {})
    };
  } else {
    throw new Error(`Tipo de mensagem não suportado: ${input.type}`);
  }

  const data = await actionFetch('/v1/whatsapp/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': randomUUID()
    },
    body: JSON.stringify(payload)
  });
  return {
    providerMessageId: data?.id || data?.message_id || data?.message?.id || null,
    raw: data
  };
}

async function sendWhatsApp(input) {
  return providerName() === 'action_connect' || providerName() === 'actionconnect'
    ? sendActionConnect(input)
    : sendMeta(input);
}

async function markRead(providerMessageId) {
  if (providerName() === 'meta' || providerName() === 'dualhook') {
    return markMetaRead(providerMessageId);
  }
  return null;
}

function configured() {
  if (providerName() === 'action_connect' || providerName() === 'actionconnect') {
    const config = actionConfig();
    return Boolean(config.apiKey);
  }
  return Boolean(metaToken() && metaPhoneNumberId());
}

module.exports = {
  providerName,
  configured,
  sendWhatsApp,
  markRead,
  downloadMetaMedia,
  metaPhoneNumberId
};
