// @vitest-environment node
import { describe, expect, it } from "vitest";
import { loadRuntimeConfig } from "./runtime-config-loader";

describe("loadRuntimeConfig", () => {
  it("uses dev env during electron-vite dev", async () => {
    await expect(
      loadRuntimeConfig({
        isDev: true,
        env: {
          apiUrl: "http://localhost:8080",
          wsUrl: "ws://localhost:8080/ws",
          appUrl: "http://localhost:3000",
        },
      }),
    ).resolves.toEqual({
      ok: true,
      config: {
        schemaVersion: 1,
        apiUrl: "http://localhost:8080",
        wsUrl: "ws://localhost:8080/ws",
        appUrl: "http://localhost:3000",
      },
    });
  });

  it("always uses the isolated cloud defaults in production", async () => {
    await expect(
      loadRuntimeConfig({
        isDev: false,
        env: { apiUrl: "https://ignored.example.com" },
      }),
    ).resolves.toEqual({
      ok: true,
      config: {
        schemaVersion: 1,
        apiUrl: "https://multica.outlune.com",
        wsUrl: "wss://multica.outlune.com/ws",
        appUrl: "https://multica.outlune.com",
      },
    });
  });
});
