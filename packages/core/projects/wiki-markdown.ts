import type { Literal as MdastLiteral } from "mdast";
import { fromMarkdown, type Extension } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";
import type { State, Tokenizer } from "micromark-util-types";

declare module "micromark-util-types" {
  interface TokenTypeMap {
    wikiReference: "wikiReference";
  }
}

declare module "mdast" {
  interface RootContentMap {
    wikiLink: MdastLiteral & { type: "wikiLink" };
    wikiEmbed: MdastLiteral & { type: "wikiEmbed" };
  }
  interface PhrasingContentMap {
    wikiLink: RootContentMap["wikiLink"];
    wikiEmbed: RootContentMap["wikiEmbed"];
  }
}

// GFM has already bounded the inline stream to one cell. On failure give
// Markdown its original input back, including ordinary link/image openers.
const tokenize: Tokenizer = function (effects, ok, nok) {
  const bang = 33, open = 91, close = 93;
  const start: State = (code) => {
    effects.enter("wikiReference");
    effects.consume(code);
    return code === bang ? first : second;
  };
  const first: State = (code) => {
    if (code !== open) return nok(code);
    effects.consume(code);
    return second;
  };
  const second: State = (code) => {
    if (code !== open) return nok(code);
    effects.consume(code);
    return body;
  };
  let empty = true;
  const body: State = (code) => {
    // Micromark encodes CR, LF and CRLF as -5, -4 and -3.
    if (code === null || code <= -3 || code === open) return nok(code);
    if (code === close && empty) return nok(code);
    effects.consume(code);
    empty = false;
    return code === close ? end : body;
  };
  const end: State = (code) => {
    if (code !== close) return nok(code);
    effects.consume(code);
    effects.exit("wikiReference");
    return ok;
  };
  return start;
};

export const wikiSyntax = { text: { 33: { tokenize }, 91: { tokenize } } };

// Keep source positions untouched. Only the lookup key loses table escapes.
export function normalizeWikiLinkRaw(raw: string): string {
  let value = "", start = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "\\" && raw[i + 1] === "|") {
      value += raw.slice(start, i);
      start = ++i;
    }
  }
  return start ? value + raw.slice(start) : raw;
}

export const wikiFromMarkdown: Extension = {
  enter: {
    wikiReference(token) {
      const source = this.sliceSerialize(token);
      if (this.stack.some((node) => node.type === "link" || node.type === "image")) {
        this.enter({ type: "text", value: source }, token);
        return;
      }
      const embed = source[0] === "!";
      const value = normalizeWikiLinkRaw(source.slice(embed ? 3 : 2, -2));
      this.enter({ type: embed ? "wikiEmbed" : "wikiLink", value }, token);
    },
  },
  exit: { wikiReference(token) { this.exit(token); } },
};

export function parseWikiMarkdown(source: string) {
  return fromMarkdown(source, {
    extensions: [gfmTable(), wikiSyntax],
    mdastExtensions: [gfmTableFromMarkdown(), wikiFromMarkdown],
  });
}
