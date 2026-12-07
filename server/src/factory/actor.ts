/**
 * Re-exports the human-actor guard. The minter lives in session_actor.ts
 * so store modules cannot mint a human from a request body.
 */
export { isVerifiedHumanActor, type VerifiedHumanActor } from "./session_actor";
