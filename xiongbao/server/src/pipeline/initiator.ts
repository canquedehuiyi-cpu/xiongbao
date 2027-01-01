/**
 * How a step's turn, or a step's own tool call, names the crew run that started it. In a module of its
 * own, importing nothing, so what settles waits can read it without depending on the pipeline.
 */
export const GROUP_RUN_PREFIX = "group-run:";

/**
 * The conversation a step is done in, named after the step's card: nothing else is said there, so what
 * its turn stopped for last is what the step waits on.
 */
export const stepThreadId = (stepRunRef: string) => `group-run-${stepRunRef}`;
