"use client";

import { useRef } from "react";
import { useHlsVideo } from "./useHlsVideo";

interface HlsVideoProps {
  src: string;
  autoPlay?: boolean;
  muted?: boolean;
  controls?: boolean;
  loop?: boolean;
  style?: React.CSSProperties;
  className?: string;
}

export function HlsVideo({
  src,
  autoPlay = true,
  muted = true,
  controls = true,
  loop = false,
  style,
  className,
}: HlsVideoProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  useHlsVideo(videoRef, src);

  return (
    <video
      ref={videoRef}
      autoPlay={autoPlay}
      muted={muted}
      controls={controls}
      loop={loop}
      playsInline
      style={style}
      className={className}
    />
  );
}
