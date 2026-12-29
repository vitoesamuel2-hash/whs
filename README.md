# Central WhatsApp Oficial

Sistema separado do JarinUber para atender conversas privadas do WhatsApp pela API oficial.

A atendente abre o endereço do sistema no navegador do celular, entra com login próprio e consegue:

- ver a lista de conversas e o histórico salvo no Supabase;
- receber texto, foto, áudio, vídeo e documento;
- responder com texto;
- enviar foto da galeria/câmera;
- gravar e enviar áudio pelo microfone do navegador;
- ver respostas que o dono enviar pelo aplicativo WhatsApp Business, quando a conexão estiver em coexistência e o provedor entregar o evento de eco;
- iniciar conversa com modelo aprovado quando a janela de 24 horas estiver fechada.

Não entram neste sistema: grupos, ligações, status, catálogo e listas de transmissão. A API oficial trabalha com conversas individuais.

## Arquitetura

```text
Cliente no WhatsApp
        ↓
Meta / provedor oficial aprovado
        ↓ webhook
Vercel: api/whatsapp-webhook.js
        ↓
Supabase: wa_contacts + wa_messages + bucket wa-media
        ↓
index.html no celular da atendente
        ↓
Vercel: api/send.js → Meta / provedor oficial → cliente
```

O `index.html` é a tela. As pastas `api/` e `lib/` são obrigatórias: elas guardam as chaves secretas fora do navegador, recebem o webhook e enviam as mensagens.

## Caminho recomendado para manter o aplicativo no celular

Para o mesmo número continuar no WhatsApp Business do celular e também funcionar neste sistema, use a **coexistência**. A Meta só libera esse cadastro por um parceiro/provedor de tecnologia aprovado.

Este pacote foi preparado para a Action Connect, que se apresenta como Tech Provider da Meta e oferece coexistência com API e webhook para sistema próprio. Na consulta feita em 28/12/2026, o preço publicado era R$ 29,90 por número/mês, primeiro mês grátis para 1 número e até 1.000 mensagens enviadas. Cobranças da Meta são separadas. Confirme o preço na tela de contratação.

Também existe modo direto com a Meta (`WHATSAPP_PROVIDER=meta`) para número que já tenha token e `phone_number_id` da Cloud API. Não migre o número atual para API somente sem entender a consequência: no modo somente API, ele deixa de funcionar no aplicativo do celular.

## Passo a passo

### 1. Criar um projeto separado no Supabase

Use um projeto novo, separado do JarinUber, para não misturar usuários e conversas.

1. Crie o projeto no Supabase.
2. Abra **SQL Editor**.
3. Cole todo o conteúdo de `supabase_whatsapp.sql` e clique em **Run**.
4. Abra **Authentication → Users → Add user** e crie seu usuário administrador.
5. Crie também o usuário da atendente.
6. Abra **Table Editor → wa_users**.
7. No seu usuário, coloque `role = admin` e `active = true`.
8. No usuário da atendente, deixe `role = attendant` e coloque `active = true`.

Usuário novo nasce desativado. Isso impede que um cadastro qualquer veja as conversas.

### 2. Subir os arquivos

Crie um repositório novo no GitHub, separado do JarinUber, e suba na raiz:

```text
index.html
api/
lib/
vercel.json
package.json
supabase_whatsapp.sql
README.md
```

Não suba `.env` preenchido. O `.env.example` é só modelo.

### 3. Criar o projeto na Vercel

1. Importe o repositório novo na Vercel.
2. Faça o primeiro deploy.
3. Abra **Settings → Environment Variables**.
4. Cadastre as variáveis abaixo em Production, Preview e Development, conforme sua necessidade.
5. Faça um novo deploy depois de cadastrar.

```text
SUPABASE_URL
SUPABASE_ANON_KEY
SUPABASE_SERVICE_ROLE_KEY
WHATSAPP_PROVIDER=action_connect
ACTION_CONNECT_API_KEY
ACTION_CONNECT_ACCOUNT_ID
ACTION_CONNECT_WEBHOOK_SECRET
```

Nunca envie essas chaves no chat e nunca coloque chave secreta no `index.html`.

### 4. Conferir a saúde do sistema

Abra:

```text
https://SEU-SISTEMA.vercel.app/api/health
```

O esperado é:

```json
{
  "ok": true,
  "provider": "action_connect",
  "supabase_configurado": true,
  "whatsapp_configurado": true,
  "webhook_assinatura_configurada": true
}
```

### 5. Conectar o número em coexistência

1. Crie a conta no provedor oficial escolhido.
2. Conecte o número pela tela oficial da Meta, escolhendo manter o WhatsApp Business no celular/coexistência.
3. Autorize o compartilhamento do histórico se quiser importar conversas individuais anteriores, quando o provedor oferecer.
4. Copie do painel do provedor a chave de API, o `account_id` e o segredo do webhook para as variáveis da Vercel.
5. Cadastre este webhook no provedor:

```text
https://SEU-SISTEMA.vercel.app/api/whatsapp-webhook
```

6. Ative pelo menos estes eventos: `message.received`, `message.echo`, `message.sent`, `message.delivered`, `message.read` e `message.failed`. Se deixar a lista vazia, o provedor envia todos; este sistema ignora os que não usa.
7. Guarde o segredo do webhook no momento da criação, porque ele aparece uma única vez, e cadastre esse valor em `ACTION_CONNECT_WEBHOOK_SECRET` na Vercel.
8. Faça redeploy na Vercel se alguma variável tiver sido alterada.

### 6. Testar sem pressa

1. Abra o sistema no seu celular e entre como administrador.
2. De outro número, envie uma mensagem de texto para o WhatsApp Business.
3. Confira se a conversa apareceu.
4. Responda pelo sistema.
5. Envie uma foto pelo sistema.
6. Grave um áudio pelo sistema.
7. Responda uma vez pelo aplicativo WhatsApp Business e confira se o eco apareceu no sistema.
8. Saia da sua conta, entre com o usuário da atendente no celular dela e repita texto, foto e áudio.
9. Só depois considere o sistema pronto para uso diário.

## Janela de 24 horas e modelos

Pela API oficial, resposta livre de texto, foto e áudio depende da janela de atendimento de 24 horas aberta pela última mensagem do cliente. Fora dela, use um modelo aprovado pela Meta.

Mensagens enviadas manualmente pelo aplicativo continuam seguindo as regras do aplicativo, mas não devem ser usadas para burlar as regras da API.

## Áudio

- iPhone/Safari normalmente grava em M4A, formato aceito pela API.
- Android/Chrome normalmente grava em WebM; a tela converte para MP3 antes de enviar.
- Quando o navegador grava OGG/Opus, o envio é marcado como mensagem de voz.
- O limite aplicado na tela é 16 MB.

## Segurança

- Cada pessoa tem login próprio.
- Usuário desativado não entra.
- Fotos e áudios ficam em bucket privado do Supabase.
- Token da Meta/provedor e chave secreta do Supabase ficam só na Vercel.
- O webhook valida assinatura HMAC quando o segredo está configurado.
- Para remover o acesso da atendente, coloque `active = false` em `wa_users` e troque a senha dela no Supabase Auth.

## Limitações honestas

- Este pacote foi testado com dados simulados, não com o número real do Samuel.
- A conexão real depende da conta no provedor, da aprovação/fluxo da Meta e das variáveis corretas na Vercel.
- Grupos não aparecem na API oficial.
- Histórico antigo depende da autorização e do provedor; mídia antiga pode não vir completa.
- O aplicativo WhatsApp Business precisa ser aberto regularmente no celular principal para a coexistência não cair; a referência prática é pelo menos uma vez a cada 14 dias.
