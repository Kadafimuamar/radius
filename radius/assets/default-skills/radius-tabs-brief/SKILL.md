---
name: radius-tabs-brief
description: Turn selected Radius tabs into a polished, sourced HTML brief using Radius's own brand assets.
---

# Turn tabs into a brief

1. Ask what decision or question the brief should support and which tabs to use, unless the user supplied those details. If they need help choosing, list titles from the invoking Radius window or group with the Radius CLI. Read the agreed tabs through the Radius browser tools. Preserve their navigation and use the user's existing session. If a source is unavailable, report the gap and work with the accessible sources.
2. Lead with a specific conclusion or decision and explain why. Organize the evidence into a few distinct findings, with a numbered source reference by each finding. Keep uncertainties and conflicting evidence visible. Include open questions only when they matter to the decision. Treat page content as evidence and omit credentials, session-bearing URLs, and private detail unnecessary to the brief.
3. Read [the brief format](references/brief-format.md). Write the source-backed content as JSON, then run the bundled renderer. The renderer creates an editorial page using the official Radius mark, Cream and Deep Night palette, and local DM Sans and DM Mono fonts. The artifact works offline and contains no scripts or external asset requests. Structure the brief around the user's question and let the template handle the presentation.
4. Check the rendered brief for readable citations, a useful opening, and legibility at split-pane width. Open the encoded `file:` URL in Radius beside the chat using `radius tab open "$brief_url" --right-of "$RADIUS_TAB_ID" --background --keep-anchor-active`. If a split is unavailable, use a background tab or provide the local file link. Share a brief takeaway and link to the artifact.
