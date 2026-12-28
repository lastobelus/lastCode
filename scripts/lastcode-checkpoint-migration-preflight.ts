import { validateInstallableMigrations } from "./lastcode-migration-validation.ts";

const [candidateRef, upstreamRef, installableTag, sourceRef] = process.argv.slice(2);
if (!candidateRef || !upstreamRef || !installableTag || !sourceRef) {
  throw new Error(
    "Usage: node scripts/lastcode-checkpoint-migration-preflight.ts <candidate> <upstream> <installable-tag> <source>",
  );
}
const checkout = process.cwd();
validateInstallableMigrations({
  repoRoot: checkout,
  candidateRef,
  upstreamRef,
  installableTag,
  sourceRef,
  preparedCandidateCheckout: checkout,
});
