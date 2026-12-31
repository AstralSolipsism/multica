import { fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderWithI18n } from "../test/i18n";
import { AccountMenu } from "./account-menu";
import { DOWNLOAD_URL } from "./help-links";

vi.mock("../auth", () => ({ useLogout: () => vi.fn() }));
vi.mock("@multica/core/workspace/avatar-url", () => ({ resolvePublicFileUrl: () => undefined }));
vi.mock("../common/use-language-switch", () => ({
  useLanguageSwitch: () => ({ currentLocale: "en", options: [] }),
}));
vi.mock("@multica/core/auth", () => ({ useAuthStore: () => ({ id: "user-1", name: "Lin" }) }));
vi.mock("../navigation", () => ({ AppLink: "a" }));
vi.mock("@multica/core/paths", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multica/core/paths")>();
  return { ...actual, useWorkspacePaths: () => actual.paths.workspace("acme"), useProjectWorkbenchEnabled: () => false };
});

afterEach(() => { vi.unstubAllGlobals(); });

it.each(["web", "desktop"])("omits retired docs, changelog, and Discord links on %s", async (shell) => {
  if (shell === "desktop") vi.stubGlobal("desktopAPI", { pickDirectory: vi.fn() });
  renderWithI18n(<AccountMenu />);
  fireEvent.click(screen.getByRole("button", { name: "Account" }));

  const menu = await screen.findByRole("menu");
  expect(menu).toHaveTextContent("Profile");
  const links = Array.from(menu.querySelectorAll<HTMLAnchorElement>("a[href]"));
  const external = links.filter((a) => a.origin !== location.origin).map((a) => a.href);
  expect(external).toEqual(shell === "web" ? [DOWNLOAD_URL] : []);
  expect(menu.querySelector('[role="group"]:empty')).toBeNull();
});
