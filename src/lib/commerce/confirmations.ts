/**
 * Single-use, cart-hashed order confirmation guardrails live in service.ts so
 * /mcp and /api/chat enforce identical logic on the exact same 8 tool handlers.
 */
export {
  computeCartHash,
  issueOrderConfirmation,
  commitOrderWithConfirmation,
} from "./service";
