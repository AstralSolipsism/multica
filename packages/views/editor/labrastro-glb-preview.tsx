"use client";

import { lazy, Suspense, type ComponentProps } from "react";

const LazyGlbViewer = lazy(() => import("./labrastro-glb-viewer"));

export type LabrastroGlbPreviewProps = ComponentProps<typeof LazyGlbViewer>;

export function LabrastroGlbPreview(props: LabrastroGlbPreviewProps) {
  return (
    <Suspense fallback={props.loading}>
      <LazyGlbViewer {...props} />
    </Suspense>
  );
}
