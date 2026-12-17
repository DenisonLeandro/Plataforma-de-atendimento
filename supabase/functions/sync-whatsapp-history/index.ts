import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
import { shouldPromoteOnHistorySync } from '../_shared/conversation-reopen.ts';
import {
  normalizePhoneNumber,
  resolvePhoneJid,
  extractRealPhoneFromKey,
  isLid,
  getMessageType,
  getMessageContent,
  isEditedMessage,
  getMediaSubMessage,
} from '../_shared/evolution-helpers.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const PAGE_SIZE = 100;
const UPSERT_BATCH = 50;
const MAX_DIAGNOSTICS = 10;
const CONTACTS_PER_INVOCATION = 75;
const CHATS_PER_INVOCATION = 10;
const MAX_INVOCATION_MS = 25_000;
const EVOLUTION_FETCH_TIMEOUT_MS = 20_000;
const STALE_JOB_MS = 5 * 60 * 1000;
const SELF_CONTINUE_DELAY_MS = 100;
// Recent-history window. We want open conversations to show meaningful
// context immediately, but we don't want to drown the sync in years of
// archived chatter. Stop paginating a chat once we hit messages older than
// this window or once we've imported MAX_MESSAGES_PER_CHAT recent messages.
const RECENT_WINDOW_SEC = 30 * 24 * 60 * 60;
const MAX_MESSAGES_PER_CHAT = 200;

interface SyncCursor {
  chats_done?: boolean;
  contacts_done?: boolean;
  contact_index?: number;
  chat_index?: number;
  message_page?: number;
  message_offset?: number;
  message_body_format?: 'A' | 'B';
}

interface SyncRequest {
  instance_id: string;
  job_id?: string;
  internal?: boolean;
}

interface Diagnostic {
  step: string;
  url: string;
  status: number;
  content_type: string;
  raw_sample: string;
  parsed_count: number;
}

function pushDiagnostic(arr: Diagnostic[], d: Diagnostic) {
  if (arr.length < MAX_DIAGNOSTICS) {
    arr.push(d);
  } else {
    // keep the first MAX_DIAGNOSTICS - 1 (anchors) and overwrite last slot
    arr[MAX_DIAGNOSTICS - 1] = d;
  }
}

function extractList(payload: any): any[] {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload.records)) return payload.records;
  if (Array.isArray(payload.data)) return payload.data;
  if (payload.messages && Array.isArray(payload.messages.records)) return payload.messages.records;
  if (Array.isArray(payload.contacts)) return payload.contacts;
  if (Array.isArray(payload.chats)) return payload.chats;
  if (Array.isArray(payload.items)) return payload.items;
  return [];
}

function parsePositiveInt(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function getTotalPages(payload: any, recordsLength: number): number {
  const pages = payload?.messages?.pages ?? payload?.pages;
  const total = payload?.messages?.total ?? payload?.total;
  if (pages) return parsePositiveInt(pages, 1);
  if (total) return Math.max(1, Math.ceil(parsePositiveInt(total, recordsLength) / PAGE_SIZE));
  return recordsLength < PAGE_SIZE ? 1 : Number.MAX_SAFE_INTEGER;
}

function scheduleNextChunk(_instanceId: string, _cursor: SyncCursor) {
  // Chunk paused for client continuation; no-op.
}

async function fetchWithDiagnostics(
  step: string,
  url: string,
  init: RequestInit,
): Promise<{ status: number; contentType: string; rawSample: string; parsed: any; raw: string }> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), EVOLUTION_FETCH_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: controller.signal });
  } catch (e) {
    console.error('[sync] fetch threw', step, (e as Error).message);
    return { status: 0, contentType: '', rawSample: `THROW: ${(e as Error).message}`, parsed: null, raw: '' };
  } finally {
    clearTimeout(timeoutId);
  }
  const contentType = res.headers.get('content-type') || '';
  const raw = await res.text().catch(() => '');
  const rawSample = raw.slice(0, 800);
  let parsed: any = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, contentType, rawSample, parsed, raw };
}

interface PendingMessage {
  conversation_id: string;
  remote_jid: string;
  message_id: string;
  content: string;
  message_type: string;
  media_url: string | null;
  media_mimetype: string | null;
  is_from_me: boolean;
  status: string;
  quoted_message_id: string | null;
  timestamp: string;
  edited_at: string | null;
}

function trimApiUrl(apiUrl: string): string {
  let base = apiUrl.endsWith('/') ? apiUrl.slice(0, -1) : apiUrl;
  base = base.replace(/\/manager$/, '');
  return base;
}

function buildBrazilianVariants(phone: string): string[] {
  const variants = [phone];
  if (phone.startsWith('55') && phone.length === 13) {
    variants.push(phone.slice(0, 4) + phone.slice(5));
  }
  if (phone.startsWith('55') && phone.length === 12) {
    variants.push(phone.slice(0, 4) + '9' + phone.slice(4));
  }
  return variants;
}

async function findOrCreateContactLite(
  supabase: any,
  instanceId: string,
  phone: string,
  name: string,
  isGroup: boolean,
  isFromMe: boolean,
  profilePictureUrl?: string | null,
  lid: string | null = null,
): Promise<string | null> {
  const variants = buildBrazilianVariants(phone);

  // Para contatos de LID, buscar primeiro por metadata.lid (reencontra após edição manual).
  //
  // As duas buscas usam .order().limit(1) pelo mesmo motivo do evolution-webhook:
  // sem isso, `.maybeSingle()` devolve nulo quando mais de um contato casa -- o
  // caso comum e o telefone existir nas versoes com e sem o nono digito, que a
  // propria `variants` procura de proposito. O nulo caia no ramo de criacao e
  // gerava um terceiro cadastro da mesma pessoa. Como contatos distintos
  // resultam em conversas distintas, esta era uma porta pela qual a duplicacao
  // voltava mesmo depois da restricao unica em (instance_id, contact_id).
  // Na duvida, sempre o cadastro mais antigo.
  let existing: any = null;
  if (lid) {
    const { data: byLid } = await supabase
      .from('whatsapp_contacts')
      .select('id, name, phone_number, profile_picture_url, metadata')
      .eq('instance_id', instanceId)
      .filter('metadata->>lid', 'eq', lid)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    existing = byLid ?? null;
  }
  if (!existing) {
    const { data: byPhone } = await supabase
      .from('whatsapp_contacts')
      .select('id, name, phone_number, profile_picture_url, metadata')
      .eq('instance_id', instanceId)
      .in('phone_number', variants)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    existing = byPhone ?? null;
  }

  if (existing) {
    const metadata = existing.metadata || {};
    const manualEdit = metadata.manual_edit === true;
    const updates: Record<string, any> = {};
    if (lid && metadata.lid !== lid) updates.metadata = { ...metadata, lid };
    if (!manualEdit && existing.phone_number !== phone) updates.phone_number = phone;
    const shouldUpdateName =
      !manualEdit && !isFromMe && name && name !== phone && existing.name === existing.phone_number;
    if (shouldUpdateName) updates.name = name;
    if (profilePictureUrl && !existing.profile_picture_url) {
      updates.profile_picture_url = profilePictureUrl;
    }
    if (Object.keys(updates).length > 0) {
      updates.updated_at = new Date().toISOString();
      await supabase.from('whatsapp_contacts').update(updates).eq('id', existing.id);
    }
    return existing.id;
  }

  const contactName = isFromMe ? phone : name || phone;
  const { data: created, error } = await supabase
    .from('whatsapp_contacts')
    .insert({
      instance_id: instanceId,
      phone_number: phone,
      name: contactName,
      is_group: isGroup,
      profile_picture_url: profilePictureUrl || null,
      metadata: lid ? { lid } : {},
    })
    .select('id')
    .single();

  if (error) {
    // 23505 = a restricao UNIQUE(instance_id, phone_number) barrou porque o
    // webhook criou este contato entre a busca e a insercao -- comum, ja que a
    // sincronizacao roda enquanto mensagens continuam chegando. Reaproveita o
    // contato existente em vez de descartar o chat inteiro.
    if ((error as { code?: string }).code === '23505') {
      const { data: raced } = await supabase
        .from('whatsapp_contacts')
        .select('id')
        .eq('instance_id', instanceId)
        .in('phone_number', variants)
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle();
      if (raced?.id) return raced.id;
    }
    console.error('[sync-whatsapp-history] Error creating contact:', error);
    return null;
  }
  return created.id;
}

async function findOrCreateConversationLite(
  supabase: any,
  instanceId: string,
  contactId: string,
): Promise<string | null> {
  // .order().limit(1): sem isso o maybeSingle devolve nulo quando ha mais de
  // uma conversa para o contato e a sincronizacao criaria outra.
  const { data: existing } = await supabase
    .from('whatsapp_conversations')
    .select('id')
    .eq('instance_id', instanceId)
    .eq('contact_id', contactId)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (existing) return existing.id;

  const { data: created, error } = await supabase
    .from('whatsapp_conversations')
    .insert({
      instance_id: instanceId,
      contact_id: contactId,
      status: 'closed',
    })
    .select('id')
    .single();

  if (error) {
    // 23505: a restricao unica barrou porque o webhook criou a conversa entre
    // a busca e a insercao. Reaproveita em vez de falhar o lote inteiro.
    if ((error as { code?: string }).code === '23505') {
      const { data: raced } = await supabase
        .from('whatsapp_conversations')
        .select('id')
        .eq('instance_id', instanceId)
        .eq('contact_id', contactId)
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle();
      if (raced?.id) return raced.id;
    }
    console.error('[sync-whatsapp-history] Error creating conversation:', error);
    return null;
  }
  console.log(`[sync-whatsapp-history] Conversation created as CLOSED: ${created.id}`);
  return created.id;
}

async function rememberLid(supabase: any, contactId: string, lid: string | null) {
  if (!lid) return;
  const { data } = await supabase.from('whatsapp_contacts').select('metadata').eq('id', contactId).maybeSingle();
  const metadata = data?.metadata || {};
  if (metadata.lid === lid) return;
  await supabase.from('whatsapp_contacts')
    .update({ metadata: { ...metadata, lid }, updated_at: new Date().toISOString() })
    .eq('id', contactId);
}

// Para um chat que só tem @lid: lê as mensagens mais recentes na Evolution e
// (1) procura o número real nos campos alternativos da chave; (2) procura no
// banco uma conversa desta instância que já tenha alguma dessas mensagens.
async function resolveLidChat(
  supabase: any,
  instanceId: string,
  url: string,
  headers: Record<string, string>,
  remoteJid: string,
): Promise<{ phone: string | null; conversationId: string | null; contactId: string | null }> {
  const out = { phone: null as string | null, conversationId: null as string | null, contactId: null as string | null };
  try {
    const d = await fetchWithDiagnostics(`lidPreflight:${remoteJid}`, url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ where: { key: { remoteJid } }, limit: 30, offset: 0, page: 1 }),
    });
    if (d.status < 200 || d.status >= 300) return out;
    const records: any[] = extractList(d.parsed).slice(0, 30);
    for (const rec of records) {
      const real = extractRealPhoneFromKey(rec?.key, rec);
      if (real) {
        const { phone } = normalizePhoneNumber(real);
        if (phone) { out.phone = phone; break; }
      }
    }
    const ids = records.map((r) => r?.key?.id).filter((x: any) => typeof x === 'string');
    if (ids.length > 0) {
      const { data: rows } = await supabase
        .from('whatsapp_messages')
        .select('conversation_id, whatsapp_conversations!inner(id, instance_id, contact_id, created_at)')
        .in('message_id', ids)
        .eq('whatsapp_conversations.instance_id', instanceId)
        .limit(50);
      // Prefere a conversa mais antiga (a "original").
      const convs = ((rows ?? []) as any[])
        .map((r) => r.whatsapp_conversations)
        .filter(Boolean)
        .sort((a: any, b: any) => String(a.created_at).localeCompare(String(b.created_at)));
      if (convs[0]) {
        out.conversationId = convs[0].id;
        out.contactId = convs[0].contact_id;
      }
    }
  } catch (e) {
    console.warn('[sync-whatsapp-history] lid preflight failed', remoteJid, (e as Error).message);
  }
  return out;
}

async function flushBatch(supabase: any, batch: PendingMessage[]): Promise<number> {
  if (batch.length === 0) return 0;
  // Nunca grava de novo uma mensagem que já está em outra conversa (ex.: a
  // mesma pessoa vista pelo @lid e pelo número real).
  const ids = batch.map((m) => m.message_id);
  const { data: existing } = await supabase
    .from('whatsapp_messages')
    .select('message_id, conversation_id')
    .in('message_id', ids);
  const elsewhere = new Set(
    ((existing ?? []) as any[])
      .filter((r) => !batch.some((m) => m.message_id === r.message_id && m.conversation_id === r.conversation_id))
      .map((r) => r.message_id),
  );
  const toWrite = batch.filter((m) => !elsewhere.has(m.message_id));
  if (toWrite.length === 0) return 0;
  const { error, count } = await supabase
    .from('whatsapp_messages')
    .upsert(toWrite, { onConflict: 'conversation_id,message_id', count: 'exact' });
  if (error) {
    console.error('[sync-whatsapp-history] Upsert error:', error);
    return 0;
  }
  return count ?? toWrite.length;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  let body: SyncRequest;
  try {
    body = (await req.json()) as SyncRequest;
  } catch {
    return new Response(
      JSON.stringify({ success: false, error: 'Invalid JSON body' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );
  }

  if (!body?.instance_id) {
    return new Response(
      JSON.stringify({ success: false, error: 'instance_id is required' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );
  }

  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const supabase = createClient(supabaseUrl, serviceRoleKey);
  const authHeader = req.headers.get('Authorization') || '';
  const isInternal = body.internal === true && authHeader === `Bearer ${serviceRoleKey}`;

  // Identify caller (used to stamp started_by and authorize manual starts).
  let startedBy: string | null = null;
  if (authHeader.startsWith('Bearer ') && !isInternal) {
    const token = authHeader.slice('Bearer '.length);
    try {
      const claims = await supabase.auth.getClaims(token);
      startedBy = claims.data?.claims?.sub ?? null;
    } catch {
      startedBy = null;
    }
  }

  if (isInternal && body.job_id) {
    // @ts-ignore EdgeRuntime is provided by Supabase Edge Runtime
    EdgeRuntime.waitUntil(processSyncChunk(supabase, body.instance_id, body.job_id));
    return new Response(
      JSON.stringify({ success: true, job_id: body.job_id, status: 'running', continued: true }),
      { status: 202, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );
  }

  if (!startedBy) {
    return new Response(
      JSON.stringify({ success: false, error: 'Usuário não autenticado' }),
      { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );
  }

  const { data: canSee, error: canSeeErr } = await supabase.rpc('can_user_see_instance', {
    _user_id: startedBy,
    _instance_id: body.instance_id,
  });
  if (canSeeErr || canSee !== true) {
    return new Response(
      JSON.stringify({ success: false, error: 'Sem permissão para sincronizar esta instância' }),
      { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );
  }

  // Reuse fresh jobs, but allow a stale job to be resumed. This prevents the
  // UI from staying forever at "running" after an Edge Runtime shutdown.
  const { data: existing } = await supabase
    .from('whatsapp_sync_jobs')
    .select('id, status, chats_synced, messages_synced, contacts_synced, updated_at')
    .eq('instance_id', body.instance_id)
    .eq('status', 'running')
    .order('started_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (existing) {
    const updatedAtMs = existing.updated_at ? new Date(existing.updated_at).getTime() : 0;
    const isStale = !updatedAtMs || Date.now() - updatedAtMs > STALE_JOB_MS;
    if (!isStale) {
      return new Response(
        JSON.stringify({ success: true, job_id: existing.id, status: 'running', reused: true, ...existing }),
        { status: 202, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    await supabase.from('whatsapp_sync_jobs').update({
      error_message: null,
      updated_at: new Date().toISOString(),
      finished_at: null,
    }).eq('id', existing.id);

    // @ts-ignore EdgeRuntime is provided by Supabase Edge Runtime
    EdgeRuntime.waitUntil(processSyncChunk(supabase, body.instance_id, existing.id));
    return new Response(
      JSON.stringify({ success: true, job_id: existing.id, status: 'running', restarted: true, ...existing }),
      { status: 202, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );
  }

  const { data: job, error: jobErr } = await supabase
    .from('whatsapp_sync_jobs')
    .insert({
      instance_id: body.instance_id,
      status: 'running',
      started_by: startedBy,
      cursor: {},
    })
    .select('id')
    .single();

  if (jobErr || !job) {
    return new Response(
      JSON.stringify({ success: false, error: jobErr?.message || 'failed to create job' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );
  }

  // Process one short chunk now; continuation is scheduled by processSyncChunk.
  // @ts-ignore EdgeRuntime is provided by Supabase Edge Runtime
  EdgeRuntime.waitUntil(processSyncChunk(supabase, body.instance_id, job.id));

  return new Response(
    JSON.stringify({ success: true, job_id: job.id, status: 'running' }),
    { status: 202, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
  );
});

async function scheduleContinuation(instanceId: string, jobId: string) {
  await new Promise((resolve) => setTimeout(resolve, SELF_CONTINUE_DELAY_MS));
  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const res = await fetch(`${supabaseUrl}/functions/v1/sync-whatsapp-history`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
    },
    body: JSON.stringify({ instance_id: instanceId, job_id: jobId, internal: true }),
  });
  if (!res.ok) {
    console.error('[sync-whatsapp-history] self-continuation failed:', res.status, await res.text().catch(() => ''));
  }
}

async function processSyncChunk(supabase: any, instanceId: string, jobId: string) {
  try {
    const { data: job, error: jobErr } = await supabase
      .from('whatsapp_sync_jobs')
      .select('id, status, cursor, chats_synced, messages_synced, contacts_synced')
      .eq('id', jobId)
      .eq('instance_id', instanceId)
      .maybeSingle();

    if (jobErr || !job || job.status !== 'running') return;

    const result = await runSync(supabase, instanceId, (job.cursor || {}) as SyncCursor);
    const totals = {
      chats_synced: (job.chats_synced || 0) + (result?.chats_synced || 0),
      messages_synced: (job.messages_synced || 0) + (result?.messages_synced || 0),
      contacts_synced: (job.contacts_synced || 0) + (result?.contacts_synced || 0),
    };

    if (!result?.success) {
      await supabase.from('whatsapp_sync_jobs').update({
        status: 'failed',
        error_message: result?.error || 'sync chunk failed',
        finished_at: new Date().toISOString(),
        ...totals,
      }).eq('id', jobId);
      return;
    }

    if (result.continued && result.next_cursor) {
      await supabase.from('whatsapp_sync_jobs').update({
        cursor: result.next_cursor,
        error_message: null,
        ...totals,
      }).eq('id', jobId);
      // @ts-ignore EdgeRuntime is provided by Supabase Edge Runtime
      EdgeRuntime.waitUntil(scheduleContinuation(instanceId, jobId));
      return;
    }

    await supabase.from('whatsapp_sync_jobs').update({
      status: 'completed',
      finished_at: new Date().toISOString(),
      cursor: {},
      error_message: null,
      ...totals,
    }).eq('id', jobId);
  } catch (e) {
    await supabase.from('whatsapp_sync_jobs').update({
      status: 'failed',
      error_message: (e as Error).message,
      finished_at: new Date().toISOString(),
    }).eq('id', jobId);
  }
}

async function runSync(supabase: any, instanceId: string, cursor: SyncCursor = {}): Promise<any> {
  const diagnostics: Diagnostic[] = [];
  const errors: { chat?: string; error: string }[] = [];
  let chats_synced = 0;
  let messages_synced = 0;
  let contacts_synced = 0;
  const startedAt = Date.now();

  try {
    const { data: instance, error: instanceErr } = await supabase
      .from('whatsapp_instances')
      .select('id, instance_name, provider_type, instance_id_external')
      .eq('id', instanceId)
      .single();

    if (instanceErr || !instance) {
      console.error('[sync-whatsapp-history] Instance not found:', instanceErr);
      return { success: false, error: 'Instance not found', diagnostics, errors, chats_synced, messages_synced, contacts_synced };
    }

    const { data: secrets, error: secretsErr } = await supabase
      .from('whatsapp_instance_secrets')
      .select('api_url, api_key')
      .eq('instance_id', instance.id)
      .single();

    if (secretsErr || !secrets) {
      console.error('[sync-whatsapp-history] Secrets not found:', secretsErr);
      return { success: false, error: 'Secrets not found', diagnostics, errors, chats_synced, messages_synced, contacts_synced };
    }

    const apiUrl = trimApiUrl(secrets.api_url);
    const apiKey = secrets.api_key;
    const providerType = instance.provider_type || 'self_hosted';
    const instanceIdentifier =
      providerType === 'cloud' && instance.instance_id_external
        ? instance.instance_id_external
        : instance.instance_name;

    const headers = {
      'Content-Type': 'application/json',
      apikey: apiKey,
    };

    // ---- 1. Sync contacts (best-effort, chunked) ----
    // Contacts are now imported AFTER chats/messages. Importing thousands of
    // contacts first made the user wait forever before any conversation showed.
    if (cursor.chats_done && !cursor.contacts_done) {
      const url = `${apiUrl}/chat/findContacts/${instanceIdentifier}`;
      const d = await fetchWithDiagnostics('findContacts', url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ where: {} }),
      });
      const list = extractList(d.parsed);
      const startIndex = cursor.contact_index || 0;
      const contactsSlice = list.slice(startIndex, startIndex + CONTACTS_PER_INVOCATION);
      pushDiagnostic(diagnostics, {
        step: 'findContacts',
        url,
        status: d.status,
        content_type: d.contentType,
        raw_sample: d.rawSample,
        parsed_count: contactsSlice.length,
      });
      if (d.status >= 200 && d.status < 300) {
        for (let i = 0; i < contactsSlice.length; i++) {
          const c = contactsSlice[i];
          const remoteJid: string | undefined = c.remoteJid || c.id || c.jid;
          if (!remoteJid) continue;
          // Prefer a real phone JID when the primary id is a `@lid` (non-saved contact).
          const phoneJid = resolvePhoneJid(
            { remoteJid, senderPn: c.senderPn, remoteJidAlt: c.remoteJidAlt, participant: c.jid },
            c,
          );
          const { phone, isGroup: parsedGroup } = normalizePhoneNumber(phoneJid);
          if (!phone) continue;
          const isGroup = parsedGroup || remoteJid.endsWith('@g.us');
          const lidValue = isLid(remoteJid, c.addressingMode) ? normalizePhoneNumber(remoteJid).phone : null;
          const name = c.pushName || c.name || c.notify || c.verifiedName || phone;
          const pic = c.profilePicUrl || c.profilePictureUrl || null;
          const id = await findOrCreateContactLite(
            supabase,
            instance.id,
            phone,
            name,
            isGroup,
            false,
            pic,
            lidValue,
          );
          if (id) contacts_synced++;

          if (Date.now() - startedAt > MAX_INVOCATION_MS) {
            const next_cursor = {
              ...cursor,
              chats_done: true,
              contact_index: startIndex + i + 1,
              contacts_done: false,
            };
            scheduleNextChunk(instanceId, next_cursor);
            return { success: true, continued: true, next_cursor, chats_synced, messages_synced, contacts_synced, diagnostics, errors };
          }
        }

        if (startIndex + CONTACTS_PER_INVOCATION < list.length) {
          const next_cursor = {
            ...cursor,
            chats_done: true,
            contact_index: startIndex + CONTACTS_PER_INVOCATION,
            contacts_done: false,
          };
          scheduleNextChunk(instanceId, next_cursor);
          return { success: true, continued: true, next_cursor, chats_synced, messages_synced, contacts_synced, diagnostics, errors };
        }

        cursor = { ...cursor, chats_done: true, contacts_done: true, contact_index: list.length, chat_index: cursor.chat_index || 0 };
      } else {
        errors.push({ error: `findContacts ${d.status}: ${d.rawSample.slice(0, 200)}` });
        cursor = { ...cursor, chats_done: true, contacts_done: true, chat_index: cursor.chat_index || 0 };
      }

      if (cursor.chats_done && cursor.contacts_done) {
        return { success: true, chats_synced, messages_synced, contacts_synced, diagnostics, errors };
      }
    }

    // ---- 2. List chats ----
    let chats: any[] = [];
    {
      const url = `${apiUrl}/chat/findChats/${instanceIdentifier}`;
      const d = await fetchWithDiagnostics('findChats', url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ where: {} }),
      });
      chats = extractList(d.parsed);
      // Sort by latest activity DESC so recent open conversations get their
      // history imported first — even if the sync runs out of time later.
      const chatTs = (c: any): number => {
        const v = c?.updatedAt ?? c?.lastMessageTimestamp ?? c?.conversationTimestamp
          ?? c?.lastMessage?.messageTimestamp ?? c?.t ?? 0;
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) {
          const parsed = Date.parse(String(v));
          return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
        }
        // Some providers return ms — normalize to seconds.
        return n > 1e12 ? Math.floor(n / 1000) : n;
      };
      chats.sort((a, b) => chatTs(b) - chatTs(a));
      pushDiagnostic(diagnostics, {
        step: 'findChats',
        url,
        status: d.status,
        content_type: d.contentType,
        raw_sample: d.rawSample,
        parsed_count: chats.length,
      });
      if (d.status < 200 || d.status >= 300) {
        errors.push({ error: `findChats ${d.status}: ${d.rawSample.slice(0, 200)}` });
        return { success: false, error: 'findChats failed', diagnostics, errors, chats_synced, messages_synced, contacts_synced };
      }
    }

    // ---- 3. Iterate chats and import messages ----
    let batch: PendingMessage[] = [];
    let msgDiagSamples = 0;

    const startChatIndex = cursor.chat_index || 0;
    const maxChatIndex = Math.min(chats.length, startChatIndex + CHATS_PER_INVOCATION);

    for (let chatIndex = startChatIndex; chatIndex < maxChatIndex; chatIndex++) {
      const chat = chats[chatIndex];
      const remoteJid: string | undefined = chat.remoteJid || chat.id || chat.jid;
      if (!remoteJid) continue;

      // Prefer a real phone JID when the chat id is a `@lid` (non-saved contact).
      const phoneJid = resolvePhoneJid(
        { remoteJid, senderPn: chat.senderPn, remoteJidAlt: chat.remoteJidAlt, participant: chat.jid },
        chat,
      );
      const { phone, isGroup: parsedGroup } = normalizePhoneNumber(phoneJid);
      if (!phone) continue;
      const isGroup = parsedGroup || remoteJid.endsWith('@g.us');
      const lidValue = isLid(remoteJid, chat.addressingMode) ? normalizePhoneNumber(remoteJid).phone : null;

      // Chat identificado só pelo @lid (sem número real no chat): antes de criar
      // um contato com o número interno, tenta descobrir o número real pelas
      // mensagens ou reaproveitar a conversa que já tem essas mensagens. Sem isso
      // a sincronização criava uma segunda conversa para a mesma pessoa.
      let resolvedPhone = phone;
      let reusedConversationId: string | null = null;
      let reusedContactId: string | null = null;
      if (lidValue && phone === lidValue && !isGroup) {
        const hit = await resolveLidChat(supabase, instance.id, `${apiUrl}/chat/findMessages/${instanceIdentifier}`, headers, remoteJid);
        if (hit.phone) resolvedPhone = hit.phone;
        if (hit.conversationId && hit.contactId) {
          reusedConversationId = hit.conversationId;
          reusedContactId = hit.contactId;
        }
      }

      const chatName = chat.pushName || chat.name || resolvedPhone;
      let contactId: string | null = reusedContactId;
      if (contactId) {
        await rememberLid(supabase, contactId, lidValue);
      } else {
        contactId = await findOrCreateContactLite(
          supabase,
          instance.id,
          resolvedPhone,
          chatName,
          isGroup,
          false,
          chat.profilePicUrl || null,
          lidValue,
        );
      }
      if (!contactId) {
        errors.push({ chat: remoteJid, error: 'contact create failed' });
        continue;
      }

      const conversationId = reusedConversationId
        ?? await findOrCreateConversationLite(supabase, instance.id, contactId);
      if (!conversationId) {
        errors.push({ chat: remoteJid, error: 'conversation create failed' });
        continue;
      }

      chats_synced++;

      // Paginate messages for this chat
      let offset = chatIndex === startChatIndex ? cursor.message_offset || 0 : 0;
      let page = chatIndex === startChatIndex ? cursor.message_page || 1 : 1;
      let totalPages = 1;
      let bodyFormat: 'A' | 'B' = chatIndex === startChatIndex ? cursor.message_body_format || 'A' : 'A';
      let triedB = bodyFormat === 'B';

      // Track latest message in this chat to mark the conversation as "open"
      // when the last activity is recent.
      let chatLatestTsSec = 0;
      let chatLatestPreview = '';
      let chatLatestFromMe = false;
      // Per-chat message counter used to cap recent-history import.
      let chatMessagesImported = 0;
      let chatHitOldMessage = false;

      while (true) {
        const url = `${apiUrl}/chat/findMessages/${instanceIdentifier}`;
        const bodyA = { where: { key: { remoteJid } }, limit: PAGE_SIZE, offset, page };
        const bodyB = { where: { remoteJid }, limit: PAGE_SIZE, page };
        const reqBody = bodyFormat === 'A' ? bodyA : bodyB;
        const d = await fetchWithDiagnostics(
          `findMessages:${remoteJid}:body${bodyFormat}`,
          url,
          { method: 'POST', headers, body: JSON.stringify(reqBody) },
        );

        if (d.status === 404) {
          break; // empty chat
        }
        if (d.status < 200 || d.status >= 300) {
          errors.push({
            chat: remoteJid,
            error: `findMessages ${d.status}: ${d.rawSample.slice(0, 200)}`,
          });
          break;
        }

        const payload = d.parsed;
        let records: any[] = extractList(payload);
        totalPages = getTotalPages(payload, records.length);

        // First-page fallback to body B
        if (records.length === 0 && page === 1 && bodyFormat === 'A' && !triedB) {
          triedB = true;
          bodyFormat = 'B';
          if (msgDiagSamples < 2) {
            pushDiagnostic(diagnostics, {
              step: `findMessages:${remoteJid}:bodyA`,
              url,
              status: d.status,
              content_type: d.contentType,
              raw_sample: d.rawSample,
              parsed_count: 0,
            });
            msgDiagSamples++;
          }
          continue;
        }

        if (msgDiagSamples < 2) {
          pushDiagnostic(diagnostics, {
            step: `findMessages:${remoteJid}:body${bodyFormat}`,
            url,
            status: d.status,
            content_type: d.contentType,
            raw_sample: d.rawSample,
            parsed_count: records.length,
          });
          msgDiagSamples++;
        }

        if (records.length === 0) break;

        for (const rec of records) {
          try {
            const key = rec.key;
            const message = rec.message;
            if (!key?.id || !message) continue;

            // Skip reactions and pure protocol/edit envelopes
            if (message.reactionMessage) continue;
            if (isEditedMessage(message) && !message.conversation && !message.extendedTextMessage) {
              continue;
            }

            const type = getMessageType(message);
            const content = getMessageContent(message, type);

            const ts = rec.messageTimestamp ?? rec.timestamp ?? Math.floor(Date.now() / 1000);
            const tsIso = new Date(Number(ts) * 1000).toISOString();
            const tsSec = Number(ts) || 0;
            if (tsSec > chatLatestTsSec) {
              chatLatestTsSec = tsSec;
              chatLatestFromMe = !!key.fromMe;
              // content might be empty for media; fall back to a short type label
              chatLatestPreview = (content && String(content).slice(0, 200)) ||
                (type !== 'text' ? `[${type}]` : '');
            }
            // Skip messages older than the recent window — keep the sync
            // focused on conversations the user actually wants to continue.
            if (tsSec > 0 && Date.now() / 1000 - tsSec > RECENT_WINDOW_SEC) {
              chatHitOldMessage = true;
              continue;
            }

            const mediaMessage = type !== 'text' ? getMediaSubMessage(message, type) : null;
            let mediaMimetype = mediaMessage?.mimetype || null;
            // Espelha a resolução de mimetype do webhook ao vivo (evolution-webhook:650-655):
            // áudio sem mimetype → OGG/Opus; demais → `${type}/*`.
            if (mediaMessage && (!mediaMimetype || mediaMimetype === `${type}/*`)) {
              mediaMimetype = type === 'audio' ? 'audio/ogg; codecs=opus' : `${type}/*`;
            }
            // Historical sync must prioritize chat text and conversation context.
            // Downloading/decrypting every old media file makes the background
            // chunk exceed runtime limits; live webhooks still save media normally.
            let mediaUrl: string | null = null;
            // Flag media rows as 'pending' so the retry-pending-media cron and
            // the auto-fetch in MessageBubble actually try to download them.
            // Text messages stay as 'none' (default).
            const mediaStatus = mediaMessage ? 'pending' : 'none';

            const quotedMessageId =
              message.extendedTextMessage?.contextInfo?.stanzaId || null;

            batch.push({
              conversation_id: conversationId,
              remote_jid: remoteJid,
              message_id: key.id,
              content,
              message_type: type,
              media_url: mediaUrl,
              media_mimetype: mediaMimetype,
              media_status: mediaStatus,
              is_from_me: !!key.fromMe,
              status: rec.status || 'sent',
              quoted_message_id: quotedMessageId,
              timestamp: tsIso,
              edited_at: isEditedMessage(message) ? new Date().toISOString() : null,
            });
            chatMessagesImported++;

            if (batch.length >= UPSERT_BATCH) {
              const inserted = await flushBatch(supabase, batch);
              messages_synced += inserted;
              batch = [];
            }
          } catch (e) {
            errors.push({ chat: remoteJid, error: `record: ${(e as Error).message}` });
          }
        }

        // Pagination control
        if (records.length < PAGE_SIZE) break;
        // Stop paginating this chat once we have enough recent history or
        // we've crossed into messages older than the recent window. The
        // Evolution API returns newest-first within a page in most setups,
        // so an old message in the current page is a strong "we're done" signal.
        if (chatMessagesImported >= MAX_MESSAGES_PER_CHAT || chatHitOldMessage) break;
        page += 1;
        offset += records.length;
        if (page > totalPages && totalPages > 0) break;

        if (Date.now() - startedAt > MAX_INVOCATION_MS) {
          if (batch.length > 0) {
            const inserted = await flushBatch(supabase, batch);
            messages_synced += inserted;
            batch = [];
          }
          const next_cursor = {
            ...cursor,
            chats_done: false,
            contacts_done: cursor.contacts_done ?? false,
            contact_index: cursor.contact_index,
            chat_index: chatIndex,
            message_page: page,
            message_offset: offset,
            message_body_format: bodyFormat,
          };
          scheduleNextChunk(instanceId, next_cursor);
          return { success: true, continued: true, next_cursor, chats_synced, messages_synced, contacts_synced, diagnostics, errors };
        }
      }

      // Chat fully processed in this invocation — promote conversation to
      // "active" if the last message is within the last 30 days so it shows
      // up in the Conversations → Em Aberto list. Conversations that already
      // have a non-closed status are left alone (we only refresh last_*).
      if (chatLatestTsSec > 0) {
        const latestIso = new Date(chatLatestTsSec * 1000).toISOString();
        const isRecent = Date.now() / 1000 - chatLatestTsSec < 30 * 24 * 60 * 60;
        try {
          const { data: convRow } = await supabase
            .from('whatsapp_conversations')
            .select('status, last_message_at')
            .eq('id', conversationId)
            .maybeSingle();
          const currentStatus: string | undefined = convRow?.status;
          const currentLastAt: string | null = convRow?.last_message_at ?? null;
          const updates: Record<string, any> = {
            last_message_preview: chatLatestPreview,
            last_message_is_from_me: chatLatestFromMe,
            updated_at: new Date().toISOString(),
          };
          if (!currentLastAt || new Date(currentLastAt).getTime() <= chatLatestTsSec * 1000) {
            updates.last_message_at = latestIso;
          }
          // Only promote when the conversation is currently closed and the
          // last activity is recent — never downgrade an open conversation.
          if (isRecent && (currentStatus === 'closed' || !currentStatus)) {
            // Nunca desfaz um encerramento feito por alguém no app.
            const { count: closeCount } = await supabase
              .from('activity_logs')
              .select('id', { count: 'exact', head: true })
              .eq('target_id', conversationId)
              .eq('action', 'conversation.close');
            if (shouldPromoteOnHistorySync({ status: currentStatus, isRecent, wasClosedByAction: (closeCount || 0) > 0 })) {
              updates.status = 'active';
            }
          }
          await supabase
            .from('whatsapp_conversations')
            .update(updates)
            .eq('id', conversationId);
        } catch (e) {
          errors.push({ chat: remoteJid, error: `conv update: ${(e as Error).message}` });
        }
      }

      if (Date.now() - startedAt > MAX_INVOCATION_MS) {
        if (batch.length > 0) {
          const inserted = await flushBatch(supabase, batch);
          messages_synced += inserted;
          batch = [];
        }
        const next_cursor = {
          ...cursor,
          chats_done: false,
          contacts_done: cursor.contacts_done ?? false,
          contact_index: cursor.contact_index,
          chat_index: chatIndex + 1,
          message_page: 1,
          message_offset: 0,
          message_body_format: 'A' as const,
        };
        scheduleNextChunk(instanceId, next_cursor);
        return { success: true, continued: true, next_cursor, chats_synced, messages_synced, contacts_synced, diagnostics, errors };
      }
    }

    if (maxChatIndex < chats.length) {
      if (batch.length > 0) {
        const inserted = await flushBatch(supabase, batch);
        messages_synced += inserted;
        batch = [];
      }
      const next_cursor = {
        ...cursor,
        chats_done: false,
        contacts_done: cursor.contacts_done ?? false,
        contact_index: cursor.contact_index,
        chat_index: maxChatIndex,
        message_page: 1,
        message_offset: 0,
        message_body_format: 'A' as const,
      };
      scheduleNextChunk(instanceId, next_cursor);
      return { success: true, continued: true, next_cursor, chats_synced, messages_synced, contacts_synced, diagnostics, errors };
    }

    // Final flush
    if (batch.length > 0) {
      const inserted = await flushBatch(supabase, batch);
      messages_synced += inserted;
      console.log(`[sync-whatsapp-history] final flush (${inserted}); total=${messages_synced}`);
      batch = [];
    }

    if (!cursor.contacts_done) {
      const next_cursor = {
        ...cursor,
        chats_done: true,
        contacts_done: false,
        contact_index: cursor.contact_index || 0,
        chat_index: chats.length,
        message_page: 1,
        message_offset: 0,
        message_body_format: 'A' as const,
      };
      scheduleNextChunk(instanceId, next_cursor);
      return { success: true, continued: true, next_cursor, chats_synced, messages_synced, contacts_synced, diagnostics, errors };
    }

    console.log('[sync-whatsapp-history] Done:', {
      chats_synced,
      messages_synced,
      contacts_synced,
      errors: errors.length,
    });

    return {
      success: true,
      chats_synced,
      messages_synced,
      contacts_synced,
      diagnostics,
      errors,
    };
  } catch (error) {
    console.error('[sync-whatsapp-history] Unexpected error:', error);
    return {
      success: false,
      error: (error as Error).message,
      chats_synced,
      messages_synced,
      contacts_synced,
      diagnostics,
      errors,
    };
  }
}