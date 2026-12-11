// Find-or-create the session's one sandbox — the ensure-on-claim half
// of the ratified lifecycle. Identity lives in the Store
// (sessions.sandbox_id, set through the bindSandbox CAS), so every
// claimer converges on one workspace BEFORE any tool executes: two
// racers may both create, but exactly one registers; the loser kills
// its own duplicate and connects to the winner. A pick made from
// provider listings could not give this — racers see different lists,
// and a committed step's workspace could be silently abandoned for the
// duplicate. The {sessionId} metadata stamped at create is
// observability, not identity.
//
// A binding can die under us — a "kill" TTL fired, or a paused sandbox
// expired past recovery. Only the provider's definitive
// SandboxNotFoundError triggers replacement (any other connect failure
// propagates: treating an outage as gone would abandon a live
// workspace), and the replacement runs the same convergence story one
// level up: create, CAS expecting the dead id, loser kills its
// duplicate and joins whoever replaced it first.
//
// The create options come as a function, called only when a create
// happens: they can cost a read (resolveCredentials fetches keys from
// the secret store), and most binds just connect to the sandbox the
// session already has. A rejection from it propagates before anything
// is created or bound.
//
// A created sandbox can be given a last step before it is registered:
// `prepare`, which puts in it what the session needs to find there (its
// skills' files, driver/sandbox-skills.ts). It runs before the CAS on
// purpose. A sandbox still being prepared is nobody's, so a worker that
// dies halfway leaves an orphan for the TTL and the next claim starts
// over, where preparing after the CAS could leave the session bound for
// good to a sandbox that was never finished. A sandbox the session
// already has is connected to and not prepared again; one that replaces
// a dead binding is prepared like the first. A rejection kills the
// sandbox and propagates, with nothing bound.
//
// The composition root closes the driver's `bindTools` dep over this:
//   bindTools: (ref) =>
//     ensureSandbox(store, provider, ref, async () => opts).then(createSandboxTools)

import type { SessionRef } from "@funky/core";
import {
  type CreateSandboxOptions,
  type Sandbox,
  SandboxNotFoundError,
  type SandboxProvider,
} from "../ports/sandbox-provider";
import type { Store } from "../ports/store";

export async function ensureSandbox(
  store: Pick<Store, "getSession" | "bindSandbox">,
  provider: SandboxProvider,
  ref: SessionRef,
  createOpts?: () => Promise<CreateSandboxOptions>,
  prepare?: (created: Sandbox) => Promise<void>,
): Promise<Sandbox> {
  const session = await store.getSession(ref);
  if (!session) throw new Error(`ensureSandbox: unknown session ${ref.sessionId}`);
  return acquire(session.sandboxId);

  async function acquire(bound: string | undefined): Promise<Sandbox> {
    if (bound !== undefined) {
      try {
        return await provider.connect(bound);
      } catch (error) {
        if (!(error instanceof SandboxNotFoundError)) throw error;
        // Definitively gone — fall through and replace the binding.
      }
    }
    const opts = await createOpts?.();
    const created = await provider.create({
      ...opts,
      metadata: { ...opts?.metadata, sessionId: ref.sessionId },
    });
    // A preparation or a registration that throws leaves the sandbox
    // nobody's: kill it, or each retry of the bind (loop.ts) would leave
    // one more running until its TTL. Should the bind have committed
    // after all, the next bind finds the binding gone and replaces it,
    // as above.
    const discard = async (error: unknown): Promise<never> => {
      await created.kill().catch(() => {});
      throw error;
    };
    await prepare?.(created).catch(discard);
    const winner = await store.bindSandbox(ref, created.sandboxId, bound).catch(discard);
    if (winner === created.sandboxId) return created;

    // Lost the registration race: discard the duplicate and join the
    // winner — recursively, since the winner may itself be dead by now.
    // A failed kill leaves an orphan for the TTL backstop.
    await created.kill().catch(() => {});
    return acquire(winner);
  }
}
