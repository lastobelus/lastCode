import type { ServerProviderAuth } from "@t3tools/contracts";

const generations = new WeakMap<ServerProviderAuth, number>();
let nextGeneration = 0;

export function markLocalQuotaLogin(
  auth: ServerProviderAuth,
  previous?: ServerProviderAuth,
): ServerProviderAuth {
  const generation = previous ? generations.get(previous) : undefined;
  generations.set(auth, generation ?? ++nextGeneration);
  return auth;
}

export function localQuotaLogin(auth: ServerProviderAuth): number | undefined {
  return generations.get(auth);
}
