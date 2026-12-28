# MB-00E durable unverified capture receipts

Additive, inactive persistence boundary. A capture ID is a caller replay key, **not** an independently verified provider event. The application checks the supplied bounded response bytes against their SHA-256 and stores only an exact canonical receipt, not the raw response. It recomputes the evidence and admission-time classification on every read. Identical captures are idempotent, contradictory reuse is refused. Independent capture IDs may legitimately share an evidence digest, and do not imply independent market samples.

The original response, field extraction, entitlement and provider authentication are still not verified by this store. A body hash match establishes byte consistency only. All receipts remain CAPTURE_UNVERIFIED, sourceVerified=false and eligibleForPaperEvaluation=false, including complete/fresh inputs. Missing source time is never replaced with receipt time. No legacy bar rows are read, rewritten, reclassified or deleted. No trading, evaluation, provider or runner wiring is changed.

The first real Birdeye capability probe was refused with HTTP 401; no valid price evidence was collected. This migration is not a market-data or paper-trial acceptance. Real provider mapping and independently reviewable evidence ingestion require a separately approved next milestone.
