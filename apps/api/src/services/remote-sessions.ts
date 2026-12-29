import type { AuthenticatedRemote, RemoteFailure } from "../utils/integration-http-transport";
import { currentRemoteBinding } from "./provider-access";
import { readForDispatch } from "./remote-binding-credentials";
import type { RemoteBinding } from "./remote-service-binding";

// A live connection belongs to a single owner and grant. Retiring a policy
// aborts requests, body readers and pending connections for that generation.
const sessions = new WeakMap<
  object,
  { identity: string; controller: AbortController; remote: AuthenticatedRemote }
>();
const failures = new WeakMap<object, { key: string; generation: string; failure: RemoteFailure }>();

export function retireRemoteSession(owner: object) {
  const session = sessions.get(owner);
  sessions.delete(owner);
  session?.controller.abort();
}
export function retireRemoteSessions(bindings?: ReadonlyMap<object, RemoteBinding>) {
  if (bindings) for (const owner of bindings.keys()) retireRemoteSession(owner);
}
export function remoteFailure(owner: object, key: string, generation?: string) {
  const last = failures.get(owner);
  return last?.key === key && last.generation === generation ? last.failure : undefined;
}

export function authenticatedRemote(owner: object): AuthenticatedRemote | undefined {
  const binding = currentRemoteBinding(owner);
  if (binding?.spec.schemaVersion !== 2 || !binding.generation) return;
  const { bindingKey: key, generation, identity } = binding;
  const existing = sessions.get(owner);
  if (existing?.identity === identity) return existing.remote;
  retireRemoteSession(owner);
  const controller = new AbortController();
  const remote: AuthenticatedRemote = {
    origin: new URL(binding.base).origin,
    privateAddresses: binding.spec.privateAddresses,
    lifetime: controller.signal,
    credential: () => readForDispatch(key, generation),
    report(failure) {
      if (controller.signal.aborted) return;
      if (failure) failures.set(owner, { key, generation, failure });
      else failures.delete(owner);
    },
  };
  sessions.set(owner, { identity, controller, remote });
  return remote;
}
