import { authClient, sessionOwner } from "@openmapx/core";

type Account = Parameters<typeof sessionOwner>[0] & { isRefetching?: boolean };

/** The account as the auth client knows it by now; React may not have rendered a change yet. */
export function currentAccount(): Account | undefined {
  return authClient.$store.atoms.session?.value;
}

/**
 * Who may see the trip kept in this browser: an account, null for a visitor
 * without one, or undefined while that is not settled. The auth client retains
 * the previous account while it asks again and after it could not.
 */
export function settledOwner(account = currentAccount()): string | null | undefined {
  if (!account || account.isPending || account.isRefetching || account.error) return undefined;
  return sessionOwner(account);
}

/** Who is signed in, as soon as it is known: an account, or null for nobody. */
export function knownOwner(): Promise<string | null> {
  return new Promise((resolve) => {
    const tell = () => {
      const owner = sessionOwner(currentAccount() ?? { isPending: true });
      if (owner === undefined) return;
      stop?.();
      resolve(owner);
    };
    const stop = authClient.$store.atoms.session?.listen(tell);
    tell();
  });
}
