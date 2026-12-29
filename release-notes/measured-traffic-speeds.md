---
impacts: [breaking]
---

## What changes

OpenMapX applies a measured speed only to directed routing edges covered by the measurement. The live speed feed must identify the measured interval on each way.

## Who is affected

Authors of services that provide the road conditions feed.

## Required action

Include `from_fraction`, `to_fraction` and `shape` after `los` in every speed CSV. For a whole way, use `0,1,`. For a shorter stretch, supply its bounds and the clipped line in travel order. Leave point counters out of the routing feed.
