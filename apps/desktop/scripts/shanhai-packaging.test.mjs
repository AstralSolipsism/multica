// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = [resolve("."), resolve("apps/desktop")].find((path) =>
  existsSync(join(path, "electron-builder.yml")),
);
const require = createRequire(join(root, "package.json"));
const builderRequire = createRequire(require.resolve("electron-builder"));
const { AppInfo } = builderRequire("app-builder-lib/out/appInfo");
const { getConfig } = builderRequire("app-builder-lib/out/util/config/config");
const { getWindowsInstallationDirName } = builderRequire("app-builder-lib/out/targets/targetUtil");
const { deepAssign } = builderRequire("builder-util");

describe("Shanhai Windows installation identity", () => {
  it("preserves shanhai-desktop when package.mjs overrides the version", async () => {
    const config = await getConfig(root, null, { extraMetadata: { version: "1.2.3" } });
    const sourceMetadata = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const main = readFileSync(join(root, "src/main/index.ts"), "utf8");
    expect(sourceMetadata.name).toBe("@multica/desktop");
    expect(config.appId).toBe("com.outlune.shanhai.client");
    expect(config.extraMetadata).toEqual({ name: "shanhai-desktop", version: "1.2.3" });
    expect(config.extraMetadata.name).toMatch(/^[\x20-\x7E]+$/);
    expect(config.extraMetadata.name).not.toContain("@multica");
    expect(main).toContain(`is.dev ? "com.outlune.shanhai.dev" : "${config.appId}"`);
    expect(main).toContain('app.setPath("userData", join(app.getPath("appData"), "山海"));');
    const metadata = deepAssign({ ...sourceMetadata }, config.extraMetadata);
    const appInfo = new AppInfo({ metadata, config }, null);
    expect(metadata).toMatchObject({ name: "shanhai-desktop", productName: "山海" });
    expect(appInfo.sanitizedName).toBe("shanhai-desktop");
    expect(appInfo.updaterCacheDirName).toBe("shanhai-desktop-updater");
    expect(getWindowsInstallationDirName(appInfo, false)).toBe("shanhai-desktop");
  });
});
