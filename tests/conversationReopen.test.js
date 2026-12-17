import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  shouldReopenOnInbound,
  shouldReopenAfterAgentSend,
  shouldPromoteOnHistorySync,
} from '../supabase/functions/_shared/conversation-reopen.ts';

const base = { status: 'closed', fromMe: false, savedAsNew: true, messageType: 'text', autoReopenSetting: 'true' };

test('mensagem nova do cliente reabre conversa encerrada', () => {
  assert.equal(shouldReopenOnInbound(base), true);
  assert.equal(shouldReopenOnInbound({ ...base, messageAt: '2026-12-17T12:20:00Z', closedAt: '2026-12-17T12:00:00Z' }), true);
});

test('reação do cliente não reabre conversa encerrada', () => {
  assert.equal(shouldReopenOnInbound({ ...base, messageType: 'reaction' }), false);
});

test('cópia repetida de mensagem (não gravada como nova) não reabre', () => {
  assert.equal(shouldReopenOnInbound({ ...base, savedAsNew: false }), false);
});

test('mensagem enviada antes do encerramento não reabre', () => {
  assert.equal(shouldReopenOnInbound({ ...base, messageAt: '2026-12-17T11:00:00Z', closedAt: '2026-12-17T12:00:00Z' }), false);
});

test('mensagem nossa, conversa já aberta ou reabertura desligada não reabrem', () => {
  assert.equal(shouldReopenOnInbound({ ...base, fromMe: true }), false);
  assert.equal(shouldReopenOnInbound({ ...base, status: 'active' }), false);
  assert.equal(shouldReopenOnInbound({ ...base, status: 'archived' }), false);
  assert.equal(shouldReopenOnInbound({ ...base, autoReopenSetting: 'false' }), false);
});

test('encerrar durante o envio da mensagem final mantém a conversa encerrada', () => {
  assert.equal(shouldReopenAfterAgentSend('active', 'closed'), false);
  assert.equal(shouldReopenAfterAgentSend('closed', 'closed'), true);
  assert.equal(shouldReopenAfterAgentSend('active', 'active'), false);
});

test('sincronização de histórico não reabre conversa encerrada por alguém', () => {
  assert.equal(shouldPromoteOnHistorySync({ status: 'closed', isRecent: true, wasClosedByAction: true }), false);
  assert.equal(shouldPromoteOnHistorySync({ status: 'closed', isRecent: true, wasClosedByAction: false }), true);
  assert.equal(shouldPromoteOnHistorySync({ status: 'closed', isRecent: false, wasClosedByAction: false }), false);
  assert.equal(shouldPromoteOnHistorySync({ status: 'active', isRecent: true, wasClosedByAction: false }), false);
});
