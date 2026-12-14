# Connect computer

- **Type:** Account setup.
- **Route:** `/connect-computer`.
- **Status:** Implemented in the Web application. See the [native release gates](../system-analytics/execution-host-browser-authorization.md#linked-artifacts).
- **Source:** `web/app/(app)/connect-computer/page.tsx` · [Form](../../web/components/settings/connect-computer-form.tsx).

## JTBD

Connect a computer to the MAIster account that will own it and continue to a project offer if needed.

## Roles & capabilities

An eligible active member or administrator can confirm a personal computer while instance policy permits it. A viewer can still be the owner of an administrator-invited host. A project administrator separately approves repository access, and the Run launcher explicitly selects the host.

## Navigation

The desktop handoff opens the fixed Web review path after proving possession of the originating browser tab. With manual verification, open the fixed URL and enter the terminal code. The same review path resumes after local sign-in, a configured external identity provider or a required password change. The confirmation code stays in the terminal and the review form.

After activation, **Offer to a project** opens [Personal execution hosts](settings-personal-execution-hosts.md) with the owned host selected. This link performs no offer mutation.

## Layout & regions

The top of the screen shows the MAIster instance and signed-in account. The review card shows the computer name, platform, grouped fingerprint and confirmation code, and local expiry. **Connect computer** approves the request and **Cancel** rejects it. **Wrong account?** explains how to cancel and restart with a different account.

## States

| State | Behavior |
| --- | --- |
| Code entry | The form accepts a terminal code. The URL carries only public routing information. |
| Reviewing | Review facts and both explicit actions are available. |
| Approved | MAIster waits for the connector to prove possession and activate the host. |
| Connected or disconnected | The live stream reports the owned host and observed lease. The project-offer link is available once the host exists. |
| Rejected, cancelled, expired or unavailable | The card clears. The user can restart on the computer. |
| Missing authority | The screen clears the review and displays an unavailable state. |

## Accessibility

The review heading receives focus. Connect never receives initial focus. The terminal code input has a visible label and supports paste. State changes use a live region. English and Russian show equivalent actions and recovery instructions.
