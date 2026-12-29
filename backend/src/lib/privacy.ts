/** A task with a `privacy:` label other than `privacy:public` stays in the house. */
export const isPrivate = (labels: readonly string[] | null | undefined): boolean => !!labels?.some((l) => /^privacy:/i.test(l) && !/^privacy:public$/i.test(l));
