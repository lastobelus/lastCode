export function sendCheckpointEarlyCiFailure(input: {
  readonly supervision: string;
  readonly checkpointTag: string;
  readonly commit: string;
  readonly label: string;
  readonly reportPath: string;
  readonly signal: AbortSignal;
}): Promise<void>;
