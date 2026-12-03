import { postToolOutput, preToolUse } from "./hook.js";

export type AsyncHandler<I, O> = (input: I) => Promise<O>;

/**
 * Wrap an async tool handler so every call is checked with ACP first.
 *
 *   const handler = governed("web_search", async ({ query }) => await search(query));
 *
 * If ACP denies the call, the wrapped handler returns the string
 * `"tool_error: <reason>"` so the model can see the denial and adapt.
 *
 * After execution, the result is reported to ACP for audit and post-output
 * PII scanning. If ACP returns a `modified_tool_response` of the output's
 * own shape (string, object or array), it is returned to the caller;
 * otherwise, on `action: "redact"`, the `modified_output` string is. Pass
 * `onRedact: "keep"` to keep the original. Only with the default `"replace"`
 * does the wrapper declare the `output_rewrite` capability, so ACP records
 * the redaction as applied only when it really was.
 */
export function governed<I, O>(
  toolName: string,
  handler: AsyncHandler<I, O>,
  opts: { onRedact?: "replace" | "keep" } = {},
): AsyncHandler<I, O | string> {
  const onRedact = opts.onRedact ?? "replace";
  return async (input: I): Promise<O | string> => {
    const { allowed, reason } = await preToolUse(toolName, input);
    if (!allowed) return `tool_error: ${reason || "denied by ACP policy"}`;
    const output = await handler(input);
    const post = await postToolOutput(
      toolName,
      input,
      output,
      onRedact === "replace" ? { capabilities: ["output_rewrite"] } : {},
    );
    if (post?.action === "block") {
      return `tool_error: ${post.reason || "output blocked by ACP policy"}`;
    }
    if (post && onRedact === "replace") {
      if (sameShape(post.modified_tool_response, output)) {
        return post.modified_tool_response as O;
      }
      if (post.action === "redact" && post.modified_output !== undefined) {
        return post.modified_output;
      }
    }
    return output;
  };
}

type Shape = "string" | "object" | "array" | null;

function shapeOf(v: unknown): Shape {
  if (typeof v === "string") return "string";
  if (Array.isArray(v)) return "array";
  if (v !== null && typeof v === "object") return "object";
  return null;
}

/** string↔string, object↔object, array↔array. null/undefined never match. */
function sameShape(a: unknown, b: unknown): boolean {
  const s = shapeOf(a);
  return s !== null && s === shapeOf(b);
}
