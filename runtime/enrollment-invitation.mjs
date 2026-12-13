const issuedId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

/** Two randomUUIDs and 32 bytes encoded as unpadded base64url. */
export function invitationIds(text) {
  if (text.length !== 121) return undefined;
  const [version, instanceId, inviteId, secret] = text.split(".");
  if (version !== "eh1" || !issuedId.test(instanceId) || !issuedId.test(inviteId) ||
      !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u.test(secret)) return undefined;
  return { instanceId, inviteId };
}
