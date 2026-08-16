# Security policy

## Reporting a vulnerability

Please report security issues privately rather than in a public issue:

- Use GitHub's private vulnerability reporting on this repository
  ("Security" tab, then "Report a vulnerability"), or
- Email t.james.williams@gmail.com with "SECURITY" in the subject.

You'll get an acknowledgment within a few days. Please include steps to
reproduce and, if relevant, whether the issue affects the packaged app, the
dev server, or the website/payment flow.

## Scope notes

- The app's local API binds to loopback and requires a per-launch token for
  mutating requests; reports that assume a remote attacker on the API port
  should account for this.
- Payments are processed entirely by Stripe; this project never sees or
  stores card data. Issues with the checkout or download-fulfillment flow
  are absolutely in scope.
- AI-authored components run through a static validator and sandboxed
  import surface before rendering; validator bypasses are in scope and
  especially appreciated.
