# Agents, teams and missions

## The Lumeys

Ten agents come with every workspace. Each has a role, a list of tools it may use and a
personality that is added to its instructions.

| Agent | Role | Can change files |
|---|---|---|
| Bloop | Team coordinator: writes plans | No |
| Byte | Software engineer | Yes |
| Glitch | Bug hunter | Yes |
| Mochi | UI and UX designer | Yes |
| Quark | Research specialist | Yes, no commands |
| Bonk | Security engineer: reviews | No |
| Zip | DevOps engineer | Yes |
| Pip | MCP specialist | Yes |
| Dotty | Quality engineer | Yes |
| Miso | Knowledge and memory | Yes, no commands |

What a character does on screen comes from its run in the database: thinking, using a
tool, waiting for you, reviewing, failed. If nothing runs, it sits still or sleeps. You
can switch to still pictures or plain initials with the display switch on **Your team**,
and the system setting for reduced motion is respected.

## Make your own agent

**Your team → New agent.** Everything can be changed later.

- **Look:** one of the ten characters and any color.
- **Role and skills:** the planner uses these to decide who gets which step.
- **Personality:** free text added to the agent's instructions. It cannot widen permissions.
- **Model:** leave empty for the workspace's normal choice, or name one of your connected models.
- **Tools:** the most the agent may use. Tools that are not ticked do not exist for it.
- **Limits:** steps, tokens and minutes for each run.
- **MCP servers:** which connected servers it may call.

Limits are enforced by code before a tool runs. They do not depend on the model
following instructions.

## Teams

A team is a list of agents and one lead. The lead writes the plan. Someone who did not
write the code reviews it, so a useful team has at least two agents that can read code
and one that can write it.

## What happens in a mission

![A finished mission: the team, the steps and the test result](modules/images/mission.png)

1. **Plan.** The lead proposes steps. Code checks the plan: known agents, no circles, a sensible size. You can ask to approve it first.
2. **Work.** A step is not done while a file it was asked to create is missing. Tests wait for the code they test. Steps that do not depend on each other can run at the same time. Each one is a normal run in its own git worktree.
3. **Merge.** Finished steps are merged into the mission's branch. If two steps clash, the later one starts again on the new version.
4. **Test.** Lumey runs the project's tests itself in a clean copy. An agent saying "tests pass" is not evidence.
5. **Fix.** Failing tests go to an agent, with the reasons. The number of rounds is limited.
6. **Check against the goal.** Tests can agree with the bug they should catch. So a reviewer first works out examples from the goal alone, without seeing the code, and Lumey runs them. When several disagree, the work goes back. A single odd one is shown to you instead. This covers JavaScript and TypeScript modules that export functions or classes; for other work the summary simply does not mention examples.
7. **Review.** An agent that wrote none of it reads the changes. A missing verdict counts as "not approved".
8. **You decide.** Accept, ask for changes, or discard. Only then does the work reach your main branch, or a pull request if the project has a GitHub repository.

A mission has limits for tokens, runs and minutes. When one is reached it stops as
**Blocked** and says why. You can raise the limit and continue, or look at the work as it is.

Pause, resume and cancel work at any time. After a restart, a mission continues from the
database.

## Where the work is kept

- A project with a GitHub repository uses a clone of it.
- A project without one gets its own git repository in `~/.lumey/projects` (change it with `LUMEY_DATA_DIR`).
- `LUMEY_RUN_REPO_PATH` points Lumey at one repository you already have.

## Which model to use

Small models plan and write single files well enough to be useful. They often fail at
work that spans several files. Lumey helps them: it sends back code that was only shown,
asks for whole files when small edits keep failing, and gives new projects one code style.
It cannot make a small model reason like a large one. When a mission is blocked, a larger
local model is the first thing to try.

## Who oversees an agent

A super admin opens an agent under **Your team** and chooses who oversees it. That person can then see agents, in the projects they belong to, and finds theirs under **My agents**.

| Setting | Overseer | Super admin |
| --- | --- | --- |
| Model on this computer or your own server | yes | yes |
| Hosted model that costs money | no | yes |
| Skills it works with | yes | yes |
| May move its card | on and off | on and off |
| May start work by itself | off only | on and off |
| On duty | off only | on and off |
| Tools, connections, token limits | no | yes |

A mission can use another model for everyone on it. Choose it when you start, or when you try again after it got stuck.

If a rule on the **Gateway** page sends that work to another model, Lumey says so next to your choice. Rules come first, so that limits on cost and data hold.

## Talk to an agent

Write a comment on a card and name the agent with `@`, for example *@Byte use the date helper we already have*. On a mission, use **Conversation**.

| The agent is | What happens |
| --- | --- |
| working | It reads you before its next step, answers on the card, and changes course |
| waiting for an answer | Your message is the answer |
| waiting for your approval | It still waits. Only the approve button approves |
| finished, waiting for review | It goes back to the work, with its usual limits again |
| free | It starts on the card |
| on a mission | It reads you in its current or next step, if it has one left |

Under your comment you see whether the agent read it, or why it did not. You can change or delete a message until it is read.

You need the right to start agents, and to be allowed to see them. People who may not see agents, clients included, do not see these comments or the answers.

## Card moves

A card goes to *In Progress* when work starts and to *In Review* when it is ready. An agent may also move its own card and say why. Agents never move a card to *Done*. Each move is kept with its reason under **Card history** on the card and in the **Board log**, and cannot be changed later.

## Skills

Anyone on the staff can write a skill under **Skills**. Attached to an agent, its text is part of every run. Chosen on a card, it can also limit the tools and choose the model. Only a super admin can tie a skill to a model. If that model is a paid one, every card with this skill may use it, so that choice is the approval. Only its maker or a super admin can change a skill, and while agents of other people use it, only a super admin.
