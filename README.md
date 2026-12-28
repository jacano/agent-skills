# agent-skills

Procedures an agent follows, each with the code it needs beside it. A skill is not a prompt:
it is a task that fails silently when it is done by guesswork.

| Skill | Does | Needs |
| --- | --- | --- |
| [`chrome-cdp/`](chrome-cdp/SKILL.md) | Reads the person's own Chrome without disturbing it: curl first with their session as a cookie jar, read-only eval on a tab already open, work in a background scratch tab, and the one connection Chrome allows kept alive. | Node 22+ |
| [`cloudflare-pages/`](cloudflare-pages/SKILL.md) | Publishes a static folder to Cloudflare Pages, behind a password or signed expiring links checked at the edge. | Node (npx), Python, a Cloudflare login |

Read a skill's `SKILL.md`, then run its scripts from the root of this repository. No
packages, nothing to install.

## Where this sits

| Repository | Holds |
| --- | --- |
| **agent-skills** (here) | Procedures an agent follows, with the code they need. |
| [model-bench](https://github.com/jacano/model-bench) | The benchmark that chooses the model menu, and the page it publishes behind a password. |

## Licence

MIT. See [LICENSE](LICENSE).
