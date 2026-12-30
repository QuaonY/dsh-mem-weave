# MemWeave

[中文](./README.zh-CN.md) · English

A memory and persona plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) · [MITNC-1.1](./LICENSE) · Source available

MemWeave gives DSH a memory. How you like your answers, which project you're working on, what went wrong last time, what the assistant promised you — all of that can carry over to the next conversation. A new session doesn't have to start from zero.

## Screenshots

<p align="center">
  <img src="./docs/images/overview.png" width="32%" alt="Overview: memory counts, pending reviews and memory layers">
  <img src="./docs/images/persona.png" width="32%" alt="AI persona: session overrides, names and stance">
  <img src="./docs/images/advanced.png" width="32%" alt="Advanced settings: recall weights, similarity and automatic linking">
</p>

## Highlights

- **Pick up where you left off.** The first question in a new session can already bring back relevant memories.
- **Only what the turn needs.** Start with a snapshot, then bring in changes and relevant details instead of sending the entire database with every message.
- **Forgetting that feels human.** Rarely used memories fade in rank. Frequently used ones stay handy. Time decay doesn't delete the original text.
- **Your preferences travel. Project decisions stay in context.** Two projects can use different package managers without one decision replacing the other.
- **Mistakes are reversible.** Clear, low-risk corrections can update a fact in place. Ambiguous changes are left for review. The audit trail records recent actions, with a default 24-hour window for supported undo operations.
- **Promises and dates.** Upcoming commitments, birthdays, anniversaries and lunar holidays can surface in conversation.
- **A familiar voice.** Customize names, tone, appearance and ground rules, or give a single session its own persona.
- **Local storage.** Memories live in SQLite, with optional encrypted backups and integrity checks. The package includes the local inference runtime. Download or import model weights when you want local semantic search.

## How it works

### What's worth remembering?

“Reply in Chinese from now on” is a preference. “Reply in Chinese this time” is a one-off request. MemWeave's built-in rules recognize short, explicit statements in Chinese and distinguish lasting preferences from temporary instructions. At the end of a turn they can also check multi-part requests such as `请记住：以后用中文回复；以后回复简洁`. This doesn't require another model call after every reply.

Memories have seven layers: relationship state, user information, rules, projects, facts, lessons and topics. The persona shapes how the assistant speaks. Memories supply the background it needs for this particular answer.

### Forgetting, without losing data

Topics have a default half-life of 30 days, facts 90 days, projects 180 days, and user information, relationships and lessons 365 days. Rules don't decay. **A half-life is not an expiration date.**

Repeated use reinforces a memory. When similar entries keep coming up in quick succession, their rank drops to make room for other clues. Background consolidation can group scattered notes into summaries. If a proposed summary leaves out too much, the original entries are kept by default.

### Finding a memory in different words

Suppose you told the assistant “Atlas uses pnpm.” Next time you ask “How do I install dependencies for this project?”, you haven't mentioned `pnpm` at all. Project scope, semantic similarity and linked memories can still lead back to that decision.

```text
FTS5 candidates → BM25 ranking ────────────────┐
Semantic search, links, dates and search terms ┴→ RRF fusion → decay and diversity → context budget
```

Semantic search prefers compatible local models. Keyword and link retrieval still work without a model. To see what actually reached the assistant, select a session under **Governance → Injection & Budget**.

## Installation

Download the package from [GitHub Releases](https://github.com/QuaonY/dsh-mem-weave/releases) or [CNB Releases](https://cnb.cool/QuaonY/dsh-mem-weave/-/releases). DSH Desktop includes Node.js. Check the `engines` field in [package.json](./package.json) for compatibility.

Replace the example path with the full path to the downloaded `.tgz`, then restart DSH after installation:

```powershell
dsh plugin --profile desktop add "file:D:/Downloads/dsh-mem-weave.tgz"
```

Replace `desktop` if you use a different DSH profile. To uninstall, run `dsh plugin --profile desktop remove dsh-mem-weave`.

## Usage

Try telling the assistant `我的默认编辑器是 Vim` (“My default editor is Vim”). Start a new session and ask `我平时用哪个编辑器？` (“Which editor do I usually use?”). Click the memory strip below the composer to see how many entries and characters were included and how long retrieval took.

### Common tasks

- **Overview:** Check memory layers, pending reviews and background queues.
- **Persona:** Choose Xiaoman, playful and talkative, or Lin He of the Night-Shift Repair Shop, quiet and concise. Edit, preview or roll back a persona. Inspect profile sources and decide whether to include the profile on the first turn.
- **Memory:** Find, edit or archive entries and review candidates and conflicts.
- **Governance:** Inspect the audit trail, undo changes and adjust budgets based on actual injection records.
- **Settings:** Manage backups, storage, retrieval and updates. Stable releases are checked at startup and every 12 hours by default. Downloads and installation require confirmation.

Type `/weave status` in a conversation to check the plugin, or `/weave dream` to start consolidation. The assistant can also use `weave_*` tools to save, recall and summarize information. See the [user guide](./docs/USAGE.md) for commands and settings.

## Security and privacy

- The default database is `$DSH_HOME/memweave/memweave.db`. Create and verify a backup before moving it. Writes made between copying and restarting DSH stay in the original database.
- Automatic memory, session text indexing and fact history are independent. The local text index defaults to a 90-day window. Fact history is opt-in and cannot reconstruct changes from before activation or while paused.
- MemWeave checks for sensitive information. Injected text enters the DSH model's context. An external embedding provider may receive queries and memory text. An API key entered in the UI lasts only for the current run.
- Backups can be encrypted with AES-256-GCM. Keep the key separately. Update checks and model downloads use the network. See [Privacy](./docs/PRIVACY.md) for details.

## Development

```bash
pnpm install --frozen-lockfile
pnpm build          # host, client and bundled runtime
pnpm typecheck
pnpm test:coverage  # full suite and coverage gate
pnpm test:scale     # scale benchmarks
pnpm conformance    # empty-store injection checks
npm pack            # local installation archive
```

`src/core` handles rendering and ranking, `src/store` manages storage and indexes, `src/host` connects to DSH, and `src/client` provides the UI. Tests and retrieval benchmarks live in `test/`. See [vendor-pins.mjs](./scripts/vendor-pins.mjs) for bundled dependency versions.

## Documentation

[Documentation index (Chinese)](./docs/README.md) · [User guide](./docs/USAGE.md) · [Architecture](./docs/ARCHITECTURE.md) · [Privacy](./docs/PRIVACY.md) · [Changelog](./CHANGELOG.md) · [Third-party notices](./THIRD_PARTY_NOTICES.md)

## Links

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) · [GitHub](https://github.com/QuaonY/dsh-mem-weave) · [CNB mirror](https://cnb.cool/QuaonY/dsh-mem-weave) · [Report an issue](https://github.com/QuaonY/dsh-mem-weave/issues)

## License

MemWeave’s own code and documentation use the [MIT + No Capture License (MITNC-1.1)](./LICENSE). This is a **source-available license**, not standard MIT or OSI Open Source.

**Is commercial use allowed?** NC means No Capture, not NonCommercial. Users who are not excluded under Section 2 may use, modify, distribute and sell the work subject to the license terms.

**What must I keep when sharing a modified version?** Section 1 requires the copyright notice, the full license, `LicenseRef-MITNC-1.1` and the applicable attribution and rights-management identifiers. Covered modifications remain subject to the license when redistributed or sublicensed.

Copies previously distributed under MIT remain under MIT. [Third-party components](./THIRD_PARTY_NOTICES.md) retain their own licenses. See the [full license](./LICENSE) for the terms governing AI services and derived artifacts.

Copyright © 2026 Quaon.
