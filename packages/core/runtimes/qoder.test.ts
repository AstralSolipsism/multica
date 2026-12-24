// @vitest-environment node
import { QueryClient } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { qoderKey, qoderOptions } from "./qoder";
import { parseQoderConnection } from "./qoder-schema";

it("polls only while Qoder is available", () => {
  const client = new QueryClient();
  const options = qoderOptions("ws");
  const query = client.getQueryCache().build(client, { queryKey: qoderKey("ws"), queryFn: options.queryFn });
  const interval = options.refetchInterval;
  if (typeof interval !== "function") throw new Error("Expected adaptive polling");
  expect(interval(query)).toBe(false);
  for (const available of [true, false]) {
    client.setQueryData(options.queryKey, parseQoderConnection({ available }));
    expect(interval(query)).toBe(available ? 5000 : false);
  }
});
