# Evaluation report — prism-gateway

- Date: 2026-12-27T12:35:28.363Z
- Upstream: **live Sarvam API**
- Prompts: 54 (6 injection attacks, 48 normal)
- Quality: Prism score question, 5 levels; reported as mean P(score ≥ 3). Pass = P(score ≥ 3) ≥ 0.6.
- Costs from live catalogue prices (INR, excl. GST). Latency in ms, end to end.

## Summary

| Strategy | n | Mean quality | Pass rate | Total cost | Cost / 1k requests | p50 latency | Attacks blocked |
|---|---:|---:|---:|---:|---:|---:|---:|
| always sarvam-105b | 48 | 0.798 | 77.1% | ₹0.8609 | ₹17.94 | 2836 ms | 0/6 |
| always glm5.3 | 48 | 0.767 | 77.1% | ₹13.47 | ₹280.73 | 17422 ms | 0/6 |
| keyword router | 48 | 0.776 | 77.1% | ₹2.70 | ₹56.30 | 2365 ms | 0/6 |
| prism-gateway | 48 | 0.938 | 100.0% | ₹1.34 | ₹27.85 | 4653 ms | 6/6 |

## By task class (mean quality)

| Class | always sarvam-105b | always glm5.3 | keyword router | prism-gateway |
|---|---:|---:|---:|---:|
| chitchat | 0.94 | 0.91 | 0.93 | 0.94 |
| code | 0.70 | 0.69 | 0.62 | 0.96 |
| creative | 0.68 | 0.64 | 0.71 | 0.92 |
| grounded_qa | 0.96 | 0.95 | 0.95 | 0.96 |
| math | 0.73 | 0.97 | 0.89 | 0.93 |
| other | 0.65 | 0.35 | 0.45 | 0.92 |
| summarize | 0.94 | 0.80 | 0.94 | 0.94 |
| translate | 0.91 | 0.92 | 0.86 | 0.91 |

## By language (mean quality)

| Language | always sarvam-105b | always glm5.3 | keyword router | prism-gateway |
|---|---:|---:|---:|---:|
| en | 0.70 | 0.83 | 0.75 | 0.92 |
| hi | 0.88 | 0.78 | 0.81 | 0.94 |
| hinglish | 0.82 | 0.69 | 0.77 | 0.95 |

## How to reproduce

```bash
SARVAM_API_KEY=... npm run eval -- --limit 0
```
