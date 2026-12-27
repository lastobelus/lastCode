export const LASTCODE_AGENT_STATE_DIR_ENV = "T3CODE_AGENT_STATE_DIR";

export function isLastCodeAgentStateDirEnv(name: string): boolean {
  return name.toUpperCase() === LASTCODE_AGENT_STATE_DIR_ENV;
}
