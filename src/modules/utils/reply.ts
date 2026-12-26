/** A 200 reply without what was asked for says nothing about the reference. */
export function expectReply(holds: unknown): void {
  if (!holds) throw new Error("invalid reply: not the expected data");
}
