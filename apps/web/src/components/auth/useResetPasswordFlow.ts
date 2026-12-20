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
): Promise<string | null> {
  try {
    const { error } = await authClient.resetPassword({ newPassword, token });
    if (error) return error.message ?? fallbackMessage;
    return null;
  } catch {
    return fallbackMessage;
  }
}

export function useResetPasswordFlow({
  token,
  errorParam,
  failedResetMessage,
  onClose,
}: UseResetPasswordFlowOptions) {
  const [newPassword, setNewPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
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
    const errorMessage = await submitPasswordReset(newPassword, token, failedResetMessage);
    if (!activeRef.current) return;
    setLoading(false);
    if (errorMessage !== null) {
      setSubmitError(errorMessage);
      return;
    }
    setSuccess(true);
    closeTimer.schedule(handleClose, 2000);
  };

  return {
    newPassword,
    setNewPassword,
    showPassword,
    toggleShowPassword: () => setShowPassword((prev) => !prev),
    loading,
    displayedError: submitError ?? errorParam,
    success,
    handleClose,
    handleSubmit,
  };
}
