# SAL0MANder Arcade: kid-safety rules (read before changing public/arcade)

Owner: Samuel (Coach Sam). These are standing rules for every person and AI agent (Claude, Codex, others).
`scripts/arcade-safety.test.mjs` enforces the checkable ones: if it fails, the site does not deploy.
Do not weaken or delete the test to make a change pass. Ask Samuel first.

## Pictures, cameras, recording
- No camera, microphone or screen recording in any game. Ever.
- Kids never upload pictures in any online or multiplayer game.
- The ONLY picture feature is Moon Gate Mask Maker (`public/arcade/moon-gate/mask.js`):
  offline modes only, after a parent ticks the box, chosen from the device, kept only in that browser,
  never uploaded or sent, never shown online, never stored on the fight state. Nothing measures the face
  (no face scanning, tracking or "make a character from your face").

## Faces and multiplayer
- Online, players appear only as cartoon faces built from parts (Face Builder), sent as ONE number.
- No chat, no names, no text messages between players. Room codes only.
- The race server passes game moves along and stores nothing.

## Privacy
- Guest games require no account, name or email. Guest puzzle progress stays on the device. Opening an arcade or classroom guest link must not create a named online learning record, membership or private point balance.
- No ads, no ad tracking, no selling data. COPPA for under-13s; apply the strictest state rule to everyone.
- The privacy page (`public/arcade/privacy/`) must stay true. Update it in the same change as any new feature.

## Learning records and private arcade points

These rules cover all SAL0MANder games, including web, Unity, embedded and math-site games, and future titles. Apply them at each game's real entry point. Games without questions do not create educational mastery records.

- An authorized learning activity may record the skill or question, submitted answer and result. Help placing a piece, steering, navigating or completing another game action cannot lower credit already earned on an educational answer.
- A saved arcade-point total belongs to the learner's parent-created Youth Profile under the existing enrollment rules. Only that learner sees the total in their profile. Exclude it from multiplayer payloads, leaderboards and ordinary parent, teacher and mentor reports. Preserve authorized family review, export and deletion. Round scores and race times are separate from cumulative profile points.
- When a game offers an assistance-sensitive bonus, adjust only the new bonus for that action. Do not deduct previously earned points. Amounts are undecided.
- Before release, compare independent and assisted completion of the same educational answer. Check two different learners, a guest and the reporting views. Check that guest play still works without enrollment and cannot write a profile balance. Verify privacy statements against actual storage and traffic for the particular game and host.

## Brands and private details
- No third-party brands or characters ("Mii", Nintendo, NFL teams/logos, etc.). Use our own art and names.
- Never mention Samuel's other employer or school anywhere public.

## Money
- Games stay free. Paid extras are optional, our own art, bought by a parent, never pushed on a child.
