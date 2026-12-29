const {
  json,
  readJsonBody,
  requireActiveUser,
  normalizePhone,
  previewFor,
  upsertContact,
  insertMessage,
  restSelect,
  restUpdate
} = require('../lib/core');
const { sendWhatsApp } = require('../lib/provider');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'Método não permitido.' });

  try {
    const user = await requireActiveUser(req);
    const input = await readJsonBody(req);
    const type = String(input.type || 'text').toLowerCase();
    const phone = normalizePhone(input.phone || input.to || input.wa_id);
    const waId = String(input.wa_id || phone || '').trim();
    if (!waId) return json(res, 400, { ok: false, error: 'Informe o número do cliente com DDD.' });
    if (type === 'text' && !String(input.body || '').trim()) {
      return json(res, 400, { ok: false, error: 'Digite uma mensagem.' });
    }
    if (['image', 'audio', 'video', 'document'].includes(type) && !input.media_path) {
      return json(res, 400, { ok: false, error: 'Arquivo não enviado.' });
    }
    if (input.media_path && !String(input.media_path).startsWith(`outbound/${user.id}/`)) {
      return json(res, 403, { ok: false, error: 'Arquivo inválido para este usuário.' });
    }
    if (type === 'template' && !input.template?.name) {
      return json(res, 400, { ok: false, error: 'Informe o nome do modelo aprovado.' });
    }

    const clientMessageId = String(input.client_message_id || '').trim() || null;
    if (clientMessageId) {
      const existing = await restSelect(
        'wa_messages',
        `select=*&client_message_id=eq.${encodeURIComponent(clientMessageId)}&limit=1`
      );
      if (existing?.[0]?.status !== 'failed' && existing?.[0]) {
        return json(res, 200, { ok: true, duplicate: true, message: existing[0] });
      }
    }

    const now = new Date().toISOString();
    const preview = previewFor(type, input.body, input.caption);
    const contact = await upsertContact({
      waId,
      phone: phone || null,
      name: input.name || null,
      profileName: null,
      preview,
      messageAt: now,
      inbound: false
    });

    let saved;
    if (clientMessageId) {
      const existing = await restSelect(
        'wa_messages',
        `select=*&client_message_id=eq.${encodeURIComponent(clientMessageId)}&limit=1`
      );
      if (existing?.[0]) {
        const rows = await restUpdate('wa_messages', `id=eq.${existing[0].id}`, {
          status: 'sending',
          error_message: null,
          message_at: now
        });
        saved = rows[0];
      }
    }
    if (!saved) {
      const result = await insertMessage({
        contact_id: contact.id,
        client_message_id: clientMessageId,
        direction: 'outbound',
        type,
        body: input.body || null,
        caption: input.caption || null,
        media_path: input.media_path || null,
        media_mime: input.media_mime || null,
        media_filename: input.media_filename || null,
        media_size: input.media_size || null,
        status: 'sending',
        sent_by: user.id,
        message_at: now
      });
      saved = result.message;
    }

    try {
      const sent = await sendWhatsApp({
        to: phone || waId,
        type,
        body: input.body,
        caption: input.caption,
        mediaPath: input.media_path,
        mediaMime: input.media_mime,
        mediaFilename: input.media_filename,
        template: input.template,
        clientMessageId: clientMessageId || saved.id
      });
      const rows = await restUpdate('wa_messages', `id=eq.${saved.id}`, {
        provider_message_id: sent.providerMessageId,
        status: 'sent',
        raw: sent.raw,
        error_message: null
      });
      return json(res, 200, { ok: true, message: rows[0] || saved, contact });
    } catch (error) {
      await restUpdate('wa_messages', `id=eq.${saved.id}`, {
        status: 'failed',
        error_message: error.message
      }).catch(() => {});
      return json(res, error.statusCode || 502, {
        ok: false,
        error: error.message,
        message_id: saved.id
      });
    }
  } catch (error) {
    return json(res, error.statusCode || 500, { ok: false, error: error.message });
  }
};
