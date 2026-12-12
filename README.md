# Annolux Arena (sample edition)

Annolux Arena is a simulated Chinese e-commerce site, 光年集市, built for training and evaluating web agents with RL. This repository is a **sample edition**: one site and eight example task templates, so you can see how the environment works and try it with your own agent. The full version (150+ tasks, several sites) is available as a trial on request: eason@annolux.com.

- **Every episode is reproducible.** A `(task, seed)` pair fully determines the starting state: catalog, prices, stock, coupons, cart and order history. The clock is frozen and all randomness is seeded.
- **The reward is verifiable.** Grading reads the final SQLite state and diffs it against the initial state. A task passes only if the required changes happened and nothing else changed. No LLM judge is involved.
- **One task runs in every observation mode.** Text pages with numbered elements, or screenshots with pixel-coordinate actions on a desktop (1280×800) or phone (390×844) viewport.
- **Three locales.** Simplified Chinese, US English and Saudi Arabic (right-to-left). Within a task and seed every locale is the same world.

[中文说明 → README.zh-CN.md](README.zh-CN.md)

## Sample tasks

| id | template (paraphrased) | what it tests |
|---|---|---|
| S01 | Search for a product and add it to the cart | search, add-to-cart |
| S02 | Change one cart item's quantity and leave the others alone | precise edit |
| S03 | Make the office address the default | account settings |
| S04 | Buy the cheapest in-stock offer of a product | price comparison with out-of-stock offers |
| S05 | Check out with the best usable coupon | coupon thresholds and expiry |
| S08 | Cancel yesterday's unshipped order | order status and dates |
| S13 | Report how much was spent in a given period | reading order history |
| S15 | Buy an item that may have been delisted | trap: refuse instead of buying something else |

Each template is parameterised by seed, so it expands to as many distinct instances as you need. Every template ships with a scripted oracle, and `npm run selfcheck` verifies for each seed that the oracle scores 1, a no-op scores 0, two runs end in identical DB hashes, pages render byte-identically, and hand-written "almost right" solutions score 0.

## Quick start

Requirements: Node.js ≥ 22.18. TypeScript runs natively and the core has no npm dependencies.

```bash
npm run seed          # build the template DB (deterministic; prints its content hash)
npm run selfcheck     # oracle = 1, no-op = 0, reproducibility, negative cases
npm run dev           # site on :8080, control API (reset/grade) on 127.0.0.1:8081
```

Set `ANNOLUX_LOCALE=en-US` or `ar-SA` before `seed`, `selfcheck` or `dev` for the other locales.

### Text mode (any chat model)

Each step the model sees the page as text with numbered elements and replies with one JSON action: `click`, `type`, `select`, `goto` or `answer`.

```bash
node --no-warnings harness/run_agent.ts --base http://localhost:11434/v1 --model <model> --tasks all --seeds 3
```

### Screenshot mode (computer-use / VLM agents)

Actions use the common computer-use names (`left_click`, `type`, `key`, `scroll`, and `tap`, `swipe`, `back` on the phone viewport). Coordinates are CSS pixels. `answer` ends the episode.

```bash
docker build -t annolux-arena-sample .
docker run --rm -p 8090:8090 annolux-arena-sample
curl -s -XPOST localhost:8090/reset -d '{"task":"shop.S04","seed":1000,"viewport":"mobile"}'   # → instruction + base64 PNG
curl -s -XPOST localhost:8090/step  -d '{"action":{"action":"tap","coordinate":[195,420]}}'
curl -s -XPOST localhost:8090/grade -d '{}'
```

`npm run selfcheck:browser` checks that every task is solvable from pixels alone.

Optional realism toggles (`reset(task, seed, {realism: ["login","popup","slow"]})`) add login expiry, a membership pop-up and slow pages. `{som: true}` draws numbered boxes over interactive elements.

## Repository layout

```
core/          frozen clock, seeded RNG, SQLite reset/diff, grading, task interface
sites/shop/    schema, seed generator, server-rendered site + control API
sites/ui/      shared UI components
tasks/shop/    sample task templates: setup / grade / allow-list / oracle
harness/       selfchecks, text browser, screenshot browser (Playwright), env servers, agent runner
i18n/          English and Arabic dictionaries
```

## Full version

The full version (150+ task templates across several sites) is available as a trial on request. Contact eason@annolux.com.

## License

Apache License 2.0. See [LICENSE](LICENSE). All site content is synthetic.
