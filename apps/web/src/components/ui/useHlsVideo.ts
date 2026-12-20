"use client";

import Hls from "hls.js";
import { type RefObject, useEffect } from "react";

/**
 * Attaches an HLS stream (via hls.js where supported) or direct media source to
 * a `<video>` element and tears down the hls.js instance on source change/unmount.
 */
export function useHlsVideo(videoRef: RefObject<HTMLVideoElement | null>, src: string): void {
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const isHls = src.includes(".m3u8");

    if (isHls && Hls.isSupported()) {
      const hls = new Hls({ enableWorker: false });
      hls.loadSource(src);
      hls.attachMedia(video);
      return () => {
        hls.destroy();
      };
    }

    // Safari has native HLS support, or it's a regular video URL
    video.src = src;
    return undefined;
  }, [videoRef, src]);
}
