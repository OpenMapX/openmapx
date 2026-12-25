"use client";

import { useMobileRuntimeContext } from "@/lib/mobile/MobileRuntimeProvider";
import { onDemandView, useOnDemandView } from "@/lib/onDemandView";

const nativeIntakeView = onDemandView(() => import("./NativeIntake").then((m) => m.NativeIntake));

/** Handles content shared with the installed app. Browsers never fetch its code. */
export function NativeIntakeHandler() {
  const runtime = useMobileRuntimeContext();
  const enabled =
    runtime.state === "native-compatible" && runtime.handshake?.capabilities.nativeIntake === true;
  return enabled ? <NativeIntakeLoader /> : null;
}

/** Shared items wait in the app until this is loaded, so a failed fetch only delays them. */
function NativeIntakeLoader() {
  const { View } = useOnDemandView(nativeIntakeView);
  return View && <View />;
}
