/**
 * Boot order: the secrets vault key is checked before hook_secret or
 * sudo-askpass are written. A bad key throws and leaves those files untouched.
 */
import { ensureRuntimeDirs } from "./config";
import { bootSecretsVault } from "./secrets_vault";
import { ensureAskpass, sudoAskpassEnv } from "./sudo";
import { purgeLegacySelfDeployPassword } from "./self_deploy";

export function bootControlPlane(): void {
  ensureRuntimeDirs();
  bootSecretsVault();
  purgeLegacySelfDeployPassword();
  ensureAskpass();
  Object.assign(process.env, sudoAskpassEnv());
}

/** Seal and re-verify self-deploy only after ownership repair has finished. */
export async function sealAfterOwnershipRepair(): Promise<void> {
  const { sealGuiSessionSecrets, reinstallSelfDeployHelperOnBoot } = await import("./self_deploy");
  sealGuiSessionSecrets();
  reinstallSelfDeployHelperOnBoot();
}
