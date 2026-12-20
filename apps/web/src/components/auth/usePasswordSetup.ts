"use client";

import { authClient } from "@openmapx/core";
import { useEffect, useRef, useState } from "react";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { accountError, unwrapAuthResult } from "@/lib/admin/accountAdmin";
import { browserAdminApiBase } from "@/lib/admin/browserAdminApiBase";

/**
 * Captures and scrubs the password-setup token from the browser URL, tracks
 * `hashchange` updates, and guards in-flight password resets against unmount,
 * API-origin changes, or token replacement.
 */
export function usePasswordSetup() {
  const { apiUrl } = useEnv();
  const initialOrigin = useRef(apiUrl);
  const capturedInitialLink = useRef(false);
  const owner = useRef({ mounted: false, apiUrl, token: {} });
  const [bound, setBound] = useState<{ apiUrl: string; token: string } | null>(null);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<"expired" | "failed" | null>(null);
  const [saved, setSaved] = useState(false);

  owner.current.apiUrl = apiUrl;

  useEffect(() => {
    owner.current.mounted = true;
    const capture = () => {
      owner.current.token = {};
      setPassword("");
      setConfirm("");
      setPending(false);
      setError(null);
      setSaved(false);
      const url = new URL(location.href);
      const token =
        new URLSearchParams(url.hash.slice(1)).get("token") ?? url.searchParams.get("token") ?? "";
      setBound({
        apiUrl: initialOrigin.current,
        token: /^[A-Za-z0-9_-]{16,256}$/.test(token) ? token : "",
      });
      history.replaceState(history.state, "", url.pathname);
    };
    // React development replay must not reread the URL we just scrubbed.
    if (!capturedInitialLink.current) {
      capturedInitialLink.current = true;
      capture();
    }
    window.addEventListener("hashchange", capture);
    return () => {
      owner.current.mounted = false;
      window.removeEventListener("hashchange", capture);
    };
  }, []);

  const changed = bound?.apiUrl !== apiUrl;
  const valid = !!bound?.token && !changed && password.length >= 8 && password === confirm;

  const save = async () => {
    if (!valid || pending || !bound) return;
    const origin = apiUrl;
    const tokenOwner = owner.current.token;
    setPending(true);
    setError(null);
    try {
      unwrapAuthResult(
        await authClient.resetPassword({
          newPassword: password,
          token: bound.token,
          fetchOptions: {
            baseURL: `${browserAdminApiBase(origin)}/api/auth`,
            credentials: "include",
          },
        }),
      );
      if (
        owner.current.mounted &&
        owner.current.apiUrl === origin &&
        owner.current.token === tokenOwner
      ) {
        setSaved(true);
        setPassword("");
        setConfirm("");
      }
    } catch (err) {
      if (
        owner.current.mounted &&
        owner.current.apiUrl === origin &&
        owner.current.token === tokenOwner
      ) {
        setError(accountError(err).code === "INVALID_TOKEN" ? "expired" : "failed");
      }
    } finally {
      if (
        owner.current.mounted &&
        owner.current.apiUrl === origin &&
        owner.current.token === tokenOwner
      ) {
        setPending(false);
      }
    }
  };

  return {
    bound,
    changed,
    confirm,
    error,
    password,
    pending,
    save,
    saved,
    setConfirm,
    setPassword,
    valid,
  };
}
