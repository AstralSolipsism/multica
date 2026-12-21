import { expect, it } from "vitest";
import { inspirationMediaPath } from "./labrastro-inspiration-api";

it("imports the inspiration API leaf without initializing the API singleton", () => {
  expect(inspirationMediaPath("a", "b", "c")).toBe(
    "/api/inspiration/items/a/b/media/c",
  );
});
