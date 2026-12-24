"use client";

import { authClient } from "@openmapx/core";
import { useEffect, useRef, useState } from "react";
import { useManagedTimeout } from "@/hooks/useTimers";

interface UseResetPasswordFlowOptions {
  token: string | null;
  errorParam: string | null;
  failedResetMessage: string;
  onClose: () => void;
}

/**
 * Isolated state and fenced submission lifecycle for a single password-reset
 * token flow. Mount inside a component keyed by `flowKey` so switching reset
 * tokens disposes prior state, cancels any pending redirect timer, and ignores
 * late responses from superseded requests.
 */
async function submitPasswordReset(
  newPassword: string,
  token: string,
  fallbackMessage: string,
): Promise<{ message: string; invalid: boolean } | null> {
  try {
    const { error } = await authClient.resetPassword({ newPassword, token });
    if (error)
      return {
        message: error.message || fallbackMessage,
        invalid: error.code === "INVALID_TOKEN" || error.code === "TOKEN_EXPIRED",
      };
    return null;
  } catch {
    return { message: fallbackMessage, invalid: false };
  }
}

export function useResetPasswordFlow({
  token,
  errorParam,
  failedResetMessage,
  onClose,
}: UseResetPasswordFlowOptions) {
  const [newPassword, setNewPassword] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [loading, setLoading] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const closeTimer = useManagedTimeout();
  const activeRef = useRef(true);

  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);

  const handleClose = () => {
    closeTimer.cancel();
    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setLoading(true);
    setSubmitError(null);
    const failure = await submitPasswordReset(newPassword, token, failedResetMessage);
    if (!activeRef.current) return;
    setLoading(false);
    if (failure) {
      setInvalid(failure.invalid);
      setSubmitError(failure.message);
      return;
    }
    setSuccess(true);
    closeTimer.schedule(handleClose, 2000);
  };

  return {
    newPassword,
    setNewPassword,
    invalidLink: invalid || !token || errorParam === "INVALID_TOKEN",
    loading,
    displayedError: submitError,
    success,
    handleClose,
    handleSubmit,
  };
}
