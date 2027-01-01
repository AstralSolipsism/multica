"use client";

import type { ReactNode } from "react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@multica/ui/components/ui/collapsible";
import { ChevronRight } from "@multica/ui/icons";

export function DeliveryDisclosure({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="group flex w-full items-start gap-1 rounded-sm py-1 text-left hover:bg-muted focus-visible:outline-ring">
        <ChevronRight aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 transition-transform duration-200 ease-ui-out group-aria-expanded:rotate-90 motion-reduce:transition-none" />
        <span className="min-w-0">{label}</span>
      </CollapsibleTrigger>
      <CollapsibleContent>{children}</CollapsibleContent>
    </Collapsible>
  );
}
