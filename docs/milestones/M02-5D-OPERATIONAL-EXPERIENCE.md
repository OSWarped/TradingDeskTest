# M02.5D Operational Experience

**OWNER_APPROVED** on 2026-12-03. The owner authorized publication of the feature-branch baseline under annotated tag `m02-5d-approved`. This approval covers M02.5D on its own branch. M02 integration and a merge into main require separate authorization.

Based on owner-approved commit `a658da222cc495bea1c456ab21249c9b6ef15e5d` on the separate `feature/m02-5d-operational-experience` branch. The API, provider, and monitoring contracts are unchanged.

## Operational changes

- Command Center and Portfolio use readable financial labels, exact formatted monetary strings, separate brokerage buying power, a shared refresh action, and local timezone labels. API reachability and account snapshot freshness are separate indicators.
- Market Monitor displays bid, ask, exact spread, last reported trade and quantity, local source time, feed, and market session. Crossed quotes or missing quote sides report spread unavailable. The source times remain available verbatim. Old observations are marked stale after two minutes.
- History includes UTC calendar presets, explicit timeframe and refresh controls, and provider-page navigation. Each application request remains bounded by the approved API. A selected history query also loads one quote and one trade. Editing a watchlist or draft makes no provider request.
- The SVG chart supports a viewport with zoom, panning by controls or pointer drag, price and UTC labels, crosshair, and exact OHLC and volume labels. Arrow keys inspect bars while the chart has focus. Presets populate dates and leave submission explicit.

## Chart dependency evaluation

| Candidate                                                                           | License and maintenance                                                                                                       | Precision and bundle considerations                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [TradingView Lightweight Charts](https://github.com/tradingview/lightweight-charts) | Apache 2.0. Maintained by TradingView. Distribution would need the upstream attribution and notices.                          | Lightweight canvas renderer with financial interaction built in. Its [UTC time scale](https://tradingview.github.io/lightweight-charts/docs/5.2/time-zones) uses numeric seconds. Nanosecond observations would need a separate logical index and metadata mapping. |
| [Apache ECharts](https://echarts.apache.org/en/download.html)                       | Apache 2.0. The [release history](https://github.com/apache/echarts/releases) includes candlestick and data zoom maintenance. | Supports financial series and modular imports. A renderer plus axes and zoom would add code; a category-axis adapter could preserve observation identity, whereas a conventional JavaScript time axis would lose sub-millisecond detail.                            |
| Existing SVG with a logical viewport                                                | Repository-native code with no added third-party distribution requirements or dependency weight.                              | Retains approved page order and exact label strings without time-key conversion. Display coordinates alone use JavaScript numbers. The viewport keeps candles and volume bound to one source observation.                                                           |

The selected SVG approach is bounded to the existing maximum of 200 bars per provider page. Axis time labels show whole seconds while the selected observation label retains the full timestamp, including nanoseconds. Equal column spacing shows observation sequence. It does not represent elapsed gaps or fabricate intervening bars. Pages are rendered separately. Numeric chart geometry is approximate, and unrepresentable chart scales show exact textual values instead.

## Local state and future research boundary

The optional watchlist is stored in the existing validated sandbox format and accepts up to 20 distinct approved symbols. It supports adding, removing, moving an item earlier, and selecting an instrument. The list is independent of streaming subscriptions. Its writes use the approved storage-before-success path, keep unsaved changes on failure, and support retry and recovery export. Local storage has the same cross-tab limitations as M02.5A/B.

Research Instrument opens an editable local draft for the selected symbol. The stored draft includes the approved symbol, chosen research objective, instructions, and constraints. This milestone retains one saved sandbox mission slot and warns before replacing an existing draft associated with a different instrument. The form submits a validated draft through an injected save callback. A future authorized M03 adapter can replace that boundary. Any future research submission and execution still require distinct authorization and backend controls.

## Verification

The suite preserves the 115 approved tests and adds exact financial formatting and timezone checks, watchlist limits and persistence, storage failure retry, bounded request assertions, malformed and empty history states, and research draft validation and isolation. The existing chart regression exercises chronology, exact labels, pagination, and inclusive UTC dates against the enhanced chart.

Headless Edge exercised the production bundle with synthetic paper data in an isolated profile. The smoke check covered formatted equity, watchlist add and reorder, persistence across reload, selection-only market requests, zoom, pan, keyboard crosshair, local research save, and tablet width. The screenshots are explicitly labeled synthetic. Owner-authenticated verification was outside this milestone's test scope.

## Independent review remediation

The independent review passed the operational, chart, precision, and data-boundary checks and returned `REMEDIATION_REQUIRED` for two sandbox defects. FE-01 through FE-06 remain covered by the approved suite.

- **FE-07, unsaved research draft loss.** The reviewer entered CVX instructions and opened XOM research. The symbol-keyed editor remounted and lost the unsaved fields without confirmation. Draft state now lives above the route and compares the complete editor state with the loaded or successfully saved baseline. Instrument changes, editor close, application link navigation, and data-mode changes offer save and continue, discard and continue, or cancel. Validation, replacement confirmation, and durable storage success are required before a save can continue the transition. Browser history can temporarily hide the editor while retaining its state in the mounted application. Reload and close warnings depend on browser support and user interaction. Process termination can still lose unsaved in-memory work.
- **FE-08, malformed watchlist blocked other saves.** The reviewer loaded a duplicate-symbol watchlist with a valid XOM mission. Whole-document validation hid the mission and blocked writes, and the load warning was hidden in operational mode. The watchlist is now validated independently. Invalid watchlist values remain on disk during unrelated valid saves and can be exported. Explicit reset replaces only the watchlist with an empty list after a successful storage write. Valid missions, objectives, strategy versions and provenance, and other valid sandbox records remain available. A missing watchlist remains a supported empty state. An unreadable document, unsupported schema version, or unrelated invalid strategy history retains the existing fail-closed behavior. The existing invalid-objective policy and cross-tab limitations are unchanged.

Regression tests verify both findings, including validation and storage failure during save-and-continue, confirmation before replacing a saved mission, cancellation with exact fields and selection intact, and recovery of valid records through reset and reload. The full gate passed **131 tests across 14 files**, formatting, lint, strict TypeScript, and both production builds. The dedicated frontend gate passed **42 tests across five files**.

In an isolated Edge profile, the remediation run exercised canceling instrument and mode changes, retaining input after a quota failure, and saving before the instrument switch. It also verified the duplicate-watchlist warning, export of the exact invalid value, a failed reset preserving storage, and a successful reset, add, and reload that preserved the saved mission.

## Final independent review and owner acceptance

Independent reverification returned `CODE_REVIEW_PASSED_AWAITING_OWNER_APPROVAL`. FE-07 and FE-08 were resolved, FE-01 through FE-06 remained resolved, and no new material findings were reported. The completed Edge probes used synthetic providers and isolated profiles. They covered cancel, discard, save-and-continue, invalid and declined saves, quota and access-denial failures, and preservation of unrelated records through watchlist reset and reload. No uncaught runtime exceptions were reported.

The owner accepted M02.5D after considering the review and acceptance evidence. No individual owner-performed M02.5D acceptance outcomes were supplied with the approval. The specific draft-transition and malformed-watchlist recovery scenarios are credited to independent synthetic verification. Owner repetition of those scenarios is unreported. Earlier owner-observed authenticated paper-account and market-data behavior remains recorded in the [M02.5A/B evidence](M02-5AB-REMEDIATION.md); that evidence predates M02.5D.

The baseline quality gates passed formatting, lint, strict TypeScript, **131 tests across 14 files**, and server and browser production builds. The dedicated frontend gate passed **42 tests across five files**.

## Remaining baseline limitations

The sandbox has one saved research mission slot. Browser storage has no atomic cross-tab compare-and-swap guarantee. Reload and tab-close prompts are browser-dependent, and process termination can lose unsaved edits. The chart renders one provider page at a time with approximate SVG geometry and exact source labels. Continuous monitoring requires separate M02 approval and integration authorization. Operational AI research and trading execution remain unimplemented, and trading execution remains unauthorized.
