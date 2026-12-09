/**
 * Mints a verified Factory bot from a server-checked credential.
 * The minter belongs to the Factory HTTP layer. Store code uses
 * isVerifiedFactoryBot and cannot mint one from a request body.
 */
import { HttpError } from "../auth";

const kVerifiedFactoryBot = Symbol("homebase.verifiedFactoryBot");

export type VerifiedFactoryBot = {
  readonly id: string;
  readonly [kVerifiedFactoryBot]: true;
};

/**
 * `botId` is the id stored with the credential when the server minted it.
 * A body field is not a credential.
 */
export function verifiedFactoryBotFromCredential(credential: {
  botId?: string | null;
}): VerifiedFactoryBot {
  const id = String(credential?.botId ?? "").trim();
  if (!id) throw new HttpError(403, "only the Floor Auditor can record a claim");
  const actor = { id };
  Object.defineProperty(actor, kVerifiedFactoryBot, {
    value: true,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return actor as VerifiedFactoryBot;
}

export function isVerifiedFactoryBot(actor: unknown): actor is VerifiedFactoryBot {
  if (!actor || typeof actor !== "object") return false;
  if (Object.getPrototypeOf(actor) !== Object.prototype) return false;
  if (!Object.prototype.hasOwnProperty.call(actor, kVerifiedFactoryBot)) return false;
  const rec = actor as { id?: unknown } & Record<symbol, unknown>;
  return rec[kVerifiedFactoryBot] === true && typeof rec.id === "string" && rec.id.trim().length > 0;
}
