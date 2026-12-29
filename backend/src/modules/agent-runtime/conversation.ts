/** The agent's side of a conversation on a card. Who may write, and which run reads it: agentMessages.ts. */
import prisma from '../../config/database';
import { textToHtml } from '../../lib/plainText';
import { tellOverseer } from '../../services/overseer.service';
import type { Conversation } from './runtime/loop/loopController';

export const MAX_UNREAD = 20;
const MAX_REPLY_CHARS = 4_000;
/** Neither read nor given up on. */
export const OPEN = { readAt: null, problem: null } as const;

/** The running agent's side: what is new for it, and where its answers go. */
export function conversationFor(run: { runId: string; taskId: string; agentId: string; missionId?: string }, clean: (text: string) => string): Conversation {
  let talkingTo: string[] = [];
  /** A comment in the agent's name. */
  const post = async (text: string) => {
    const said = clean(text).trim();
    const task = await prisma.task.findUnique({ where: { id: run.taskId }, select: { projectId: true, title: true } });
    if (!task || !said) return null;
    const agent = await prisma.user.findUniqueOrThrow({ where: { id: run.agentId }, select: { name: true } });
    await prisma.comment.create({ data: { projectId: task.projectId, taskId: run.taskId, authorId: run.agentId, content: textToHtml(said.length > MAX_REPLY_CHARS ? `${said.slice(0, MAX_REPLY_CHARS)}…` : said) } });
    return { task, agent, said };
  };
  return {
    summary: async () => (await prisma.agentRun.findUnique({ where: { id: run.runId }, select: { summary: true } }))?.summary ?? null,
    async next() {
      const rows = await prisma.agentMessage.findMany({
        where: { agentId: run.agentId, ...OPEN, OR: [{ runId: run.runId }, ...(run.missionId ? [{ missionId: run.missionId }] : [])] },
        orderBy: { createdAt: 'asc' }, take: MAX_UNREAD, select: { id: true, content: true, authorId: true, author: { select: { name: true } } },
      });
      if (rows.length) talkingTo = [...new Set(rows.map((r) => r.authorId))];
      return rows.map((r) => ({ id: r.id, from: r.author.name, text: clean(r.content) }));
    },
    async read(ids) {
      await prisma.agentMessage.updateMany({ where: { id: { in: [...ids] } }, data: { readAt: new Date(), runId: run.runId } });
    },
    // The question is announced on its own; this only puts it where the conversation is.
    ask: async (question) => void (await post(question)),
    async answer(text) {
      const posted = await post(text);
      if (!posted) return;
      const { task, agent, said } = posted;
      await tellOverseer({
        agentId: run.agentId, projectId: task.projectId, type: 'agent_replied', title: `${agent.name} answered: ${task.title}`, body: said, alsoTell: talkingTo,
        link: run.missionId ? `/missions/${run.missionId}` : `/projects/${task.projectId}/tasks/${run.taskId}`,
      });
    },
  };
}
