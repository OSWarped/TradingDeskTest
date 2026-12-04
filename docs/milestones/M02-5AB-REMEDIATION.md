# M02.5A/B independent review remediation

The owner explicitly approved M02.5A/B on 2026-12-03 and authorized publication of the feature-branch baseline under annotated tag `m02-5ab-approved`. The foundation is approved M01 commit `08b795ccd9e99b98d3e920c92ed9ea319a8014bf`. Approval covers the frontend feature branch only. A merge into main, M02 integration, and further implementation require separate authorization.

## Independent review and owner acceptance

The final independent disposition was `CODE_REVIEW_PASSED_AWAITING_OWNER_APPROVAL`. FE-01 through FE-06 were independently verified as resolved, with no outstanding material findings. The verified baseline was 115 tests across 12 files and 26 frontend tests across three files, with formatting, lint, strict TypeScript, and both production builds passing.

The owner reported successful targeted acceptance testing and accepted the implementation. Individual outcomes from that final acceptance run were not supplied. Provider-cursor availability was not reported, so live pagination is recorded as not exercised for owner acceptance evidence. Independent synthetic testing verified pagination through the browser, API, and approved M01 reader.

## Remaining limitations and dependencies

- M02 monitoring remains unavailable. Operational integration depends on separate M02 approval and authorization.
- Historical charts display one provider page at a time.
- Browser sandbox storage lacks authoritative cross-tab atomicity.
- A comprehensive adversarial browser security assessment was outside the completed review. External deployment requires a separate review and authorization.
- AI research, strategy optimization, backtesting, and trading execution remain future capabilities.

## Findings and evidence

| Finding | Original defect and reproduction                                                                                          | Correction and regression coverage                                                                                                                                                                                                                                                                                                                                                               |
| ------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| FE-01   | An injected provider returned valid bars with `synthetic.cursor`. The API returned HTTP 502.                              | The API and provider reader share the approved printable ASCII cursor schema, 1–1,024 characters. The API caps the encoded request target at 4,096 characters to fit a fully escaped cursor. Integration tests round-trip dotted, 513-character, and punctuation-heavy 1,024-character cursors through both requests, preserve returned bars, and reject oversize and control-character cursors. |
| FE-02   | History rows showed metadata only. Workshop opened the newest saved draft; older snapshots had no load or restore action. | Inspection compares all saved configuration fields with the editor without changing it. Loading confirms before discarding unsaved edits. Saving appends the next version under the original strategy ID with a source version reference. Tests cover cancellation, restored allocations, provenance, intervening versions, remount, and validation of saved and imported data.                  |
| FE-03   | The old objective schema admitted a budget of `-1` and drawdown of `101`.                                                 | Exact decimal constraints apply on save and load, with field-specific messages. Tests cover invalid inputs, exact boundaries, valid round trips, and visible exclusion of invalid saved objectives.                                                                                                                                                                                              |
| FE-04   | The form said exclusive, but M01 rejected only timestamps strictly after the end.                                         | End dates include the entire selected UTC calendar date. The API accepts inclusive exact UTC timestamps, and the M01 reader retains nanosecond comparisons. The integration test covers start, one nanosecond before end, exactly end, and one nanosecond after end.                                                                                                                             |
| FE-05   | The application updated React state before writing storage and exposed no failure recovery.                               | The sandbox validates and serializes, checks the expected stored value, writes, then publishes saved state. Save failures leave editable inputs and durable data unchanged. The original save action is the retry path, and a JSON recovery copy is available. Tests inject quota, permission, and serialization failures and check saved state after reload.                                    |

## Validation and recovery semantics

Budget is a nonnegative plain decimal USD string. Zero records no intended spending. Maximum drawdown is an exact percentage in the inclusive 0–100 range. Zero expresses no permitted drawdown in the sandbox objective; 100% expresses the full scale. Annualized return and baseline use signed plain decimals with no financial ceiling. Decimal strings are limited to 128 characters, with no exponent notation or nonfinite values. The existing investment horizon accepts a whole-year value or ordered whole-year range, with positive one-to-four-digit endpoints. The current form has no separate evaluation-duration field. These quantities are sandbox research preferences.

Invalid objectives are omitted visibly on load and remain in browser storage until the next successful save. Malformed stores are left untouched; a recovery export preserves the attempted configuration. The expected-value check detects many cross-tab changes, but browser storage has no transactional compare-and-swap across tabs. Recovery exports represent the last failed save attempt, and strategy JSON export remains available for the current editor contents.

Calendar inputs map to inclusive UTC timestamps from `00:00:00Z` through `23:59:59.999999999Z` on the selected end date. API ranges remain limited to 31 days. The chart plots returned observations; no intervals are fabricated.

## Prior owner evidence and review boundary

Before remediation, the owner verified paper equity and cash of $100,000, brokerage-reported buying power of $200,000, zero open positions, and a closed market clock. The owner also verified CVX quotes, trades, historical daily bars and volume, chart rendering, and stale observation warnings. Remediation uses only synthetic providers and controlled storage fixtures. M02 integration and operational UI refinement remain paused. Independent reverification and owner approval are outstanding.

## Implementation verification

`npm.cmd run check` passed formatting, lint, strict TypeScript, all 114 tests across 11 files, and the server and browser production builds. The dedicated frontend gate passed all 25 tests across two files.

Headless Edge exercised the production bundle with a fresh browser profile. It saved two different strategy versions, inspected and loaded version 1 without saving, explicitly saved version 3, and confirmed versions 1 and 2 remained in storage. It rejected a negative research budget, reported an injected quota failure without persisting a draft, then saved an exact zero budget after access recovered and read it back after navigation.

## FE-06 chart chronology

Targeted independent review found that the chart reversed a whole-second timestamp and the observation one nanosecond later. The remediation run reproduced this in headless Edge and with a failing Market Monitor rendering test. The API returned both bars in chronological order. The chart independently used locale-aware string sorting, which moved the timestamp without fractional digits after timestamps with fractional digits. Source inspection found no other frontend market-data timestamp sort.

The chart now renders the approved reader's page sequence directly. M01 enforces strict ordering and rejects equal instants within a page, including equivalent timestamp representations. The API preserves that sequence. Candle, volume, and exact tooltip values still derive from the same observation. Pagination replaces the visible page and keeps the provider's opaque cursor. The chart does not merge or deduplicate pages.

The rendering regression exercises mixed precision from whole seconds through nanoseconds, a second boundary, exact price and volume labels, and candle and volume alignment. It checks both pages, cursor round-trip, and the inclusive UTC date query. With the rebuilt bundle, headless Edge rendered nine synthetic observations in the exact supplied sequence, including the first and last instants of the selected UTC day. The existing approved-reader/API regression still rejects observations at the following midnight.

After FE-06, the combined gate passed **115 tests across 12 files**, formatting, lint, strict TypeScript, and both production builds. The dedicated frontend gate passed **26 tests across three files**. Final independent reverification confirmed FE-06 chronology and FE-04 inclusive UTC boundaries with a synthetic two-page Edge run through the API and approved M01 reader. The chart displayed nine exact observations in order, and the reader rejected a bar at the following UTC midnight.
