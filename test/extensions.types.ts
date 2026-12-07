/** A theme that marks every color, so a test can see what got painted. */
export const painted = {
  fg: (color: string, text: string) => `<${color}>${text}`,
  bold: (text: string) => `<b>${text}`,
};

/** What a renderer returns: Pi's mocked `Text` keeps its string, OMP gets plain rows. */
export interface RenderedText {
  text?: string;
  render?(width: number): string[];
}

/**
 * Reads a rendered component the way a wide terminal shows it.
 *
 * @param rendered - What a renderer returned.
 * @param width - Cells the host gives it.
 * @returns {string} The rows joined by line breaks.
 */
export function drawnText(rendered: RenderedText, width = 1000): string {
  return rendered.text ?? rendered.render!(width).join("\n");
}

export interface RegisteredTool {
  name: string;
  description?: string;
  promptSnippet?: string;
  approval?: string;
  /** Pi orders these `(args, theme, context)`, OMP `(args, options, theme)`. */
  renderCall?: (args: Record<string, unknown>, second?: unknown, third?: unknown) => RenderedText;
  /** Pi runs it on the raw model arguments before validation. */
  prepareArguments?: (args: unknown) => unknown;
  /** Pi adds a fourth argument, the context that carries the failure flag. */
  renderResult?: (
    ...args: [result: unknown, options?: unknown, theme?: unknown, context?: unknown]
  ) => RenderedText;
  parameters: {
    required?: string[];
    properties?: {
      limit?: {
        maximum?: number;
      };
    };
    ir?: {
      props?: Array<{
        key?: string;
        opt?: boolean;
        val?: {
          max?: number;
        };
      }>;
    };
  };
}
