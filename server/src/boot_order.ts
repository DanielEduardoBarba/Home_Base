/**
 * Boot order: the secrets vault key is checked before hook_secret or
 * sudo-askpass are written. A bad key throws and leaves those files untouched.
 */
import { ensureRuntimeDirs } from "./config";
import { bootSecretsVault } from "./secrets_vault";
import { ensureAskpass, sudoAskpassEnv } from "./sudo";

export function bootControlPlane(): void {
  ensureRuntimeDirs();
  bootSecretsVault();
  ensureAskpass();
  Object.assign(process.env, sudoAskpassEnv());
}
