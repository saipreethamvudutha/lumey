import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { listSkills, createSkill, updateSkill, deleteSkill, type SkillInput } from '@/api/agentSkills';

/** The org's skill crew. Reads are open to any member (the task picker needs it). */
export function useAgentSkills(enabled = true) {
  return useQuery({ queryKey: ['agent-skills'], queryFn: listSkills, enabled });
}

export function useCreateSkill() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SkillInput) => createSkill(input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['agent-skills'] }),
  });
}

export function useUpdateSkill() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: Partial<SkillInput> }) => updateSkill(id, input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['agent-skills'] }),
  });
}

export function useDeleteSkill() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => deleteSkill(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['agent-skills'] }),
  });
}
