# Security policy

## Reporting a vulnerability

Please report security issues privately rather than in a public issue:

- Use GitHub's private vulnerability reporting on this repository
  ("Security" tab, then "Report a vulnerability"), or
- Email t.james.williams@gmail.com with "SECURITY" in the subject.

You'll get an acknowledgment within a few days. Please include steps to
reproduce and, if relevant, whether the issue affects the Mac app, the legacy
Electron app in `legacy/`, or the website/payment flow.

## Scope notes

- The Mac app's MCP server for outside agents listens only on this computer
  unless the user opens it to the network, and each agent needs a token of its
  own. Ways for an agent to reach files it was not given are in scope.
- The legacy app's local API binds to loopback and requires a per-launch token
  for mutating requests; reports that assume a remote attacker on the API port
  should account for this.
- Payments are processed entirely by Stripe; this project never sees or
  stores card data. Issues with the checkout or download-fulfillment flow
  are absolutely in scope.
- AI-authored components run through a static validator and sandboxed
  import surface before rendering; validator bypasses are in scope and
  especially appreciated.
