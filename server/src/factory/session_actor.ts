/**
 * Mints a verified human actor from an authenticated session subject.
 * Only the Factory HTTP layer and tests should import the minter.
 * Store code uses isVerifiedHumanActor and cannot mint one from a body field.
 */
import { HttpError } from "../auth";

const kVerifiedHuman = Symbol("homebase.verifiedHumanSession");

export type VerifiedHumanActor = {
  readonly type: "human";
  readonly id: string;
  readonly [kVerifiedHuman]: true;
};

/** Build an actor from a server session. `sub` is the session subject. */
export function verifiedHumanFromSession(session: {
  sub?: string | null;
}): VerifiedHumanActor {
  const id = String(session?.sub ?? "").trim();
  if (!id) throw new HttpError(401, "human session required");
  const actor = { type: "human" as const, id };
  Object.defineProperty(actor, kVerifiedHuman, {
    value: true,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return actor as VerifiedHumanActor;
}

export function isVerifiedHumanActor(actor: unknown): actor is VerifiedHumanActor {
  if (!actor || typeof actor !== "object") return false;
  // Object.create(real) can override type/id while inheriting the brand.
  if (Object.getPrototypeOf(actor) !== Object.prototype) return false;
  if (!Object.prototype.hasOwnProperty.call(actor, kVerifiedHuman)) return false;
  const rec = actor as { type?: unknown; id?: unknown } & Record<symbol, unknown>;
  return (
    rec[kVerifiedHuman] === true &&
    rec.type === "human" &&
    typeof rec.id === "string" &&
    rec.id.trim().length > 0
  );
}
