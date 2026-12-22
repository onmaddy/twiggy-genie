---
name: Twiggy Genie
version: 1.0.0
mode: light-only-warm-modern
stack: Next.js App Router, Tailwind CSS v4, shadcn/ui, Vercel AI Elements, Lucide React
colors:
  bg-canvas: "#FAF8F5"
  bg-surface: "#FFFFFF"
  bg-subtle: "#F3EFEA"
  bg-accent-tint: "#FFF2EB"
  border-subtle: "#E6DFD7"
  border-strong: "#CFC5BA"
  text-primary: "#1C1917"
  text-secondary: "#524B44"
  text-muted: "#6B635B"
  brand-primary: "#CC3D00"
  brand-hover: "#AD3300"
  brand-text: "#B83600"
  brand-glow: "#FF5200"
  veg-green: "#15803D"
  veg-tint: "#ECFDF3"
  nonveg-brown: "#8C3B1A"
  nonveg-tint: "#FDF2ED"
  egg-amber: "#9A5B00"
  egg-tint: "#FEF8E7"
  jain-teal: "#0F766E"
  jain-tint: "#F0FDFA"
  guardrail-text: "#B42318"
  guardrail-bg: "#FEF3F2"
  guardrail-border: "#FECDCA"
  warn-text: "#92400E"
  warn-bg: "#FFFBEB"
  warn-border: "#F59E0B"
  info-text: "#1D4ED8"
  info-bg: "#EFF6FF"
typography:
  display: "Bricolage Grotesque, DM Sans, sans-serif"
  sans: "DM Sans, Noto Sans, system-ui, sans-serif"
  mono: "JetBrains Mono, ui-monospace, monospace"
radii:
  card: "12px"
  button: "8px"
  pill: "9999px"
  input: "12px"
spacing:
  header-height: "56px"
  cart-sidebar-lg: "360px"
  cart-sidebar-xl: "384px"
  chat-prose-max: "640px"
  chat-card-max: "680px"
---

## Visual Direction
Warm-modern Indian food-commerce workbench: crisp white cards over Warm Alabaster (`#FAF8F5`), Tandoor Terracotta (`#CC3D00`) CTAs, photo-free editorial dish typography, and FSSAI-accurate dietary symbols. Calm, businesslike tool voice.

## Strict Do's
- Use `tabular-nums` and Indian comma formatting (`₹1,250`) on every price, subtotal, ETA, and tool duration.
- Style any `₹` span inside display headings with `DM Sans` or `JetBrains Mono`.
- Render custom SVG FSSAI symbols: green filled circle-in-square for Veg; brown filled TRIANGLE-in-square for Non-Veg; teal `Jain` pill; amber `Egg` pill.
- Use `shadcn/ui` and Vercel AI Elements primitives; keep one primary CTA per card.
- Maintain ≥36px desktop and ≥44px mobile touch targets with ≥8px spacing; honor `prefers-reduced-motion`.

## Strict Don'ts (Zero AI Slop)
- NEVER use Inter, Roboto, Arial, or Open Sans (lacks `₹` glyph).
- NEVER use purple, indigo, or neon gradients, pure `#000000` text, or cool `#F3F4F6` gray backgrounds.
- NEVER put white text on `#FF5200` (fails WCAG AA); use `#CC3D00` for button fills.
- NEVER render generic stock food photos on dish cards or dump raw uncollapsed MCP JSON in chat.
- NEVER use `transition: all`, bounce easing, glassmorphism blur, or decorative arrows on every button.
