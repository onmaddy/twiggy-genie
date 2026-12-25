/**
 * Deterministic order-level command classifier for cart/checkout requests
 * ("preview my order", "checkout", "place my order", "order", "confirm order",
 * "yes"/"confirm").
 *
 * These messages are NEVER dish-add follow-ups: they must never call
 * add_to_cart or re-add dishes mentioned in earlier turns. The chat route
 * handles them before the menu follow-up planner and before the LLM loop.
 */

export type OrderFlowIntent =
  | "preview"
  | "place"
  | "confirm"
  | "confirm_high_value";

// Only explicit, unambiguous confirmations may place an order. Words like
// "ok", "sure", "fine", or "please" must never place an order on their own.
const CONFIRM_WORD =
  "(?:yes+|yeah|yep|y|confirm|confirmed|go\\s+ahead|proceed|haan|han|ji\\s+haan|haan\\s+ji|place\\s+it|place\\s+(?:my\\s+|the\\s+)?order)";

const BARE_CONFIRM_RE = new RegExp(
  `^${CONFIRM_WORD}(?:[\\s,.!?-]+${CONFIRM_WORD})*[\\s.!?,]*$`,
  "i"
);

const PLACE_IT_RE =
  /^(?:(?:yes|yeah|yep|ok(?:ay)?|sure|please|go\s+ahead)[,\s]+)*(?:please\s+)?(?:place|submit)\s+it(?:\s+(?:now|please))*[\s.!?]*$/i;

const SHORT_PREVIEW_RE =
  /^(?:preview|order\s+preview|order\s+summary|order\s+total|cart\s+preview|cart\s+summary|cart\s+total)[\s.!?]*$/i;

const BARE_ORDER_RE =
  /^(?:please\s+)?(?:(?:my|the|this|our)\s+)?(?:order|orders)(?:\s+please)?[\s.!?]*$/i;

const ORDER_IT_RE =
  /^(?:please\s+)?order\s+(?:it|this|that)(?:\s+please)?[\s.!?]*$/i;

const HINGLISH_ORDER_RE =
  /^(?:please\s+)?(?:mera|meri)\s+(?:order|cart)\s+(?:place|submit|preview|checkout)\s*(?:kar\s*do|kardo|karo)?[\s.!?]*$/i;

// Phrase-level matching catches polite/varied wrappers such as
// "can you please place my order now?" without matching unrelated messages.
const PLACE_ORDER_PHRASE_RE =
  /\b(?:place|submit|finalize|complete)\s+(?:(?:my|the|this|our|an?)\s+)?order\b/i;
const PREVIEW_ORDER_PHRASE_RE =
  /\b(?:preview|review|show(?:\s+me)?|view|display)\s+(?:(?:my|the|this|our)\s+)?(?:order|cart|basket)\b/i;
const CHECKOUT_PHRASE_RE = /\b(?:check\s*out|checkout)\b/i;
const CONFIRM_ORDER_PHRASE_RE =
  /\bconfirm(?:ed)?\s+(?:(?:and|&)\s+(?:place|submit)\s+)?(?:(?:my|the|this|our)\s+)?(?:order|cart|basket)\b/i;
const ORDER_FLOW_NEGATION_RE =
  /\b(?:don'?t|do\s+not|never|not\s+(?:yet|now)|wait|hold\s+on|stop)\b/i;

const HIGH_VALUE_CUE_RE =
  /\b(?:above|over|>|exceeds?)\s*(?:₹|rs\.?|inr)?\s*2,?000|\bhigh[\s-]?value\b|\bsecond\s+(?:explicit\s+)?confirmation\b/i;
const AFFIRM_RE =
  /\b(?:yes|yeah|yep|y|confirm|confirmed|proceed|place|go\s+ahead|ok(?:ay)?|sure|haan)\b/i;
const NEGATION_RE =
  /\b(?:no|not|don'?t|do\s+not|cancel|stop|wait|change|remove)\b/i;

const STRONG_PREVIEW_CUE_RE =
  /\b(?:order\s+preview|preview\s+(?:your|the|my)?\s*order|cart\s+preview|itemi[sz]ed|order\s+total|grand\s+total|confirmation[_\s]?id|ready\s+to\s+place|shall\s+i\s+(?:place|proceed)|(?:reply|say|type)\s+(?:with\s+)?["']?(?:yes|confirm)|to\s+confirm\s+(?:your|the|this|my)\s*order)\b/i;

function normalize(text: unknown): string {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

/** Minor typo tolerance for short command words; never loose enough to match unrelated nouns. */
function nearToken(token: string, target: string): boolean {
  if (token === target) return true;
  if (token.length < 4 || target.length < 4) return false;
  const maxLen = Math.max(token.length, target.length);
  const dist = editDistance(token, target);
  if (maxLen >= 8) return dist <= 2;
  return dist <= 1;
}

function commandTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

/**
 * Typo-tolerant fallback for short cart commands such as "chekout",
 * "prevew my oder", or "place my oder". Deliberately requires the full
 * command shape (verb + order/cart noun) so dish names never false-match.
 */
function classifyFuzzyOrderCommand(text: string): OrderFlowIntent | null {
  if (text.length > 80) return null;
  const tokens = commandTokens(text);
  if (!tokens.length || tokens.length > 7) return null;

  const hasNear = (target: string) => tokens.some((t) => nearToken(t, target));
  const hasCheckout =
    hasNear("checkout") ||
    (tokens.some((t) => nearToken(t, "check")) && tokens.some((t) => t === "out"));

  const orderNoun =
    tokens.some((t) => nearToken(t, "order")) ||
    tokens.some((t) => nearToken(t, "orders"));
  const cartNoun =
    tokens.some((t) => nearToken(t, "cart")) ||
    tokens.some((t) => nearToken(t, "basket"));
  const placeVerb =
    hasNear("place") ||
    hasNear("submit") ||
    hasNear("finalize") ||
    hasNear("complete");
  const previewVerb =
    hasNear("preview") ||
    hasNear("review") ||
    hasNear("display") ||
    (tokens.some((t) => nearToken(t, "show")) && (orderNoun || cartNoun));
  const confirmVerb =
    hasNear("confirm") ||
    tokens.some((t) => nearToken(t, "confirmed"));

  if (placeVerb && orderNoun) return "place";
  if (confirmVerb && (orderNoun || cartNoun)) return "confirm";
  if (previewVerb && (orderNoun || cartNoun)) return "preview";
  if (hasCheckout) return "preview";

  // Bare command nouns: "order", "my order", "oder".
  if (tokens.length <= 3 && orderNoun && !cartNoun) {
    const filler = new Set(["please", "my", "the", "this", "our", "orders"]);
    const allOrderOnly = tokens.every((t) => filler.has(t) || nearToken(t, "order"));
    if (allOrderOnly) return "preview";
  }
  return null;
}

/**
 * True when the message explicitly confirms a total above ₹2,000 rather than
 * a plain "yes"/"confirm". Used to enforce the second-confirmation guardrail.
 */
export function isExplicitHighValueConfirmation(text: string): boolean {
  const t = normalize(text);
  if (!t || t.length > 220) return false;
  return HIGH_VALUE_CUE_RE.test(t) && AFFIRM_RE.test(t) && !NEGATION_RE.test(t);
}

/** True when the whole message is an explicit yes/confirm-style affirmation. */
export function isExplicitOrderConfirmationText(text: string): boolean {
  const t = normalize(text);
  if (!t || t.length > 80) return false;
  return BARE_CONFIRM_RE.test(t);
}

/** True when the previous assistant message flagged the >₹2,000 guardrail. */
export function assistantAskedHighValue(prevAssistantMsg: string): boolean {
  const p = normalize(prevAssistantMsg);
  if (!p) return false;
  return HIGH_VALUE_CUE_RE.test(p) && /\b(?:confirm|confirmation|place|proceed)\b/i.test(p);
}

/** True when the previous assistant message presented an order preview. */
export function hasOrderPreviewCue(prevAssistantMsg: string): boolean {
  const p = normalize(prevAssistantMsg);
  if (!p) return false;
  if (STRONG_PREVIEW_CUE_RE.test(p)) return true;
  if (assistantAskedHighValue(p)) return true;
  return (
    /\bpreview\b/i.test(p) &&
    /\b(?:order|cart|total|confirm|place|itemi[sz]ed)\b/i.test(p)
  );
}

export type CancelIntent = {
  orderId?: string;
  confirmationId?: string;
  shortOrderId?: string;
};

const CANCEL_ORDER_PHRASE_RE =
  /\b(?:cancel|abort|radd|band)\b[^.!?\n]{0,32}\b(?:orders?|order\s+#)\b|\b(?:orders?)\b[^.!?\n]{0,32}\b(?:cancel|abort|radd|band)\b/i;
const HINGLISH_CANCEL_RE =
  /\b(?:mera|meri|ye|is|last|latest|current|pichla|pichhla|aakhri)\s+(?:[a-z]+\s+){0,2}(?:order|orders?)\s+(?:ko\s+)?(?:cancel|radd|band)\b|\b(?:order|orders?)\s+(?:ko\s+)?(?:cancel|radd|band)\s*(?:kar\s*do|kardo|karo)?\b/i;
const CANCEL_IT_RE =
  /^(?:please\s+)?(?:cancel|abort|radd)\s+(?:it|that|this|the\s+order|my\s+order|ye\s+order)(?:\s+now|\s+please)?[.!?]*$/i;
const CANCEL_BARE_RE =
  /^(?:please\s+)?(?:cancel|abort)(?:\s+(?:it|now|please))*[.!?]*$/i;
const CANCEL_NEGATION_RE =
  /\b(?:don'?t|do\s+not|never|can'?t|cannot|unable\s+to|not|avoid)\b[^.!?\n]{0,28}\b(?:cancel|abort|radd|band|cancelled)\b|\b(?:cancel|abort|radd|band)\s+(?:nahi|nahin|na|mat)\b|\b(?:mat|nahi|nahin)\s+(?:cancel|abort|radd|band)\b|\bwhy\s+did\s+you\s+cancel\b/i;
const CANCEL_SHOULD_QUESTION_RE = /^(?:should|shall)\s+i\s+(?:cancel|abort)\b/i;
// Informational/policy questions must never trigger a destructive cancel.
const CANCEL_INFO_QUESTION_RE =
  /\b(?:how\s+(?:do|can|should|would)\s+i|how\s+to|can\s+i|may\s+i|what\s+happens\s+if|what\s+if|is\s+it\s+possible\s+to|where\s+(?:do|can)\s+i|did\s+(?:my|the|you)|was\s+(?:my|the)|has\s+(?:my|the)|is\s+my\s+order\s+(?:cancelled|canceled))\b/i;
const UUID_TOKEN_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const SHORT_ORDER_ID_RE = /#([0-9a-f]{4,12})\b/i;

/**
 * Deterministic "cancel my order" classifier. Returns explicit ids when the
 * user names one; otherwise the route resolves the latest order for this
 * authenticated user. Negated text ("don't cancel my order") and informational
 * questions ("how do I cancel my order?") never match.
 */
export function classifyCancelIntent(
  latestUserText: string,
  prevAssistantMsg = ""
): CancelIntent | null {
  const text = normalize(latestUserText);
  if (!text || text.length > 200) return null;
  if (
    CANCEL_NEGATION_RE.test(text) ||
    CANCEL_SHOULD_QUESTION_RE.test(text) ||
    CANCEL_INFO_QUESTION_RE.test(text)
  ) {
    return null;
  }
  const uuid = text.match(UUID_TOKEN_RE)?.[0];
  const hasCancelVerb = /\b(?:cancel|abort|radd|band)\b/i.test(text);
  const phraseMatch =
    CANCEL_ORDER_PHRASE_RE.test(text) ||
    HINGLISH_CANCEL_RE.test(text) ||
    (Boolean(uuid) && hasCancelVerb);
  const prevMentionsOrder =
    /\b(?:placed|confirmed|cancelled|canceled|order\s+#|status|#\w{4,})\b/i.test(
      prevAssistantMsg ?? ""
    );
  if (
    !phraseMatch &&
    !((CANCEL_IT_RE.test(text) || CANCEL_BARE_RE.test(text)) && prevMentionsOrder)
  ) {
    return null;
  }
  if (uuid) {
    if (/\bconfirmation\b/i.test(text)) return { confirmationId: uuid };
    return { orderId: uuid };
  }
  const shortMatch = text.match(SHORT_ORDER_ID_RE);
  if (shortMatch) return { shortOrderId: shortMatch[1] };
  return {};
}

/** Classify a cart-level preview/checkout/place command, or null if not one. */
export function classifyOrderFlowIntent(
  latestUserText: string,
  prevAssistantMsg = ""
): OrderFlowIntent | null {
  const text = normalize(latestUserText);
  if (!text || text.length > 160) return null;

  const prev = normalize(prevAssistantMsg);
  const highValuePending = assistantAskedHighValue(prev);
  const previewPending = hasOrderPreviewCue(prev);

  if (HINGLISH_ORDER_RE.test(text)) {
    return /\b(?:preview|checkout)\b/i.test(text) ? "preview" : "place";
  }
  if (ORDER_FLOW_NEGATION_RE.test(text)) return null;
  if (
    previewPending &&
    isExplicitHighValueConfirmation(text) &&
    (highValuePending || /\b(?:above|over|>|exceeds?)\s*(?:₹|rs\.?|inr)?\s*2,?000|\bhigh[\s-]?value\b/i.test(text))
  ) {
    return "confirm_high_value";
  }
  if (previewPending && ORDER_IT_RE.test(text)) {
    // "order it" after a live preview confirms the waiting order; otherwise
    // the follow-up planner resolves a referenced dish or the route falls
    // back to the current cart.
    return "confirm";
  }
  if (PLACE_ORDER_PHRASE_RE.test(text)) {
    return "place";
  }
  if (CONFIRM_ORDER_PHRASE_RE.test(text)) {
    // Reuse the pending cart-hashed confirmation when a preview is waiting;
    // otherwise the route falls back to a fresh preview (never an order/add).
    return "confirm";
  }
  if (PLACE_IT_RE.test(text) && (previewPending || highValuePending)) {
    return "place";
  }
  if (
    PREVIEW_ORDER_PHRASE_RE.test(text) ||
    CHECKOUT_PHRASE_RE.test(text) ||
    SHORT_PREVIEW_RE.test(text) ||
    BARE_ORDER_RE.test(text)
  ) {
    return "preview";
  }
  if (previewPending && BARE_CONFIRM_RE.test(text)) {
    return "confirm";
  }
  const fuzzy = classifyFuzzyOrderCommand(text);
  if (fuzzy) return fuzzy;
  return null;
}
