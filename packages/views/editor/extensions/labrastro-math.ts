import { mergeAttributes } from "@tiptap/core";
import { createInlineMathTokenizer, parseInlineMath } from "./inline-math-tokenizer";
import { renderInlineMath } from "./math-markdown";
import { BlockMathSchema, InlineMathSchema } from "../schema/math";

export function withLabrastroInlineMath() {
  return InlineMathSchema.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      delimiter: {
        default: "$",
        rendered: false,
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'span[data-type="inline-math"]',
        getAttrs: (el) => ({
          expression: (el as HTMLElement).getAttribute("data-expression") ?? "",
          delimiter: (el as HTMLElement).getAttribute("data-delimiter") === "$$" ? "$$" : "$",
        }),
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, {
        "data-type": "inline-math",
        "data-expression": node.attrs.expression,
        "data-delimiter": node.attrs.delimiter,
      }),
      node.attrs.expression,
    ];
  },

  // Loading/pasting Markdown converts formulas; typing has no input rule.
  markdownTokenizer: createInlineMathTokenizer(),
  parseMarkdown: parseInlineMath,
  renderMarkdown: renderInlineMath,
  });
}

export function withLabrastroBlockMath() {
  return BlockMathSchema.extend({
  markdownTokenizer: {
    name: "blockMath",
    level: "block" as const,
    start(src: string) {
      // Marked calls start with src.slice(1). A match at offset zero may
      // actually be mid-paragraph (q$$x$$); only interrupt at a real newline.
      const match = /\n(?=\$\$[ \t]*\r?\n)/.exec(src);
      return match ? match.index + 1 : -1;
    },
    tokenize(src: string) {
      if (!src.startsWith("$$")) return undefined;
      const match = src.match(/^\$\$[ \t]*\r?\n([\s\S]+?)\r?\n\$\$(?:\r?\n|$)/);
      if (!match) return undefined;
      return {
        type: "blockMath",
        raw: match[0],
        attributes: { expression: match[1] ?? "" },
      };
    },
  },
  });
}
