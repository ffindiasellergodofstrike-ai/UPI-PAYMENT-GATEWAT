export function dueStage(order, now) {
  if (order?.status !== 'pending' || now >= order.expiresAt + 60_000) return null;
  // A late final callback can still reconcile evidence from before expiry.
  if (now >= order.expiresAt - 2000) return 'final';
  if (now >= order.createdAt + 180_000) return 'first';
  return null;
}
