---
status: accepted
---

# Self-declared date of birth replaces ID-document age checks

Players currently prove their age with an Onfido document check (an ID photo, read for its date of birth) before they can play. We drop that check. Instead, players enter their date of birth during onboarding and we gate on the declared age, using the same drinking age per region as now (AU, NZ, GB 18; US 21). The reason: as far as we could find, no Australian or New Zealand law requires a drinking-game app that sells no alcohol to check government ID. This is our own reading, not legal advice, and should be confirmed before the change ships. The document check costs a fee per check, loses players at signup, and sends AU and NZ players' ID data to Onfido's EU servers (Onfido has no Australian host). That is more data than an age gate needs, which is hard to justify under AU APP 3 and NZ IPP 1.

## Considered Options

- **Keep Onfido as it is.** It gives the strongest evidence of age and works the same in every region, but it has the cost, signup friction and overseas data transfer above. Also, the check only reads the document, with no selfie match, so a borrowed ID passes anyway.
- **Onfido with Australia's Document Verification Service and a selfie match.** This gives real assurance but more cost and friction. A selfie match also brings in New Zealand's Biometric Processing Privacy Code 2025.
- **ConnectID or face-based age estimation (e.g. Yoti).** These collect less data than a document check, but ConnectID covers Australia only. Either one would be worth revisiting if a law or a partner later requires stronger assurance.
- **App store age signals.** Not available to us: CinCin is a web app, so the app stores' age checks never reach our players.

## Consequences

- The gate only states the player's claim. For a minor who lies, the evidence we hold is their declaration and their acceptance of the terms, not a check. The reputational risk of an app about drinking stays with us.
- To make the declaration count: ask for the full date of birth, not a yes/no question. Don't show the required age next to the field. Lock out an account or email that enters an under-age date, rather than allowing a retry. Discard the date entered on a refused signup, which matters most for US under-13s. Record what was declared, and when.
- Onfido stays, for escalation only. A player must prove their age (`ageProofRequired`) when they declare a date under their region's age, or when staff mark them reported ("Require proof of age"). Until they do, they can't play or declare again. They prove it to staff, who use "Mark age verified", or by an Onfido ID check. Only these players can start an ID check, so we pay only for the few checks we need.
- "Age verified" no longer means a document was checked. `ageVerifyMethod` records how (`SELF_DECLARED`, `DOCUMENT_CHECK` or `STAFF`), and the admin dashboard and the data export show it, so that no one reads a declaration as a checked document. Players verified before this change are marked `STAFF` where the audit log shows staff verified them, and `DOCUMENT_CHECK` otherwise.
- The lockout is per account. A player refused under age could sign up again with another email; we accept that, as stopping it would mean keeping refused players' emails or more.
