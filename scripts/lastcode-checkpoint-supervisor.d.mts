export function checkpointEnvironment(
  source?: Record<string, string | undefined>,
  home?: string,
  nodePath?: string,
): { HOME: string; PATH: string } & Record<string, string | undefined>;

export function deliverCheckpointCiRetryNotices(commonDirectory: string): void;
