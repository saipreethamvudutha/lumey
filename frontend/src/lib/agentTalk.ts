/** A comment as the server sends it to someone who may see agents. */
export interface TaskComment {
  id: string; authorId: string; content: string; kind?: string; createdAt: string; updatedAt: string; editedAt?: string | null;
  author?: { id: string; name: string; role: string; agentProfile?: { character: string; color: string } | null };
  agentMessages?: { id: string; agentId: string; readAt: string | null; problem: string | null; agent: { name: string } }[];
}

const PATIENCE_MS = 30 * 60_000;

/** An agent has yet to read or answer something here, so the thread is worth asking for again. */
export function awaitingAgent(comments: readonly TaskComment[], now = Date.now()): boolean {
  return comments.some((c, i) => c.agentMessages?.some((m) => !m.problem && now - new Date(m.readAt ?? c.createdAt).getTime() < PATIENCE_MS
    && !comments.slice(i + 1).some((later) => later.authorId === m.agentId)));
}
