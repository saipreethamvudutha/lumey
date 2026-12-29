/** Built-in tools an agent or a skill can be given. Anything else in a request is a mistake, not a new tool. */
export const AGENT_TOOLS = ['read_file', 'list_dir', 'grep', 'ask_human', 'write_file', 'edit_file', 'bash', 'run_tests', 'git_commit', 'open_pr', 'create_task', 'delegate'] as const;
