const {
  env,
  previewFor,
  upsertContact,
  insertMessage,
  updateMessageByProviderId,
  updateMessageByAnyId,
  uploadStorage,
  extensionForMime,
  normalizePhone
} = require('./core');
const { providerName, downloadMetaMedia } = require('./provider');

function isoFromTimestamp(value) {
  if (!value) return new Date().toISOString();
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) {
    return new Date(numeric < 100000000000 ? numeric * 1000 : numeric).toISOString();
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

function textFromMessage(message) {
  if (!message || typeof message !== 'object') return '';
  return String(
    message.text?.body ||
    message.text ||
    message.body ||
    message.caption ||
    message.button?.text ||
    message.interactive?.button_reply?.title ||
    message.interactive?.list_reply?.title ||
    ''
  );
}

function mediaFromMessage(message) {
  if (!message || typeof message !== 'object') return null;
  const type = String(message.type || '').toLowerCase();
  const media = message[type] || message.media || message.attachment || null;
  if (!media || typeof media !== 'object') return null;
  return {
    id: media.id || media.media_id || message.media_id || null,
    url: media.url || media.link || media.download_url || null,
    mime: media.mime_type || media.mimetype || media.content_type || null,
    filename: media.filename || media.file_name || null,
    caption: media.caption || message.caption || null,
    size: media.file_size || media.size || null
  };
}

async function storeInboundMedia({ provider, message, type, providerMessageId, actionMessageId, actionConversationId }) {
  const media = mediaFromMessage(message);
  if (!media || !['image', 'audio', 'video', 'document', 'sticker'].includes(type)) {
    return { media: null, path: null, mime: null, filename: null, size: null };
  }

  let downloaded = null;
  try {
  if (provider === 'action_connect' && !actionMessageId && actionConversationId && providerMessageId) {
    // O eco do aplicativo não documenta message_id interno. Procura a mesma
    // mensagem na conversa da Action Connect pelo wamid para baixar a mídia.
    const base = (env('ACTION_CONNECT_BASE_URL', 'https://actionconnect.com.br') || '').replace(/\/$/, '');
    const response = await fetch(
      `${base}/v1/whatsapp/conversations/${encodeURIComponent(actionConversationId)}/messages?limit=100`,
      { headers: { Authorization: `Bearer ${env('ACTION_CONNECT_API_KEY')}` } }
    );
    if (response.ok) {
      const data = await response.json().catch(() => ({}));
      const items = Array.isArray(data) ? data : (data.data || data.messages || data.items || []);
      const found = items.find((item) => item.wamid === providerMessageId);
      if (found?.id) actionMessageId = found.id;
    }
  }
  if (provider === 'action_connect' && actionMessageId) {
    const base = (env('ACTION_CONNECT_BASE_URL', 'https://actionconnect.com.br') || '').replace(/\/$/, '');
    const response = await fetch(
      `${base}/v1/whatsapp/messages/${encodeURIComponent(actionMessageId)}/media`,
      { headers: { Authorization: `Bearer ${env('ACTION_CONNECT_API_KEY')}` } }
    );
    if (!response.ok) throw new Error(`Não consegui baixar a mídia da Action Connect (${response.status}).`);
    downloaded = {
      buffer: Buffer.from(await response.arrayBuffer()),
      mime: media.mime || response.headers.get('content-type') || 'application/octet-stream',
      filename: media.filename,
      size: media.size
    };
  } else if (provider === 'meta' && media.id) {
    downloaded = await downloadMetaMedia(media.id);
  } else if (media.url) {
    const headers = {};
    const apiKey = env('ACTION_CONNECT_API_KEY');
    if (provider !== 'meta' && apiKey && /actionconnect\.com\.br/i.test(media.url)) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    const response = await fetch(media.url, { headers });
    if (!response.ok) throw new Error(`Não consegui baixar a mídia recebida (${response.status}).`);
    downloaded = {
      buffer: Buffer.from(await response.arrayBuffer()),
      mime: media.mime || response.headers.get('content-type') || 'application/octet-stream',
      filename: media.filename,
      size: media.size
    };
  }
  } catch (error) {
    // Salva a mensagem mesmo se a mídia falhar; o erro fica no log da função.
    console.error('Falha ao baixar mídia recebida:', error.message);
    downloaded = null;
  }

  if (!downloaded) {
    return {
      media,
      path: null,
      mime: media.mime,
      filename: media.filename,
      size: media.size
    };
  }

  const mime = String(downloaded.mime || media.mime || 'application/octet-stream').split(';')[0].trim();
  const safeId = String(providerMessageId || Date.now()).replace(/[^a-zA-Z0-9._-]/g, '_');
  const path = `inbound/${new Date().toISOString().slice(0, 10)}/${safeId}.${extensionForMime(mime)}`;
  try {
    await uploadStorage(path, downloaded.buffer, mime);
  } catch (error) {
    console.error('Falha ao guardar mídia recebida:', error.message);
    return { media, path: null, mime, filename: downloaded.filename || media.filename, size: downloaded.size || downloaded.buffer.length };
  }
  return {
    media,
    path,
    mime,
    filename: downloaded.filename || media.filename,
    size: downloaded.size || downloaded.buffer.length
  };
}

async function saveNormalizedMessage({
  provider,
  direction,
  waId,
  phone,
  name,
  profileName,
  message,
  countUnread = true,
  actionMessageId = null,
  actionConversationId = null,
  rawEnvelope = null
}) {
  const type = String(message?.type || 'text').toLowerCase();
  const providerMessageId = message?.id || message?.message_id || message?.wamid || null;
  const messageAt = isoFromTimestamp(message?.timestamp || message?.created_at || message?.sent_at);
  const body = textFromMessage(message);
  const mediaInfo = await storeInboundMedia({
    provider, message, type, providerMessageId, actionMessageId, actionConversationId
  });
  const caption = mediaInfo.media?.caption || message?.caption || null;
  const preview = previewFor(type, body, caption);
  const contact = await upsertContact({
    waId,
    phone: phone || normalizePhone(waId) || null,
    name,
    profileName,
    preview,
    messageAt,
    inbound: direction === 'inbound' && countUnread
  });

  return insertMessage({
    contact_id: contact.id,
    provider_message_id: providerMessageId,
    direction,
    type,
    body: body || null,
    caption,
    media_path: mediaInfo.path,
    media_mime: mediaInfo.mime,
    media_filename: mediaInfo.filename,
    media_size: mediaInfo.size,
    status: direction === 'inbound' ? 'received' : 'sent',
    raw: rawEnvelope || message,
    message_at: messageAt
  });
}

async function processMetaPayload(payload) {
  const results = [];
  const entries = Array.isArray(payload?.entry) ? payload.entry : [];

  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      const field = change?.field;
      const value = change?.value || {};
      const contactsByWaId = new Map();
      for (const contact of value.contacts || []) {
        contactsByWaId.set(String(contact.wa_id || contact.user_id || ''), contact);
      }

      if (field === 'messages' || (!field && value.messages)) {
        for (const message of value.messages || []) {
          const waId = String(message.from || message.from_user_id || '');
          const contact = contactsByWaId.get(waId) || {};
          results.push(await saveNormalizedMessage({
            provider: 'meta',
            direction: 'inbound',
            waId,
            phone: normalizePhone(message.from) || null,
            name: contact.profile?.name || null,
            profileName: contact.profile?.name || null,
            message
          }));
        }
        for (const status of value.statuses || []) {
          const patch = { status: status.status || 'sent', raw: status };
          if (status.errors?.length) {
            patch.error_message = status.errors.map((e) => [e.error_data?.details, e.title || e.message, e.code].filter(Boolean).join(' — ')).join('; ');
          }
          results.push(await updateMessageByProviderId(status.id, patch));
        }
      }

      if (field === 'smb_message_echoes') {
        const echoes = value.message_echoes || value.messages || [];
        for (const message of echoes) {
          const waId = String(message.to || message.to_user_id || message.recipient_id || '');
          const contact = contactsByWaId.get(waId) || {};
          results.push(await saveNormalizedMessage({
            provider: 'meta',
            direction: 'outbound',
            waId,
            phone: normalizePhone(message.to) || null,
            name: contact.profile?.name || null,
            profileName: contact.profile?.name || null,
            message,
            countUnread: false
          }));
        }
      }

      if (field === 'history') {
        const histories = Array.isArray(value.history) ? value.history : [value.history].filter(Boolean);
        for (const history of histories) {
          const threads = history?.threads || history?.conversations || [];
          for (const thread of threads) {
            const waId = String(thread.id || thread.wa_id || thread.contact?.wa_id || '');
            for (const message of thread.messages || []) {
              const outbound = Boolean(
                message.from_me ||
                message.direction === 'outbound' ||
                (message.from && normalizePhone(message.from) !== normalizePhone(waId))
              );
              results.push(await saveNormalizedMessage({
                provider: 'meta',
                direction: outbound ? 'outbound' : 'inbound',
                waId,
                phone: normalizePhone(waId) || null,
                name: thread.contact?.profile?.name || thread.name || null,
                profileName: thread.contact?.profile?.name || null,
                message,
                countUnread: false
              }));
            }
          }
        }
      }

      if (field === 'smb_app_state_sync') {
        const syncItems = value.state_sync || value.contacts || [];
        for (const item of syncItems) {
          const contact = item.contact || item;
          const phone = normalizePhone(contact.phone_number || contact.phone || contact.wa_id);
          if (!phone || contact.action === 'remove' || item.action === 'remove') continue;
          await upsertContact({
            waId: phone,
            phone,
            name: contact.full_name || contact.first_name || contact.name || null,
            profileName: contact.full_name || contact.first_name || null,
            preview: null,
            messageAt: new Date().toISOString(),
            inbound: false
          });
        }
      }
    }
  }
  return results;
}

function findFirstObject(value, keys) {
  if (!value || typeof value !== 'object') return null;
  for (const key of keys) {
    if (value[key] && typeof value[key] === 'object') return value[key];
  }
  return null;
}

async function processActionPayload(payload) {
  const eventType = String(payload?.event || payload?.type || '');
  const data = payload?.data || {};

  if (['message.sent', 'message.delivered', 'message.read', 'message.failed', 'message.held'].includes(eventType)) {
    const status = String(data.status || eventType.split('.').pop() || 'sent');
    const errors = Array.isArray(data.errors) ? data.errors : [];
    const patch = {
      status: status === 'held' ? 'sending' : status,
      error_message: errors.length
        ? errors.map((error) => [error.error_data?.details, error.title || error.message, error.code].filter(Boolean).join(' — ')).filter(Boolean).join('; ')
        : null,
      raw: payload
    };
    if (data.wamid) patch.provider_message_id = data.wamid;
    return updateMessageByAnyId(
      [data.message_id, data.wamid, data.reference],
      patch
    );
  }

  if (!['message.received', 'message.echo'].includes(eventType)) return [];

  const isEcho = eventType === 'message.echo';
  const message = data.message || {};
  const contact = data.contact || {};
  const phone = normalizePhone(contact.phone || (isEcho ? data.to : data.from));
  if (!phone) return [];

  const normalizedMessage = {
    ...message,
    id: message.id || data.wamid || data.message_id || null,
    type: String(data.type || message.type || 'text').toLowerCase(),
    timestamp: data.timestamp || message.timestamp || payload.timestamp
  };

  return [await saveNormalizedMessage({
    provider: 'action_connect',
    direction: isEcho ? 'outbound' : 'inbound',
    waId: phone,
    phone,
    name: contact.name || null,
    profileName: contact.name || null,
    message: normalizedMessage,
    countUnread: !isEcho,
    actionMessageId: data.message_id || null,
    actionConversationId: data.conversation_id || null,
    rawEnvelope: payload
  })];
}

async function processWebhookPayload(payload) {
  if (payload?.object === 'whatsapp_business_account' || Array.isArray(payload?.entry)) {
    return processMetaPayload(payload);
  }
  if (providerName() === 'action_connect' || providerName() === 'actionconnect') {
    return processActionPayload(payload);
  }
  return processMetaPayload(payload);
}

module.exports = {
  processWebhookPayload,
  processMetaPayload,
  processActionPayload,
  isoFromTimestamp,
  textFromMessage,
  mediaFromMessage
};
