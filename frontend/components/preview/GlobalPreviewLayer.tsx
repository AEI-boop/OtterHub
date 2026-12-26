"use client";

import dynamic from "next/dynamic";
import { usePreviewStore } from "@/stores/preview-store";

const GlobalAudioPlayer = dynamic(
  () => import("./GlobalAudioPlayer").then((m) => m.GlobalAudioPlayer),
  { ssr: false }
);
const GlobalVideoPlayer = dynamic(
  () => import("./GlobalVideoPlayer").then((m) => m.GlobalVideoPlayer),
  { ssr: false }
);
const GlobalTextReader = dynamic(
  () => import("./GlobalTextReader").then((m) => m.GlobalTextReader),
  { ssr: false }
);

export function GlobalPreviewLayer() {
  const hasAudio = usePreviewStore((s) => Boolean(s.audio));
  const hasVideo = usePreviewStore((s) => Boolean(s.video));
  const hasText = usePreviewStore((s) => Boolean(s.text));

  if (!hasAudio && !hasVideo && !hasText) return null;

  return (
    <>
      {hasAudio && <GlobalAudioPlayer />}
      {hasVideo && <GlobalVideoPlayer />}
      {hasText && <GlobalTextReader />}
    </>
  );
}
