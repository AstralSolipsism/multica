"use client";

import { useEffect, useRef } from "react";
import { RichFenceBlock } from "../../../rich-content/rich-code-block";

/**
 * Wiki-only wheel adapter over the shared Mermaid leaf. The existing leaf owns
 * rendering, drag-to-pan, reset, fullscreen and its accessible zoom buttons;
 * this adds document-local wheel zoom without forking that renderer.
 */
export function WikiMermaidBlock({ body, title }: { body: string; title?: string | null }) {
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      if (!event.deltaY) return;
      const controls = root.querySelectorAll<HTMLButtonElement>(".mermaid-diagram-zoom button");
      const button = event.deltaY < 0 ? controls[1] : controls[0];
      if (!button || button.disabled) return;
      event.preventDefault();
      button.click();
    };
    root.addEventListener("wheel", wheel, { passive: false });
    return () => root.removeEventListener("wheel", wheel);
  }, []);
  return <div ref={rootRef} data-wiki-mermaid><RichFenceBlock language="mermaid" body={body} title={title} /></div>;
}
