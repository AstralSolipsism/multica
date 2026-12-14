import { describe, expect, it } from "vitest";
import { parseWikiFrontmatter } from "./wiki-frontmatter";

describe("parseWikiFrontmatter", () => {
  it("parses ordered display properties, tags and aliases without exposing sync keys", () => {
    const source = "\uFEFF---\r\ntags: [\"#arch\", contract, arch]\r\naliases: Old name\r\nowner: [Ada, Lin]\r\npublished: true\r\nlabrastro_slug: secret\r\nnested:\r\n  key: value\r\n---\r\n# Body\r\n";
    const parsed = parseWikiFrontmatter(source);
    expect(parsed.body).toBe("# Body\r\n");
    expect(source.slice(parsed.bodyOffset)).toBe(parsed.body);
    expect(parsed.tags).toEqual(["arch", "contract"]);
    expect(parsed.aliases).toEqual(["Old name"]);
    expect(parsed.properties).toEqual([
      { key: "tags", values: ["arch", "contract"] },
      { key: "aliases", values: ["Old name"] },
      { key: "owner", values: ["Ada", "Lin"] },
      { key: "published", values: ["true"] },
    ]);
  });

  it.each([
    "\n---\ntags: [late]\n---\nbody",
    "---\ntags: [unclosed\n---\nbody",
    "---\ntags: [one]\ntags: [two]\n---\nbody",
    "---\nplain text\n---\nbody",
    "---\n- list\n---\nbody",
    "---\ntags: [no-close]\nbody",
  ])("leaves invalid or non-frontmatter sources untouched", (source) => {
    expect(parseWikiFrontmatter(source)).toMatchObject({ bodyOffset: 0, body: source });
  });

  it("splits only scalar tags and trims surrounding hashes like the Go parser", () => {
    expect(parseWikiFrontmatter("---\ntags: [\"release candidate\", \"#中文#\"]\n---\nBody").tags).toEqual(["release candidate", "中文"]);
    expect(parseWikiFrontmatter("---\ntags: \"#one, two three\"\n---\nBody").tags).toEqual(["one", "two", "three"]);
  });

  it("accepts only string aliases and tags", () => {
    const parsed = parseWikiFrontmatter("---\ntags: [2026, guide]\naliases: [2026, Guide]\n---\nBody");
    expect(parsed.tags).toEqual(["guide"]);
    expect(parsed.aliases).toEqual(["Guide"]);
  });

  it("does not treat later thematic breaks as frontmatter", () => {
    const source = "# Title\n\n---\ntags: [body]\n---\n";
    expect(parseWikiFrontmatter(source).body).toBe(source);
  });

  it("counts the closing line and multibyte text in the 64 KiB limit", () => {
    const header = "---\nx: " + "界".repeat(21841) + " \n---\n";
    expect(parseWikiFrontmatter(header + "body").body).toBe("body");
    expect(parseWikiFrontmatter(header.replace("x:", "xx:")).bodyOffset).toBe(0);
  });

  it("allows an empty mapping", () => {
    expect(parseWikiFrontmatter("---\n---\nbody").body).toBe("body");
  });
});
