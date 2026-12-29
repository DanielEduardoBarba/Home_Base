/**
 * Boot order: the secrets vault key is checked before hook_secret or
 * sudo-askpass are written. A bad key throws and leaves those files untouched.
 */
import { ensureRuntimeDirs } from "./config";
import { bootSecretsVault } from "./secrets_vault";
import { ensureAskpass, sudoAskpassEnv } from "./sudo";
import {
  purgeLegacySelfDeployPassword,
  reinstallSelfDeployHelperOnBoot,
  sealGuiSessionSecrets,
} from "./self_deploy";

export function bootControlPlane(): void {
  ensureRuntimeDirs();
  bootSecretsVault();
  purgeLegacySelfDeployPassword();
  sealGuiSessionSecrets();
  reinstallSelfDeployHelperOnBoot();
  ensureAskpass();
  Object.assign(process.env, sudoAskpassEnv());
}
