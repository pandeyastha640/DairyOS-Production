// D3: POST /farmers (and the offline-sync farmer op) historically read only
// `contactNumber`, so a client sending the natural `phone` field had its
// number silently dropped to ''. Both spellings are now accepted, in both
// places, through this one helper so they cannot drift apart again.
//
// Precedence: `contactNumber` wins when both are given. An empty
// `contactNumber` counts as absent (it falls through to `phone`), matching
// the existing `?.trim() || ''` semantics. When neither field is present the
// result is `undefined` (the caller stores '' as before); when at least one
// is present but both trim to '' the result is ''.
export function resolveContactNumber(body: {
  contactNumber?: unknown;
  phone?: unknown;
}): string | undefined {
  const contact =
    typeof body.contactNumber === 'string' ? body.contactNumber.trim() : undefined;
  const phone = typeof body.phone === 'string' ? body.phone.trim() : undefined;
  if (contact) return contact;
  if (phone) return phone;
  if (typeof body.contactNumber === 'string' || typeof body.phone === 'string') return '';
  return undefined;
}
