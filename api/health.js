const { env, json } = require('../lib/core');
const { providerName, configured } = require('../lib/provider');

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'Método não permitido.' });
  const provider = providerName();
  const isAction = provider === 'action_connect' || provider === 'actionconnect';
  return json(res, 200, {
    ok: true,
    service: 'Central WhatsApp Oficial',
    provider,
    supabase_configurado: Boolean(env('SUPABASE_URL') && (env('SUPABASE_SERVICE_ROLE_KEY') || env('SUPABASE_SECRET_KEY'))),
    whatsapp_configurado: configured(),
    webhook_assinatura_configurada: Boolean(
      isAction
        ? env('ACTION_CONNECT_WEBHOOK_SECRET')
        : provider === 'dualhook'
          ? env('DUALHOOK_WABA_ID') && env('DUALHOOK_PHONE_NUMBER_ID')
          : env('META_APP_SECRET')
    )
  });
};
