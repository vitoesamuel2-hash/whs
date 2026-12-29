const {
  json,
  readJsonBody,
  requireActiveUser,
  restSelect,
  restUpdate
} = require('../lib/core');
const { markRead } = require('../lib/provider');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'Método não permitido.' });
  try {
    await requireActiveUser(req);
    const input = await readJsonBody(req);
    const contactId = String(input.contact_id || '').trim();
    if (!contactId) return json(res, 400, { ok: false, error: 'Conversa não informada.' });

    const unread = await restSelect(
      'wa_messages',
      `select=id,provider_message_id&contact_id=eq.${encodeURIComponent(contactId)}&direction=eq.inbound&status=neq.read&order=message_at.desc&limit=1`
    );
    const latest = unread?.[0];
    if (latest?.provider_message_id) {
      await markRead(latest.provider_message_id).catch(() => null);
    }
    await restUpdate('wa_contacts', `id=eq.${encodeURIComponent(contactId)}`, { unread_count: 0 });
    await restUpdate(
      'wa_messages',
      `contact_id=eq.${encodeURIComponent(contactId)}&direction=eq.inbound&status=neq.read`,
      { status: 'read' }
    );
    return json(res, 200, { ok: true });
  } catch (error) {
    return json(res, error.statusCode || 500, { ok: false, error: error.message });
  }
};
