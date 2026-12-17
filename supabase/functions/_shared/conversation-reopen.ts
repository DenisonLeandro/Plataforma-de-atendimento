// Regras de reabertura automática de conversa encerrada.
// Uma conversa encerrada só volta para "Em aberto" sozinha quando há uma
// mensagem nova de verdade — nunca por reação, cópia repetida ou histórico antigo.

export function shouldReopenOnInbound(o: {
  status?: string | null;
  fromMe: boolean;
  savedAsNew: boolean; // a mensagem foi gravada agora, nesta conversa
  messageType: string;
  messageAt?: string | null; // quando o cliente enviou
  closedAt?: string | null; // quando a conversa foi encerrada (se conhecido)
  autoReopenSetting?: string | null;
}): boolean {
  if (o.status !== 'closed' || o.fromMe || !o.savedAsNew) return false;
  if (o.messageType === 'reaction') return false;
  if ((o.autoReopenSetting ?? 'true') !== 'true') return false;
  if (o.messageAt && o.closedAt) {
    const sent = new Date(o.messageAt).getTime();
    const closed = new Date(o.closedAt).getTime();
    if (Number.isFinite(sent) && Number.isFinite(closed) && sent <= closed) return false;
  }
  return true;
}

// O atendente só reabre ao escrever numa conversa que JÁ estava encerrada.
// Se ela foi encerrada enquanto o envio ainda estava em andamento, fica encerrada.
export function shouldReopenAfterAgentSend(statusAtStart?: string | null, statusNow?: string | null): boolean {
  return statusAtStart === 'closed' && statusNow === 'closed';
}

// A sincronização de histórico nunca desfaz um encerramento feito por alguém.
export function shouldPromoteOnHistorySync(o: {
  status?: string | null;
  isRecent: boolean;
  wasClosedByAction: boolean;
}): boolean {
  if (!o.isRecent || o.wasClosedByAction) return false;
  return o.status === 'closed' || !o.status;
}
