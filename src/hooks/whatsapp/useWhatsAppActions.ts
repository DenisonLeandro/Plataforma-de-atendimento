import { useMutation, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { toast } from 'sonner';

export const useWhatsAppActions = () => {
  const queryClient = useQueryClient();

  // Archive conversation
  const archiveMutation = useMutation({
    mutationFn: async (conversationId: string) => {
      // Mesma lógica do encerrar: arquivar é decisão explícita, então a
      // pendência sai junto. Mensagem nova do cliente traz a conversa de volta.
      const { error } = await supabase
        .from('whatsapp_conversations')
        .update({ status: 'archived', unread_count: 0 })
        .eq('id', conversationId);
      if (error) throw error;
    },
    onMutate: async (conversationId) => {
      await queryClient.cancelQueries({ queryKey: ['whatsapp', 'conversations'] });
      const previousConversations = queryClient.getQueryData(['whatsapp', 'conversations']);
      
      queryClient.setQueryData(['whatsapp', 'conversations'], (old: any) => {
        if (!old) return old;
        return old.map((conv: any) => 
          conv.id === conversationId ? { ...conv, status: 'archived' } : conv
        );
      });
      
      return { previousConversations };
    },
    onSuccess: () => {
      toast.success('Conversa arquivada com sucesso');
      queryClient.invalidateQueries({ queryKey: ['whatsapp', 'conversations'] });
    },
    onError: (error, _, context: any) => {
      if (context?.previousConversations) {
        queryClient.setQueryData(['whatsapp', 'conversations'], context.previousConversations);
      }
      console.error('Erro ao arquivar conversa:', error);
      toast.error('Erro ao arquivar conversa');
    },
  });

  // Unarchive conversation
  const unarchiveMutation = useMutation({
    mutationFn: async (conversationId: string) => {
      const { error } = await supabase
        .from('whatsapp_conversations')
        .update({ status: 'active' })
        .eq('id', conversationId);
      if (error) throw error;
    },
    onMutate: async (conversationId) => {
      await queryClient.cancelQueries({ queryKey: ['whatsapp', 'conversations'] });
      const previousConversations = queryClient.getQueryData(['whatsapp', 'conversations']);

      queryClient.setQueryData(['whatsapp', 'conversations'], (old: any) => {
        if (!old) return old;
        return old.map((conv: any) =>
          conv.id === conversationId ? { ...conv, status: 'active' } : conv
        );
      });

      return { previousConversations };
    },
    onSuccess: () => {
      toast.success('Conversa desarquivada com sucesso');
      queryClient.invalidateQueries({ queryKey: ['whatsapp', 'conversations'] });
    },
    onError: (error, _, context: any) => {
      if (context?.previousConversations) {
        queryClient.setQueryData(['whatsapp', 'conversations'], context.previousConversations);
      }
      console.error('Erro ao desarquivar conversa:', error);
      toast.error('Erro ao desarquivar conversa');
    },
  });

  // Close conversation
  const closeMutation = useMutation({
    mutationFn: async ({ conversationId, generateSummary }: { 
      conversationId: string; 
      generateSummary: boolean;
    }) => {
      // Zera as não lidas junto: encerrar é uma decisão explícita de quem
      // atendeu, e conversa encerrada continuar com bolinha de pendência era
      // parte do que inflava a contagem. Se o cliente escrever depois, a
      // conversa reabre sozinha e a bolinha volta.
      const { error } = await supabase
        .from('whatsapp_conversations')
        .update({ status: 'closed', unread_count: 0 })
        .eq('id', conversationId);
      if (error) throw error;

      // O resumo com IA leva vários segundos: roda depois do encerramento,
      // sem segurar a tela. Falha no resumo não desfaz o encerramento.
      if (generateSummary) {
        supabase.functions
          .invoke('generate-conversation-summary', { body: { conversationId } })
          .then(({ error: summaryError }) => {
            if (summaryError) console.error('Erro ao gerar resumo:', summaryError);
            queryClient.invalidateQueries({ queryKey: ['whatsapp', 'conversations'] });
          })
          .catch((e) => console.error('Erro ao gerar resumo:', e));
      }
    },
    onSuccess: () => {
      toast.success('Conversa encerrada com sucesso');
      queryClient.invalidateQueries({ queryKey: ['whatsapp', 'conversations'] });
    },
    onError: (error) => {
      console.error('Erro ao encerrar conversa:', error);
      toast.error('Erro ao encerrar conversa');
    },
  });

  // Reopen conversation
  const reopenMutation = useMutation({
    mutationFn: async (conversationId: string) => {
      const { error } = await supabase
        .from('whatsapp_conversations')
        .update({ status: 'active' })
        .eq('id', conversationId);
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success('Conversa reaberta com sucesso');
      queryClient.invalidateQueries({ queryKey: ['whatsapp', 'conversations'] });
    },
    onError: (error) => {
      console.error('Erro ao reabrir conversa:', error);
      toast.error('Erro ao reabrir conversa');
    },
  });

  // Mark as unread
  const markAsUnreadMutation = useMutation({
    mutationFn: async (conversationId: string) => {
      const { error } = await supabase
        .from('whatsapp_conversations')
        .update({ unread_count: 1 })
        .eq('id', conversationId);
      if (error) throw error;
    },
    onMutate: async (conversationId) => {
      await queryClient.cancelQueries({ queryKey: ['whatsapp', 'conversations'] });
      const previousConversations = queryClient.getQueryData(['whatsapp', 'conversations']);
      
      queryClient.setQueryData(['whatsapp', 'conversations'], (old: any) => {
        if (!old) return old;
        return old.map((conv: any) => 
          conv.id === conversationId ? { ...conv, unread_count: 1 } : conv
        );
      });
      
      return { previousConversations };
    },
    onSuccess: () => {
      toast.success('Conversa marcada como não lida');
      queryClient.invalidateQueries({ queryKey: ['whatsapp', 'conversations'] });
    },
    onError: (error, _, context: any) => {
      if (context?.previousConversations) {
        queryClient.setQueryData(['whatsapp', 'conversations'], context.previousConversations);
      }
      toast.error('Erro ao marcar conversa como não lida');
    },
  });

  // Update contact
  const updateContactMutation = useMutation({
    mutationFn: async ({ contactId, data }: {
      contactId: string;
      data: { name: string; notes: string | null; phone_number?: string; markManualEdit?: boolean };
    }) => {
      const updates: Record<string, any> = {
        name: data.name,
        notes: data.notes,
        updated_at: new Date().toISOString(),
      };
      // Only update the phone when explicitly provided (manual correction of e.g. @lid numbers).
      if (data.phone_number !== undefined) {
        updates.phone_number = data.phone_number;
      }

      // When the user manually edits phone/name, lock the contact so the webhook never
      // overwrites it again, and preserve the original LID so the webhook can re-match it.
      if (data.markManualEdit) {
        const { data: current } = await supabase
          .from('whatsapp_contacts')
          .select('metadata, phone_number')
          .eq('id', contactId)
          .maybeSingle();
        const metadata = ((current?.metadata as Record<string, unknown>) || {});
        const merged: Record<string, unknown> = { ...metadata, manual_edit: true };
        if (!merged.lid && current?.phone_number && /^\d{14,}$/.test(current.phone_number)) {
          merged.lid = current.phone_number;
        }
        updates.metadata = merged;
      }

      const { error } = await supabase
        .from('whatsapp_contacts')
        .update(updates as any)
        .eq('id', contactId);
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success('Contato atualizado com sucesso');
      queryClient.invalidateQueries({ queryKey: ['whatsapp', 'conversations'] });
      queryClient.invalidateQueries({ queryKey: ['whatsapp-contacts'] });
      queryClient.invalidateQueries({ queryKey: ['contact-details'] });
    },
    onError: (error: unknown) => {
      console.error('Erro ao atualizar contato:', error);
      // Postgres unique_violation (instance_id, phone_number) → friendly message.
      const code = (error as { code?: string })?.code;
      if (code === '23505') {
        toast.error('Já existe um contato com esse número nesta instância');
      } else {
        toast.error('Erro ao atualizar contato');
      }
    },
  });

  // Delete contact (hard delete — CASCADE apaga conversas e mensagens do contato).
  // A RLS restringe a admin/supervisor da empresa (e super_admin). O log de
  // auditoria 'contact.delete' é gravado por trigger no banco.
  const deleteContactMutation = useMutation({
    mutationFn: async (contactId: string) => {
      const { error, count } = await supabase
        .from('whatsapp_contacts')
        .delete({ count: 'exact' })
        .eq('id', contactId);
      if (error) throw error;
      // RLS não gera erro quando bloqueia — apenas apaga 0 linhas. Detectamos isso.
      if (!count) throw new Error('permission_denied');
    },
    onSuccess: () => {
      toast.success('Contato excluído');
      queryClient.invalidateQueries({ queryKey: ['whatsapp', 'conversations'] });
      queryClient.invalidateQueries({ queryKey: ['whatsapp-contacts'] });
      queryClient.invalidateQueries({ queryKey: ['contact-details'] });
    },
    onError: (error: unknown) => {
      console.error('Erro ao excluir contato:', error);
      if ((error as Error)?.message === 'permission_denied') {
        toast.error('Você não tem permissão para excluir este contato.');
      } else {
        toast.error('Erro ao excluir contato');
      }
    },
  });

  return {
    archiveConversation: archiveMutation.mutate,
    isArchiving: archiveMutation.isPending,

    unarchiveConversation: unarchiveMutation.mutate,
    isUnarchiving: unarchiveMutation.isPending,

    closeConversation: closeMutation.mutate,
    isClosing: closeMutation.isPending,

    reopenConversation: reopenMutation.mutate,
    isReopening: reopenMutation.isPending,

    markAsUnread: markAsUnreadMutation.mutate,
    isMarkingUnread: markAsUnreadMutation.isPending,

    updateContact: updateContactMutation.mutate,
    isUpdatingContact: updateContactMutation.isPending,

    deleteContact: deleteContactMutation.mutate,
    isDeletingContact: deleteContactMutation.isPending,
  };
};
