const {
  json,
  readJsonBody,
  requireActiveUser,
  restSelect,
  restDelete,
  deleteStorage
} = require('../lib/core');

module.exports = async (req, res) => {
  if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'Método não permitido.' });
  try {
    const user = await requireActiveUser(req);
    if (user.role !== 'admin') {
      return json(res, 403, { ok: false, error: 'Somente o administrador pode excluir conversas.' });
    }
    const input = await readJsonBody(req);
    const contactId = String(input.contact_id || '').trim();
    if (!contactId) return json(res, 400, { ok: false, error: 'Conversa não informada.' });

    const contacts = await restSelect(
      'wa_contacts',
      `select=id&id=eq.${encodeURIComponent(contactId)}&limit=1`
    );
    if (!contacts || !contacts[0]) {
      return json(res, 404, { ok: false, error: 'Conversa não encontrada.' });
    }

    const messages = await restSelect(
      'wa_messages',
      `select=media_path&contact_id=eq.${encodeURIComponent(contactId)}&media_path=not.is.null&limit=1000`
    );
    await deleteStorage((messages || []).map((message) => message.media_path)).catch(() => {});
    await restDelete('wa_contacts', `id=eq.${encodeURIComponent(contactId)}`);
    return json(res, 200, { ok: true });
  } catch (error) {
    return json(res, error.statusCode || 500, {
      ok: false,
      error: error.message || 'Não consegui excluir a conversa.'
    });
  }
};
