# Replay data and attribution

These fixtures use public event metadata from two independent trackers.

| Source | Files | Terms |
| --- | --- | --- |
| Data from [codex-reset.com](https://codex-reset.com/) | `codex-reset-*.json` | [API and credit requirements](https://codex-reset.com/developers) |
| Data from [DidReset](https://didreset.com/codex) | `didreset-timeline.json` and `didreset-timeline.csv` | [API documentation](https://didreset.com/api-docs) and [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |

The `replay` directory adapts snapshots from 28 December 2026. It retains public post IDs, event categories, selected timing fields and tracker labels. The examples use short test phrases in place of full posts. The CSV is derived from the reduced JSON. The forecast example contains only the fields needed to check the last reset time.

The `untimed` directory isolates a 29 December 2026 announcement for which the source didn't provide a clock time. The empty second feed simulates a tracker without a matching report.

[The replay helper](../helpers.ts) filters rows by the simulated time. It uses final labels and reconstructs pending announcements when the original feed no longer contains the post. A historical poll could have seen different data.

The repository's MIT license covers the software. The source data retains its own terms. Keep the credits with the examples when reusing them.
