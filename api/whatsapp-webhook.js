const {
  env,
  json,
  readRawBody,
  verifyHmac,
  restInsert,
  restSelect,
  restUpdate
} = require('../lib/core');
const { providerName } = require('../lib/provider');
const { processWebhookPayload } = require('../lib/webhook');

module.exports = async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      const url = new URL(req.url, 'https://localhost');
      const mode = url.searchParams.get('hub.mode');
      const token = url.searchParams.get('hub.verify_token');
      const challenge = url.searchParams.get('hub.challenge');
      if (mode && challenge) {
        if (token && token === env('WHATSAPP_VERIFY_TOKEN')) {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          return res.end(challenge);
        }
        return json(res, 403, { ok: false, error: 'Token de verificação inválido.' });
      }
      return json(res, 200, {
        ok: true,
        service: 'Central WhatsApp Oficial',
        provider: providerName(),
        webhook: true
      });
    }

    if (req.method !== 'POST') {
      return json(res, 405, { ok: false, error: 'Método não permitido.' });
    }

    const rawBody = await readRawBody(req);
    const provider = providerName();
    const isAction = provider === 'action_connect' || provider === 'actionconnect';

    if (isAction) {
      const secret = env('ACTION_CONNECT_WEBHOOK_SECRET');
      const signature =
        req.headers['x-action-signature'] ||
        req.headers['x-action-connect-signature'] ||
        req.headers['x-webhook-signature'] ||
        req.headers['x-signature'];
      if (secret && !verifyHmac(rawBody, signature, secret)) {
        return json(res, 401, { ok: false, error: 'Assinatura do webhook inválida.' });
      }
    } else if (provider !== 'dualhook') {
      const secret = env('META_APP_SECRET');
      if (secret && !verifyHmac(rawBody, req.headers['x-hub-signature-256'], secret)) {
        return json(res, 401, { ok: false, error: 'Assinatura da Meta inválida.' });
      }
    }
    // No Dualhook, a Meta assina com o app do provedor; a validação é feita
    // logo abaixo conferindo WABA e phone_number_id esperados.

    let payload;
    try {
      payload = JSON.parse(rawBody.toString('utf8') || '{}');
    } catch {
      return json(res, 400, { ok: false, error: 'JSON inválido.' });
    }

    if (provider === 'dualhook') {
      const expectedWaba = env('DUALHOOK_WABA_ID');
      const expectedPhoneId = env('DUALHOOK_PHONE_NUMBER_ID');
      const entries = Array.isArray(payload?.entry) ? payload.entry : [];
      const wabaOk = !expectedWaba || entries.some((entry) => String(entry?.id || '') === expectedWaba);
      const phoneIds = entries.flatMap((entry) =>
        (entry?.changes || []).map((change) => change?.value?.metadata?.phone_number_id).filter(Boolean)
      );
      const phoneOk = !expectedPhoneId || !phoneIds.length || phoneIds.includes(expectedPhoneId);
      if (!wabaOk || !phoneOk) {
        return json(res, 401, { ok: false, error: 'Webhook de outra conta do WhatsApp.' });
      }
    }

    const eventId = String(
      payload?.id || payload?.event_id || req.headers['x-event-id'] || ''
    ) || null;
    const eventType = String(
      payload?.event || payload?.type || payload?.entry?.[0]?.changes?.[0]?.field || 'webhook'
    );

    let eventRow = null;
    try {
      eventRow = await restInsert('wa_webhook_events', {
        provider,
        event_id: eventId,
        event_type: eventType,
        payload
      });
    } catch (error) {
      if (/duplicate|unique/i.test(error.message) && eventId) {
        const existing = await restSelect(
          'wa_webhook_events',
          `select=*&provider=eq.${encodeURIComponent(provider)}&event_id=eq.${encodeURIComponent(eventId)}&limit=1`
        );
        eventRow = existing?.[0] || null;
        if (eventRow?.processed_at) {
          return json(res, 200, { ok: true, duplicate: true });
        }
        // Se a tentativa anterior falhou, processa novamente nesta reentrega.
      } else {
        throw error;
      }
    }

    try {
      const results = await processWebhookPayload(payload);
      if (eventRow?.id) {
        await restUpdate('wa_webhook_events', `id=eq.${eventRow.id}`, {
          processed_at: new Date().toISOString()
        });
      }
      return json(res, 200, { ok: true, processed: Array.isArray(results) ? results.length : 1 });
    } catch (error) {
      if (eventRow?.id) {
        await restUpdate('wa_webhook_events', `id=eq.${eventRow.id}`, {
          error_message: error.message
        }).catch(() => {});
      }
      // Retorna erro para a Meta/provedor tentar novamente quando for falha temporária.
      return json(res, 500, { ok: false, error: 'Falha ao processar o evento.' });
    }
  } catch (error) {
    return json(res, error.statusCode || 500, { ok: false, error: error.message });
  }
};
