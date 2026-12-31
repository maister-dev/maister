/** The App Router copies its own metadata when synchronizing a public URL.
 * Forwarding its internal write markers bypasses that synchronization, so a
 * shell refresh can undo the URL even though the filtered request succeeded.
 */
export function agentNavigationState(): Record<string, unknown> {
  const state: Record<string, unknown> = { ...window.history.state };

  delete state.__NA;
  delete state._N;
  delete state.__PRIVATE_NEXTJS_INTERNALS_TREE;

  return state;
}
