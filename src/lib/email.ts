/**
 * Shared practical email validation for auth screens and API routes.
 * Accepts a strict dot-atom local part and DNS-style domain labels,
 * requiring a 2+ letter TLD and rejecting all-numeric domain labels
 * (e.g. `andar@12233.com`).
 */

const LOCAL_ATOM_RE = /^[a-z0-9!#$%&'*+\/=?^_`{|}~-]+$/;
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD_RE = /^[a-z]{2,63}$/;

export function normalizeEmail(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export function isValidEmail(value: string): boolean {
  const email = value.trim().toLowerCase();
  if (!email || email.length > 254) return false;

  const atIndex = email.indexOf("@");
  if (atIndex <= 0 || atIndex !== email.lastIndexOf("@")) return false;

  const local = email.slice(0, atIndex);
  const domain = email.slice(atIndex + 1);
  if (local.length > 64 || domain.length > 253) return false;

  const localAtoms = local.split(".");
  if (localAtoms.some((atom) => atom.length === 0 || !LOCAL_ATOM_RE.test(atom))) {
    return false;
  }

  const labels = domain.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return false;
    if (!DOMAIN_LABEL_RE.test(label)) return false;
    if (!/[a-z]/.test(label)) return false;
  }

  return TLD_RE.test(labels[labels.length - 1]);
}
