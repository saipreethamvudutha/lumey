import { logActivity } from '../src/services/activity.service';
const TASK = '5e06b6b2-f05c-4d17-b164-42004369abed';
const PROJECT = '940702ce-8ecd-4c06-a6cc-e9d5e45a3481';
const AGENT = '8577c494-4034-44d4-a11c-f81d125aeac7';
(async () => {
  // moved_task by the agent — logActivity derives actorType from the agent user.
  await logActivity({ userId: AGENT, projectId: PROJECT, action: 'moved_task', targetType: 'task', targetId: TASK, details: { title: 'Sales analytics dashboard', from: 'IN_PROGRESS', to: 'IN_REVIEW' } });
  await logActivity({ userId: AGENT, projectId: PROJECT, action: 'created_comment', targetType: 'task', targetId: TASK, details: { title: 'Sales analytics dashboard' } });
  console.log('seeded 2 agent activities');
  process.exit(0);
})();
