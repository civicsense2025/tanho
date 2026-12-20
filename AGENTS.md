# Project instructions

## Show the UI first (every repo and agent)

1. Confirm the checkout and starting revision. Reproduce the issue and capture the starting screen when safe. Give one agent control of the preview. Pass this rule to every helper.
2. Make the smallest visible change and add its regression test. Reuse the running app or warm build folder. Open the affected screen from that checkout and try the interaction. Protect unsaved work.
3. Show the running change or a safe capture before broad checks. Aim for two minutes from edit to visible result on a warm build. If blocked, report the cause and next action at two minutes. Continue without waiting for feedback.
4. Run focused checks between edits. Keep unrelated builds and repeated launches out of this loop. For speed claims, measure input to visible pixels in an optimized build under normal load. For non-UI work, show the smallest useful proof first.
5. Keep required safety checks in place. Save the starting revision so any full baseline can run on unchanged code after preview. Run all required checks on the final revision before merge. Report preview, merge, installation and release separately. Preview grants no release approval.
