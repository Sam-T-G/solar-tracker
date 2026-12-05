# Progress notes

Each team keeps dated notes on what they did, what they measured, and what's next, so anyone who missed a session can catch up and the final report can be written from them.

## Writing a note

1. At the end of a work session, copy [_template.md](_template.md) to `docs/progress/<team>/YYYY-MM-DD.md`. Teams: `firmware`, `electrical`, `mechanical`, `systems`.
2. If someone from your team already started a note for today, add your section to that file.
3. List the issues and pull requests you worked on (`#12`).
4. Write down the numbers: "A0 read 120 in shade and 890 under the lamp" helps the next person; "tested the sensors" doesn't.
5. Commit it as `docs: <team> progress note for YYYY-MM-DD (#12 #14)`. Putting the issue numbers in the commit message makes GitHub show the note on each issue's page.

Photos go in `docs/progress/<team>/img/`, under 2 MB each.

## Where to see progress

- **Who's working on what:** each team's board in the [Solar Tracker project](https://github.com/users/Sam-T-G/projects/1).
- **What's left:** the Milestones page on GitHub shows open and closed issues for M1 to M4.
- **One team's work:** filter issues by its label, like `label:"team: mechanical"`.
- **Blocked work:** filter by the `blocked` label. Bring these to the next club meeting.
- **What happened and why:** the notes in this folder, newest file first.

Team leads are listed in the [README](../../README.md#teams).
