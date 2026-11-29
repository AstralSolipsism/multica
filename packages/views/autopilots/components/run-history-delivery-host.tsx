"use client";

import { useState } from "react";
import type { MessageDelivery } from "@multica/core/types";
import { RunDeliveriesDialog } from "../../message-delivery/components/run-deliveries-dialog";
import { DeliveryDetailDialog } from "../../message-delivery/components/message-deliveries-section";

export function useRunHistoryDeliveryHost(autopilotId: string, canWrite: boolean) {
  const [openDelivery, setOpenDelivery] = useState<MessageDelivery | null>(null);
  const [runListId, setRunListId] = useState<string | null>(null);

  return {
    onOpenDelivery: setOpenDelivery,
    onOpenRunDeliveries: setRunListId,
    dialogs: (
      <>
        {openDelivery && (
          <DeliveryDetailDialog
            open
            onOpenChange={(open) => {
              if (!open) setOpenDelivery(null);
            }}
            autopilotId={openDelivery.autopilot_id}
            delivery={openDelivery}
            canWrite={canWrite}
          />
        )}
        {runListId && (
          <RunDeliveriesDialog
            open
            onOpenChange={(open) => {
              if (!open) setRunListId(null);
            }}
            autopilotId={autopilotId}
            runId={runListId}
            onOpenDelivery={(delivery) => {
              setRunListId(null);
              setOpenDelivery(delivery);
            }}
          />
        )}
      </>
    ),
  };
}
