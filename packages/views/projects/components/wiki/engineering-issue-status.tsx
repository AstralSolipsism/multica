"use client";

import { createContext, useContext, type ComponentType } from "react";

type Props = { wsId: string; status: string; category?: string };

export const EngineeringStatusContext = createContext<ComponentType<Props>>(({ status }) => <>{status}</>);

export function EngineeringIssueStatus(props: Props) {
  const Status = useContext(EngineeringStatusContext);
  return <Status {...props} />;
}
