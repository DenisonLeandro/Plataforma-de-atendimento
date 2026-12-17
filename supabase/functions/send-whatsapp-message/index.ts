import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.85.0';
import { fetchWithTimeout } from '../_shared/fetch-with-timeout.ts';
import { findMessageSecret } from '../_shared/message-secret.ts';
import { shouldReopenAfterAgentSend } from '../_shared/conversation-reopen.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

interface SendMessageRequest {
  conversationId: string;
  content?: string;
  messageType: 'text' | 'image' | 'audio' | 'video' | 'document';
  mediaUrl?: string;
  mediaBase64?: string;
  mediaMimetype?: string;
  fileName?: string;
  quotedMessageId?: string;
}

// Helper function to get Evolution API auth headers based on provider type
function getEvolutionAuthHeaders(apiKey: string, providerType: string): Record<string, string> {
  // Evolution Cloud confirmou: ambos usam header 'apikey'
  return { apikey: apiKey };
}

Deno.serve(async (req) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    );

    const body: SendMessageRequest = await req.json();

    // Validate request
    if (!body.conversationId || !body.messageType) {
      return new Response(
        JSON.stringify({ success: false, error: 'conversationId and messageType are required' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (body.messageType === 'text' && !body.content) {
      return new Response(
        JSON.stringify({ success: false, error: 'content is required for text messages' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (body.messageType !== 'text' && !body.mediaUrl && !body.mediaBase64) {
      return new Response(
        JSON.stringify({ success: false, error: 'mediaUrl or mediaBase64 is required for media messages' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Get conversation details including instance info and provider_type
    const { data: conversation, error: convError } = await supabase
      .from('whatsapp_conversations')
      .select(`
        *,
        whatsapp_contacts!inner (
          phone_number,
          name,
          metadata
        ),
        whatsapp_instances!inner (
          id,
          instance_name,
          provider_type,
          instance_id_external
        )
      `)
      .eq('id', body.conversationId)
      .single();

    if (convError || !conversation) {
      console.error('[send] Conversation not found:', convError);
      return new Response(JSON.stringify({ success: false, error: 'Conversation not found' }), {
        status: 404,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    // Fetch instance secrets
    const { data: secrets, error: secretsError } = await supabase
      .from('whatsapp_instance_secrets')
      .select('api_url, api_key')
      .eq('instance_id', (conversation as any).whatsapp_instances.id)
      .single();

    if (secretsError || !secrets) {
      console.error('[send] Failed to fetch instance secrets:', secretsError);
      return new Response(JSON.stringify({ success: false, error: 'Instance secrets not found' }), {
        status: 404,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    const instanceName = (conversation as any).whatsapp_instances.instance_name;
    const providerType = (conversation as any).whatsapp_instances.provider_type || 'self_hosted';
    const instanceIdExternal = (conversation as any).whatsapp_instances.instance_id_external;
    const contact = (conversation as any).whatsapp_contacts;

    // For Cloud, use instance_id_external (UUID) instead of instance_name
    const instanceIdentifier = providerType === 'cloud' && instanceIdExternal
      ? instanceIdExternal
      : instanceName;

    const instanceRowId = (conversation as any).whatsapp_instances.id;
    const baseEvolutionUrl = (secrets.api_url.endsWith('/') ? secrets.api_url.slice(0, -1) : secrets.api_url).replace(/\/manager$/, '');

    // Pré-check do socket Baileys: a Evolution às vezes mantém a instância como
    // "open" mas o socket interno está fechado, e o sendText devolve
    // "Error: Connection Closed". Antes de enviar, conferimos o estado e, se
    // estiver fechado, tentamos um connect leve para reabrir o socket.
    let preState: string | null = null;
    const readConnectionState = async (): Promise<string | null> => {
      try {
        const resp = await fetchWithTimeout(`${baseEvolutionUrl}/instance/connectionState/${instanceIdentifier}`, {
          timeout: 10000,
          headers: { apikey: secrets.api_key },
        });
        if (!resp.ok) return null;
        const txt = await resp.text();
        if (!txt) return null;
        try {
          const data: any = JSON.parse(txt);
          return data?.state ?? data?.instance?.state ?? null;
        } catch { return null; }
      } catch { return null; }
    };
    const waitForOpen = async (maxMs: number): Promise<string | null> => {
      const started = Date.now();
      let last: string | null = null;
      while (Date.now() - started < maxMs) {
        last = await readConnectionState();
        if (last === 'open') return last;
        await new Promise((r) => setTimeout(r, 1500));
      }
      return last;
    };
    try {
      const stateResp = await fetchWithTimeout(`${baseEvolutionUrl}/instance/connectionState/${instanceIdentifier}`, {
        timeout: 15000,
        headers: { apikey: secrets.api_key },
      });
      if (stateResp.ok) {
        const stateText = await stateResp.text();
        let stateData: any = {};
        if (stateText) { try { stateData = JSON.parse(stateText); } catch (e) { console.warn('[send-whatsapp-message] Falha ao parsear estado da conexão:', e); } }
        preState = stateData?.state ?? stateData?.instance?.state ?? null;
        if (preState !== 'open') {
          console.warn('[send-whatsapp-message] Socket fechado antes do envio, tentando reabrir');
          await fetchWithTimeout(`${baseEvolutionUrl}/instance/connect/${instanceIdentifier}`, {
            timeout: 20000,
            headers: { apikey: secrets.api_key },
          }).catch(() => null);
          preState = await waitForOpen(15000);
        }
      } else {
        console.warn('[send-whatsapp-message] PRÉ-envio connectionState HTTP', stateResp.status);
      }
    } catch (e) {
      console.warn('[send-whatsapp-message] Pré-check de estado falhou (ignorado):', e);
    }

    // Determine destination candidates using the same JID that Evolution/WhatsApp
    // uses for this conversation whenever possible. Some Brazilian numbers differ
    // by the 9th digit in the saved contact, and sending to the stale phone_number
    // is accepted by Evolution but immediately comes back as ACK ERROR. We keep
    // a fallback candidate so an alternate key can be tried at the HTTP layer.
    const destinationCandidates = await resolveDestinationCandidates(
      supabase,
      body.conversationId,
      contact.phone_number,
      contact.metadata || {},
      ((conversation as any).metadata || {})
    );
    const destinationNumber = destinationCandidates[0];
    console.log(
      `[send-whatsapp-message] Destination candidates for ${body.conversationId}: ${JSON.stringify(destinationCandidates)}`
    );

    // Para mensagens de mídia, baixamos o arquivo do Storage e enviamos como
    // base64. Isso evita que o envio falhe quando a Evolution API não consegue
    // acessar a URL pública do Supabase (causa comum do "arquivo somindo").
    if (
      body.messageType !== 'text' &&
      !body.mediaBase64 &&
      body.mediaUrl
    ) {
      try {
        body.mediaBase64 = await fetchMediaAsBase64(body.mediaUrl, supabase);
      } catch (mediaError) {
        // Bucket é privado: sem base64 a Evolution não consegue baixar o arquivo.
        console.error('[send-whatsapp-message] Failed to convert media to base64:', mediaError);
        return new Response(
          JSON.stringify({
            success: false,
            error: `Não foi possível ler o arquivo do storage: ${mediaError instanceof Error ? mediaError.message : 'erro desconhecido'}`,
          }),
          { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    }

    // Get correct auth headers based on provider type
    const authHeaders = getEvolutionAuthHeaders(secrets.api_key, providerType);

    // Envio com fallback de JID: se o primeiro candidato falhar no nível HTTP
    // (ou a Evolution responder "exists:false" / "not on WhatsApp"), tentamos
    // o próximo candidato antes de expor o erro ao usuário. Isso evita ficar
    // preso em uma chave de roteamento (número vs. LID) que a rede WhatsApp
    // não aceita mais.
    const looksLikeRoutingRejection = (txt: string) =>
      /"exists"\s*:\s*false/i.test(txt || '') ||
      /not\s*on\s*whatsapp/i.test(txt || '') ||
      /invalid\s*number/i.test(txt || '');

    const doSendWith = async (candidate: string) => {
      const built = buildEvolutionRequest(
        secrets.api_url,
        instanceIdentifier,
        candidate,
        body
      );
      const r = await fetchWithTimeout(built.endpoint, {
        timeout: 15000,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify(built.requestBody),
      });
      const txt = await r.text();
      return { ok: r.ok, status: r.status, text: txt, candidate };
    };

    let attempt = await doSendWith(destinationNumber);
    let usedCandidate = destinationNumber;

    // Se falhou por roteamento (não por socket), tenta o próximo candidato.
    for (let i = 1; i < destinationCandidates.length; i++) {
      const httpFailed = !attempt.ok;
      const routingRejected = attempt.ok && looksLikeRoutingRejection(attempt.text);
      if (!httpFailed && !routingRejected) break;
      // Não trocamos de candidato para "Connection Closed" — isso é socket, não JID.
      if (httpFailed && /Connection\s*Closed/i.test(attempt.text)) break;
      const alt = destinationCandidates[i];
      console.warn(
        `[send-whatsapp-message] Tentativa com ${usedCandidate} falhou (${attempt.status}). Tentando candidato alternativo: ${alt}`
      );
      const next = await doSendWith(alt);
      attempt = next;
      usedCandidate = alt;
      if (attempt.ok && !looksLikeRoutingRejection(attempt.text)) break;
    }

    // Se a Evolution devolveu "Connection Closed", o socket Baileys caiu.
    // Tentamos reabrir uma vez via /instance/connect e reenviar.
    const looksLikeConnectionClosed = (txt: string) =>
      /Connection\s*Closed/i.test(txt || '');

    if (!attempt.ok && looksLikeConnectionClosed(attempt.text)) {
      console.warn('[send-whatsapp-message] Connection Closed no envio, tentando recuperar socket e reenviar');
      // Log do estado pós-erro para distinguir "socket flapando" de "sessão expirada"
      try {
        const postResp = await fetchWithTimeout(`${baseEvolutionUrl}/instance/connectionState/${instanceIdentifier}`, {
          timeout: 15000,
          headers: { apikey: secrets.api_key },
        });
        const postTxt = postResp.ok ? await postResp.text() : '';
        console.warn('[send-whatsapp-message] PÓS-erro connectionState HTTP', postResp.status, 'body:', postTxt);
      } catch (e) { console.warn('[send-whatsapp-message] Falha no bloco de reconexão:', e); }
      try {
        const reconnResp = await fetchWithTimeout(`${baseEvolutionUrl}/instance/connect/${instanceIdentifier}`, {
          timeout: 20000,
          headers: { apikey: secrets.api_key },
        });
        const reconnTxt = await reconnResp.text().catch(() => '');
        const hasQr = /"code"\s*:\s*"[^"]{20,}/.test(reconnTxt) || /"base64"\s*:\s*"[^"]{20,}/.test(reconnTxt);
        console.warn('[send-whatsapp-message] /instance/connect respondeu', reconnResp.status, 'qr?', hasQr);
        // marca instância como "connecting" para refletir o estado real
        await supabase
          .from('whatsapp_instances')
          .update({ status: 'connecting', updated_at: new Date().toISOString() })
          .eq('id', instanceRowId);
        // Aguarda o socket voltar ao estado "open" antes de reenviar; se não
        // voltar em ~15s, não adianta martelar — devolvemos a mensagem amigável.
        const finalState = await waitForOpen(15000);
        if (finalState === 'open') {
          attempt = await doSendWith(usedCandidate);
        } else {
          console.warn('[send-whatsapp-message] Socket não voltou para "open" após reconexão. Estado final:', finalState);
        }
      } catch (e) {
        console.error('[send-whatsapp-message] Falha ao tentar recuperar socket:', e);
      }
    }

    if (!attempt.ok) {
      console.error('[send-whatsapp-message] Evolution API error:', attempt.status, attempt.text);

      // Mensagem amigável quando for o caso clássico do socket fechado
      const friendly = looksLikeConnectionClosed(attempt.text)
        ? 'A conexão com o WhatsApp caiu nesta instância (socket fechado). Vá em Configurações → Instâncias e clique em "Reconectar". Se persistir, leia o QR Code novamente.'
        : `Evolution API (${attempt.status}): ${attempt.text || 'falha ao enviar mensagem'}`;

      // Sincroniza o status no banco quando for connection closed
      if (looksLikeConnectionClosed(attempt.text)) {
        try {
          await supabase
            .from('whatsapp_instances')
            .update({ status: 'connecting', updated_at: new Date().toISOString() })
            .eq('id', instanceRowId);
        } catch (_e) {
          // status sync is best-effort; keep returning the send failure below
        }
      }

      return new Response(
        JSON.stringify({ success: false, error: friendly, code: looksLikeConnectionClosed(attempt.text) ? 'CONNECTION_CLOSED' : 'EVOLUTION_ERROR' }),
        { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const evolutionData = attempt.text ? JSON.parse(attempt.text) : {};

    // Extract message ID from Evolution API response
    const messageId = evolutionData.key?.id || `msg_${Date.now()}`;

    // Extract media URL from Evolution API response
    let extractedMediaUrl: string | null = null;
    
    if (body.messageType === 'audio' && evolutionData.message?.audioMessage?.url) {
      extractedMediaUrl = evolutionData.message.audioMessage.url;
    } else if (body.messageType === 'image' && evolutionData.message?.imageMessage?.url) {
      extractedMediaUrl = evolutionData.message.imageMessage.url;
    } else if (body.messageType === 'video' && evolutionData.message?.videoMessage?.url) {
      extractedMediaUrl = evolutionData.message.videoMessage.url;
    } else if (body.messageType === 'document' && evolutionData.message?.documentMessage?.url) {
      extractedMediaUrl = evolutionData.message.documentMessage.url;
    }

    // Save message to database
    const messageContent = body.messageType === 'text' 
      ? (body.content || '') 
      : (body.content || `Sent ${body.messageType}`);

    // UPSERT em vez de INSERT: a Evolution dispara um webhook (messages.upsert)
    // com o MESMO message_id da mensagem que acabamos de enviar. Se o webhook
    // gravar a linha primeiro, um INSERT aqui violaria UNIQUE(conversation_id,
    // message_id) e a mensagem apareceria como "falhou" mesmo já tendo sido
    // entregue. Com onConflict apenas atualizamos a linha existente.
    const { data: savedMessage, error: saveError } = await supabase
      .from('whatsapp_messages')
      .upsert({
        conversation_id: body.conversationId,
        message_id: messageId,
        remote_jid: usedCandidate,
        content: messageContent,
        message_type: body.messageType,
        // Preferimos a nossa cópia no Storage (renderizável via signed URL). O
        // extractedMediaUrl é o link cru do CDN do WhatsApp (.enc), que o
        // frontend trata como "mídia indisponível" — só serve de fallback
        // quando não temos URL própria (ex.: áudio gravado enviado em base64).
        media_url: body.mediaUrl || extractedMediaUrl || null,
        media_mimetype: body.mediaMimetype || null,
        // Não definimos status aqui para não sobrescrever delivered/read caso
        // o webhook chegue antes. Setamos abaixo via update condicional.
        is_from_me: true,
        timestamp: new Date().toISOString(),
        quoted_message_id: body.quotedMessageId || null,
        metadata: {
          fileName: body.fileName,
          send_candidate_used: usedCandidate,
          send_candidates_tried: destinationCandidates,
          // Key to read encrypted edits of this message made later on the phone.
          message_secret: findMessageSecret(evolutionData?.message) || undefined,
        },
      }, {
        onConflict: 'conversation_id,message_id',
      })
      .select()
      .single();

    if (saveError) {
      console.error('[send-whatsapp-message] Error saving message:', saveError);
      return new Response(
        JSON.stringify({ success: false, error: `Failed to save message: ${saveError.message}` }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Avança status para 'sent' somente se ainda estiver null/pending/sending.
    // Evita retroceder delivered/read caso o webhook de status chegue antes.
    await supabase
      .from('whatsapp_messages')
      .update({ status: 'sent' })
      .eq('conversation_id', body.conversationId)
      .eq('message_id', messageId)
      .or('status.is.null,status.in.(pending,sending)');

    // Update conversation metadata
    await supabase
      .from('whatsapp_conversations')
      .update({
        last_message_at: new Date().toISOString(),
        last_message_preview: messageContent.substring(0, 100),
        updated_at: new Date().toISOString(),
      })
      .eq('id', body.conversationId);

    // Reabre só quando o agente escreve numa conversa que já estava encerrada.
    // Se ela foi encerrada durante o envio (mensagem final + Encerrar), fica encerrada.
    {
      const { data: convStatus } = await supabase
        .from('whatsapp_conversations')
        .select('status')
        .eq('id', body.conversationId)
        .maybeSingle();
      if (shouldReopenAfterAgentSend((conversation as any)?.status, convStatus?.status)) {
        const { error: reopenError } = await supabase
          .from('whatsapp_conversations')
          .update({ status: 'active', updated_at: new Date().toISOString() })
          .eq('id', body.conversationId);
        if (reopenError) {
          console.error('[send-whatsapp-message] Error reopening closed conversation:', reopenError);
        } else {
          console.log(`[send-whatsapp-message] Conversation REOPENED by agent send: ${body.conversationId}`);
        }
      }
    }

    console.log('[send-whatsapp-message] Message sent and saved:', savedMessage.id);

    return new Response(
      JSON.stringify({ success: true, message: savedMessage }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );

  } catch (error) {
    console.error('[send-whatsapp-message] Unexpected error:', error);
    const message = error instanceof Error ? error.message : 'Internal server error';
    return new Response(
      JSON.stringify({ success: false, error: message }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});

async function fetchMediaAsBase64(url: string, supabase: any): Promise<string> {
  let bytes: Uint8Array | null = null;

  // Se for uma URL do Supabase Storage, baixa autenticado (bucket pode ser privado)
  const storageMatch = url.match(/\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/]+)\/(.+?)(\?|$)/);
  if (storageMatch) {
    const bucket = storageMatch[1];
    const path = decodeURIComponent(storageMatch[2]);
    const { data, error } = await supabase.storage.from(bucket).download(path);
    if (error || !data) {
      throw new Error(`Storage download failed: ${error?.message || 'no data'}`);
    }
    bytes = new Uint8Array(await data.arrayBuffer());
  } else {
    const res = await fetchWithTimeout(url, { timeout: 30000 });
    if (!res.ok) {
      throw new Error(`Failed to fetch media: ${res.status}`);
    }
    bytes = new Uint8Array(await res.arrayBuffer());
  }

  // Converte em chunks para não estourar o stack do String.fromCharCode
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function normalizeRoutableJid(value: string): string {
  return value
    .trim()
    // ACKs from Baileys can include a device suffix (ex: 123:23@lid).
    // Evolution send endpoints route more reliably with the bare JID.
    .replace(/:\d+(?=@(?:lid|s\.whatsapp\.net)$)/i, '');
}

function getDestinationNumber(phoneNumber: string): string {
  const normalized = normalizeRoutableJid(phoneNumber);
  // If the value is already a WhatsApp JID, keep it. Evolution can route with
  // JIDs, and preserving them avoids stale Brazilian 9th-digit rewrites.
  if (/@(s\.whatsapp\.net|g\.us|lid)$/i.test(normalized)) {
    return normalized;
  }
  // Otherwise, use only digits
  return normalized.replace(/\D/g, '');
}

function isRoutableWhatsAppJid(value: unknown): value is string {
  return typeof value === 'string' && /@(s\.whatsapp\.net|g\.us|lid)$/i.test(value);
}

function isLidJid(value: unknown): value is string {
  return typeof value === 'string' && /@lid$/i.test(value);
}

function isReliableDeliveryStatus(value: unknown): boolean {
  return value === 'delivered' || value === 'read';
}

function hasUsableDigits(value: unknown): value is string {
  return typeof value === 'string' && value.replace(/\D/g, '').length >= 10;
}

async function resolveDestinationCandidates(
  supabase: any,
  conversationId: string,
  contactPhoneNumber: string,
  contactMetadata: Record<string, any>,
  conversationMetadata: Record<string, any> = {}
): Promise<string[]> {
  const highPriorityCandidates: string[] = [];
  const candidates: string[] = [];

  const addCandidate = (value: unknown, highPriority = false) => {
    if (typeof value !== 'string') return;
    const trimmed = normalizeRoutableJid(value);
    const target = highPriority ? highPriorityCandidates : candidates;
    if (trimmed && !target.includes(trimmed)) target.push(trimmed);
  };

  // Explicitly persisted routing hints win. These are populated from delivery
  // ACKs and manual recovery for LID conversations, where the saved phone and
  // the actual WhatsApp route can diverge.
  addCandidate(conversationMetadata.preferred_send_jid, true);
  addCandidate(contactMetadata.preferred_send_jid, true);
  // LID hint from ACKs is only a fallback (added at the end).

  try {
    const { data: recentMessages, error } = await supabase
      .from('whatsapp_messages')
      .select('remote_jid, is_from_me, status, metadata, timestamp, created_at')
      .eq('conversation_id', conversationId)
      .order('timestamp', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(25);

    if (error) {
      console.warn('[send-whatsapp-message] Failed to inspect recent remote_jids:', error.message);
    }

    const messages = recentMessages || [];

    // Most reliable signal: the destination we actually SENT to (remote_jid)
    // on an outbound message that was delivered/read. Prefer the real phone
    // JID (@s.whatsapp.net) — sending to an @lid that only showed up in an ACK
    // can be accepted by the server but never reach the phone (stuck at 1 check).
    const successfulRemotePhone = messages.find(
      (m: any) =>
        m.is_from_me &&
        isReliableDeliveryStatus(m.status) &&
        typeof m.remote_jid === 'string' &&
        m.remote_jid.endsWith('@s.whatsapp.net')
    );
    addCandidate(successfulRemotePhone?.remote_jid, true);

    const successfulRemoteLid = messages.find(
      (m: any) =>
        m.is_from_me &&
        isReliableDeliveryStatus(m.status) &&
        isLidJid(m.remote_jid)
    );
    addCandidate(successfulRemoteLid?.remote_jid, true);

    // ACK-only JIDs are fallbacks, not first choice.
    const successfulAckRoutable = messages.find(
      (m: any) =>
        m.is_from_me &&
        isReliableDeliveryStatus(m.status) &&
        isRoutableWhatsAppJid(m.metadata?.ack_remote_jid) &&
        !isLidJid(m.metadata?.ack_remote_jid)
    );
    addCandidate(successfulAckRoutable?.metadata?.ack_remote_jid);

    const successfulAckLid = messages.find(
      (m: any) =>
        m.is_from_me &&
        isReliableDeliveryStatus(m.status) &&
        isLidJid(m.metadata?.ack_remote_jid)
    );
    addCandidate(successfulAckLid?.metadata?.ack_remote_jid);

    addCandidate(conversationMetadata.resolved_phone_jid);
    addCandidate(conversationMetadata.last_remote_jid);
    addCandidate(contactMetadata.resolved_phone_jid);
    addCandidate(contactMetadata.last_remote_jid);
    addCandidate(contactMetadata.raw_remote_jid);

    const lastRoutable = messages.find((m: any) => isRoutableWhatsAppJid(m.remote_jid));
    addCandidate(lastRoutable?.remote_jid);

    const lastInboundRoutable = messages.find((m: any) => !m.is_from_me && isRoutableWhatsAppJid(m.remote_jid));
    addCandidate(lastInboundRoutable?.remote_jid);

    const lastWithDigits = messages.find((m: any) => hasUsableDigits(m.remote_jid));
    addCandidate(lastWithDigits?.remote_jid);
  } catch (error) {
    console.warn('[send-whatsapp-message] Destination JID lookup failed:', error);
  }

  addCandidate(contactMetadata.remote_jid);
  addCandidate(contactPhoneNumber);
  addCandidate(contactMetadata.lid);

  const orderedCandidates = [...highPriorityCandidates, ...candidates];

  // Deduplicated ordered list of send-ready destinations. We prefer routable
  // JIDs first, then digit fallbacks. The caller may try more than one if the
  // first is rejected by Evolution/WhatsApp routing.
  const seen = new Set<string>();
  const finalList: string[] = [];
  const pushDest = (raw: string) => {
    const d = getDestinationNumber(raw);
    if (d && !seen.has(d)) {
      seen.add(d);
      finalList.push(d);
    }
  };
  for (const c of orderedCandidates) if (isRoutableWhatsAppJid(c)) pushDest(c);
  for (const c of orderedCandidates) if (!isRoutableWhatsAppJid(c) && hasUsableDigits(c)) pushDest(c);
  if (finalList.length === 0) pushDest(contactPhoneNumber);
  return finalList;
}

function buildEvolutionRequest(
  apiUrl: string,
  instanceName: string,
  number: string,
  body: SendMessageRequest
): { endpoint: string; requestBody: any } {
  // Remove trailing slash
  let baseUrl = apiUrl.endsWith('/') ? apiUrl.slice(0, -1) : apiUrl;
  
  // Remove /manager suffix if present (message endpoints are at root level)
  baseUrl = baseUrl.replace(/\/manager$/, '');

  switch (body.messageType) {
    case 'text': {
      const requestBody: any = {
        number,
        text: body.content,
      };

      if (body.quotedMessageId) {
        requestBody.quoted = {
          key: {
            id: body.quotedMessageId,
          },
        };
      }

      return {
        endpoint: `${baseUrl}/message/sendText/${instanceName}`,
        requestBody,
      };
    }

    case 'audio': {
      // Evolution API expects either a plain base64 string or a public URL
      let audioData: string | undefined;

      if (body.mediaBase64) {
        // Strip possible data URI prefix and keep only the base64 payload
        const base64 = body.mediaBase64.startsWith('data:')
          ? body.mediaBase64.split(',')[1] || ''
          : body.mediaBase64;

        audioData = base64;
      } else if (body.mediaUrl) {
        audioData = body.mediaUrl;
      }

      if (!audioData) {
        throw new Error('Missing audio data');
      }

      console.log('[send-whatsapp-message] Audio payload prepared:', {
        type: body.mediaBase64 ? 'base64' : 'url',
        length: audioData.length,
      });
      
      return {
        endpoint: `${baseUrl}/message/sendWhatsAppAudio/${instanceName}`,
        requestBody: {
          number,
          audio: audioData,
        },
      };
    }

    case 'image':
    case 'video':
    case 'document': {
      const requestBody: any = {
        number,
        mediatype: body.messageType,
        media: body.mediaBase64 || body.mediaUrl,
      };

      if (body.content) {
        requestBody.caption = body.content;
      }

      if (body.messageType === 'document' && body.fileName) {
        requestBody.fileName = body.fileName;
      }

      return {
        endpoint: `${baseUrl}/message/sendMedia/${instanceName}`,
        requestBody,
      };
    }

    default:
      throw new Error(`Unsupported message type: ${body.messageType}`);
  }
}
