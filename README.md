# agent-skills

Procedures an agent follows, each with the code it needs beside it. A skill is not a prompt:
it is a task that fails silently when it is done by guesswork.

| Skill | Does | Needs |
| --- | --- | --- |
| [`chrome-cdp/`](chrome-cdp/SKILL.md) | Reads a web page with the person's own signed-in Chrome, in a background tab, without disturbing them while they browse. | Node 22+ |
| [`cloudflare-pages/`](cloudflare-pages/SKILL.md) | Publishes a static folder to Cloudflare Pages, behind a password or signed expiring links checked at the edge. | Node (npx), Python, a Cloudflare login |

Read a skill's `SKILL.md`, then run its scripts from the root of this repository. No
packages, nothing to install.

## Licence

MIT. See [LICENSE](LICENSE).
